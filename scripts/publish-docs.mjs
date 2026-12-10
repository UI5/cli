// SPDX-FileCopyrightText: 2026 SAP SE or an SAP affiliate company
// SPDX-License-Identifier: Apache-2.0

// Publish the validated Git index from a gh-pages checkout using GitHub-signed commits.
import {execFileSync} from "node:child_process";
import {TextDecoder} from "node:util";

const version = process.argv[2];
const repository = process.env.GITHUB_REPOSITORY;
const temporaryBranch = process.env.DOCS_TEMP_BRANCH;
if (!version || !repository || !/^ci\/docs-publish-[0-9]+-[0-9]+$/.test(temporaryBranch || "")) {
	throw new Error("Missing publication context or invalid temporary branch name");
}
const git = (...args) => execFileSync("git", args, {maxBuffer: 128 * 1024 * 1024});
const api = (endpoint, input) => {
	const result = JSON.parse(execFileSync("gh", ["api", endpoint, ...(input ? ["--input", "-"] : [])], {
		input: input ? JSON.stringify(input) : undefined, encoding: "utf8", maxBuffer: 128 * 1024 * 1024
	}));
	if (result.errors) throw new Error(JSON.stringify(result.errors));
	return result;
};
const initialHead = git("rev-parse", "HEAD").toString("utf8").trim();
const expectedTree = git("write-tree").toString("utf8").trim();
const changes = new TextDecoder("utf-8", {fatal: true})
	.decode(git("diff", "--cached", "--raw", "--no-abbrev", "--no-renames", "-z")).split("\0").slice(0, -1);
// Keep requests below 6 MiB and 100 files; reserve space for GraphQL metadata.
const maxRequestBytes = 6 * 1024 * 1024;
const batches = [];
let batch = {additions: [], deletions: []};
let bytes = 4096;
for (let index = 0; index < changes.length; index += 2) {
	const [oldMode, newMode, , blob] = changes[index].split(" ");
	const path = changes[index + 1];
	if (![":000000", ":100644"].includes(oldMode) || !["000000", "100644"].includes(newMode)) {
		throw new Error("Unsupported documentation file mode: " + JSON.stringify(path));
	}
	const kind = newMode === "000000" ? "deletions" : "additions";
	const entry = kind === "deletions" ? {path} : {path, contents: git("cat-file", "blob", blob).toString("base64")};
	const size = Buffer.byteLength(JSON.stringify(entry)) + 1;
	if (size + 4096 > maxRequestBytes) throw new Error("Documentation file exceeds batch limit: " + path);
	if (bytes + size > maxRequestBytes || batch.additions.length + batch.deletions.length >= 100) {
		batches.push(batch);
		batch = {additions: [], deletions: []};
		bytes = 4096;
	}
	batch[kind].push(entry);
	bytes += size;
}
if (batch.additions.length || batch.deletions.length) batches.push(batch);
if (!batches.length) process.exit(0);

const repositoryId = api("repos/" + repository).node_id;
api("repos/" + repository + "/git/refs", {ref: "refs/heads/" + temporaryBranch, sha: initialHead});
let head = initialHead;
let commit;
for (const [index, fileChanges] of batches.entries()) {
	const request = {
		query: "mutation($input: CreateCommitOnBranchInput!) { createCommitOnBranch(input: $input) {" +
			" commit { oid tree { oid } signature { isValid } } } }",
		variables: {input: {
			branch: {repositoryNameWithOwner: repository, branchName: temporaryBranch},
			expectedHeadOid: head,
			message: {headline: "Update " + version + " documentation (" + (index + 1) + "/" + batches.length + ")"},
			fileChanges
		}}
	};
	if (Buffer.byteLength(JSON.stringify(request)) > maxRequestBytes) {
		throw new Error("Commit request exceeds batch limit");
	}
	commit = api("graphql", request).data.createCommitOnBranch.commit;
	if (commit.signature?.isValid !== true) throw new Error("Temporary commit is not verified; gh-pages is unchanged");
	head = commit.oid;
}
if (commit.tree.oid !== expectedTree) throw new Error("Temporary tree differs from staged documentation");
// Publish the complete tree once. Reject concurrent writers; never force-push.
try {
	api("graphql", {
		query: "mutation($input: UpdateRefsInput!) { updateRefs(input: $input) { clientMutationId } }",
		variables: {input: {repositoryId, refUpdates: [{
			name: "refs/heads/gh-pages", beforeOid: initialHead, afterOid: head, force: false
		}]}}
	});
} catch (error) {
	// A lost response may still mean the atomic update completed.
	const publishedHead = api("repos/" + repository + "/git/ref/heads/gh-pages").object.sha;
	if (publishedHead !== head) throw error;
}
process.stdout.write("Published " + batches.length + " signed batches: " +
	"https://github.com/" + repository + "/commit/" + head + "\n");
