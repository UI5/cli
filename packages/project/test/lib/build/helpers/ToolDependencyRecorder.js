import test from "ava";
import {createRequire} from "node:module";
import path from "node:path";
import {fileURLToPath, pathToFileURL} from "node:url";
import {
	beginCapture, runWithCapture, endCapture, recordExternalToolFiles, shareToolFiles, isToolFile,
} from "../../../../lib/build/helpers/ToolDependencyRecorder.js";

const dirname = path.dirname(fileURLToPath(import.meta.url));

// A real, non-@ui5 node_modules package (the integration fixture's stub tool). Requiring it through a
// require anchored at the package resolves its index.js. This file runs in its own AVA process, so the
// package is loaded fresh here, because the resolve hook only fires on a module's FIRST resolution in a
// process (a cached require does not re-fire it), which is why this is a dedicated file rather than another case
// in the integration test.
const stubToolDir = path.join(dirname, "../../../fixtures/application.a/node_modules/stub-tool");
const requireFromStubTool = createRequire(path.join(stubToolDir, "index.js"));

// Fixtures for the capture re-fire test: a CJS and an ESM tool package under node_modules. The CJS one
// exercises the require path (fires only on the first resolution in the process); the ESM one exercises
// the import() path (re-fires on every call even when the module is cached).
const nmDir = path.join(dirname, "../../../fixtures/application.a/node_modules");
const requireRefireTool = createRequire(path.join(nmDir, "cjs-refire-tool", "index.js"));
const esmRefireToolUrl = pathToFileURL(path.join(nmDir, "esm-refire-tool", "index.js")).href;
// A CJS tool required cold only by the nested-capture test, so its resolution fires the hook there (other
// tests do not touch it, so it is not already cached by the time that test runs).
const requireNestedInner = createRequire(path.join(nmDir, "nested-inner-tool", "index.js"));

test.serial("endCapture folds each tracked package's package.json into the set", (t) => {
	const capture = beginCapture();
	runWithCapture(capture, () => requireFromStubTool("stub-tool"));
	const files = endCapture(capture);

	t.true(files.some((file) => file.endsWith(path.join("stub-tool", "index.js"))),
		"captures the tool's loaded module file");
	// The resolver reads package.json as metadata but the tool never imports it, so it is only in the set
	// because endCapture adds it explicitly. This is what makes a version-only
	// bump observable.
	t.true(files.some((file) => file.endsWith(path.join("stub-tool", "package.json"))),
		"folds the tool package's package.json into the set even though it is not imported");
});

test.serial("endCapture records a resolve-only lookup and folds the package.json (the jsdoc path)", (t) => {
	// jsdoc has no dedicated tracking: generateJsdoc resolves jsdoc's entry on the main thread with
	// import.meta.resolve, which resolves without loading the module. That resolve must still fire the hook
	// and be captured, and the recorder must fold in the package's package.json so a jsdoc version bump moves
	// the stage's digest. Uses jsdoc's real entry, the exact specifier generateJsdoc resolves.
	const capture = beginCapture();
	runWithCapture(capture, () => {
		import.meta.resolve("jsdoc/jsdoc.js");
	});
	const files = endCapture(capture);

	t.true(files.some((file) => file.endsWith(path.join("jsdoc", "jsdoc.js"))),
		"a resolve-only lookup (no module load) is captured");
	t.true(files.some((file) => file.endsWith(path.join("jsdoc", "package.json"))),
		"the package's package.json is folded in, so a jsdoc version bump is observed");
});

test.serial("a resolution outside any capture scope is not recorded", (t) => {
	// A resolution that runs outside runWithCapture (as a host program's concurrent import would) has no
	// active scope, so getStore() is undefined and the hook ignores it. This is what lets the recorder
	// associate resolutions with the task and drop unrelated ones. import.meta.resolve re-fires the hook on
	// every call, so this is a genuine resolution that simply happens outside the scope.
	const capture = beginCapture();
	import.meta.resolve("jsdoc/jsdoc.js");
	const files = endCapture(capture);

	t.deepEqual(files, [], "a resolution fired outside the capture scope is not attributed to it");
});

test("recordExternalToolFiles adds reported resolutions to the active capture, folding package.json", (t) => {
	// A worker tool reports the resolutions it made in its own realm; recordExternalToolFiles injects them
	// into the active capture as if the main-thread hook had seen them, so a subtree (entry + a deeper file)
	// is tracked, not just the entry. Relative specifiers here isolate this from the candidate logic.
	const toolDir = path.resolve(dirname, "nm-fixture/node_modules/worker-tool");
	const entryUrl = pathToFileURL(path.join(toolDir, "dist", "bundle.js")).href;
	const depUrl = pathToFileURL(path.join(toolDir, "lib", "dep.js")).href;
	const capture = beginCapture();
	runWithCapture(capture, () => {
		recordExternalToolFiles([
			{url: entryUrl, parentURL: undefined, specifier: "worker-tool"},
			{url: depUrl, parentURL: entryUrl, specifier: "./lib/dep.js"},
		]);
	});
	const files = endCapture(capture);

	t.true(files.some((f) => f.endsWith(path.join("worker-tool", "dist", "bundle.js"))),
		"a reported worker-tool file is captured");
	t.true(files.some((f) => f.endsWith(path.join("worker-tool", "lib", "dep.js"))),
		"a reported transitive file is captured, so the subtree (not just the entry) is tracked");
	t.true(files.some((f) => f.endsWith(path.join("worker-tool", "package.json"))),
		"the package's package.json is folded in like any observed resolution");
});

test("recordExternalToolFiles folds the nearer lookup-position package.json for a bare specifier", (t) => {
	// A bare specifier walks node_modules, so a nearer copy could displace the resolved one. The positions
	// probed-and-empty (here host-tool's own node_modules) are folded as absent package.json paths, so a
	// copy appearing there later moves the digest even though the recorded files are unchanged.
	const nm = path.resolve(dirname, "nm-fixture/node_modules");
	const resolvedUrl = pathToFileURL(path.join(nm, "worker-tool", "dist", "bundle.js")).href;
	const importerUrl = pathToFileURL(path.join(nm, "host-tool", "index.js")).href;
	const capture = beginCapture();
	runWithCapture(capture, () => {
		recordExternalToolFiles([{url: resolvedUrl, parentURL: importerUrl, specifier: "worker-tool"}]);
	});
	const files = endCapture(capture);

	t.true(files.some((f) =>
		f.endsWith(path.join("host-tool", "node_modules", "worker-tool", "package.json"))),
	"the nearer node_modules/<pkg>/package.json lookup position is folded");
});

test("recordExternalToolFiles folds no candidate for a relative specifier", (t) => {
	// A relative specifier is pinned to its parent's directory and cannot be node_modules-displaced.
	const nm = path.resolve(dirname, "nm-fixture/node_modules");
	const resolvedUrl = pathToFileURL(path.join(nm, "worker-tool", "lib", "dep.js")).href;
	const importerUrl = pathToFileURL(path.join(nm, "worker-tool", "index.js")).href;
	const capture = beginCapture();
	runWithCapture(capture, () => {
		recordExternalToolFiles([{url: resolvedUrl, parentURL: importerUrl, specifier: "./lib/dep.js"}]);
	});
	const files = endCapture(capture);

	t.false(files.some((f) => f.split(`${path.sep}node_modules${path.sep}`).length > 2),
		"no nearer lookup position (a nested node_modules path) is folded for a relative specifier");
});

test("recordExternalToolFiles folds no candidate when the importer is unknown", (t) => {
	// Without a parentURL (an entry resolution) the probe positions are unknown, so no candidate is folded.
	const nm = path.resolve(dirname, "nm-fixture/node_modules");
	const resolvedUrl = pathToFileURL(path.join(nm, "worker-tool", "dist", "bundle.js")).href;
	const capture = beginCapture();
	runWithCapture(capture, () => {
		recordExternalToolFiles([{url: resolvedUrl, parentURL: undefined, specifier: "worker-tool"}]);
	});
	const files = endCapture(capture);

	t.false(files.some((f) => f.split(`${path.sep}node_modules${path.sep}`).length > 2),
		"no nearer lookup position (a nested node_modules path) is folded without an importer");
});

test("recordExternalToolFiles folds no candidate for a subpath-imports specifier", (t) => {
	// A package's own "imports" map specifier (#internal) does not walk node_modules for a package, so it
	// gets no nearer lookup position even though it is neither relative nor scheme-prefixed.
	const nm = path.resolve(dirname, "nm-fixture/node_modules");
	const resolvedUrl = pathToFileURL(path.join(nm, "worker-tool", "lib", "internal.js")).href;
	const importerUrl = pathToFileURL(path.join(nm, "host-tool", "index.js")).href;
	const capture = beginCapture();
	runWithCapture(capture, () => {
		recordExternalToolFiles([{url: resolvedUrl, parentURL: importerUrl, specifier: "#internal"}]);
	});
	const files = endCapture(capture);

	t.false(files.some((f) => f.split(`${path.sep}node_modules${path.sep}`).length > 2),
		"no nearer lookup position is folded for a #imports specifier");
});

test("recordExternalToolFiles skips a malformed entry without a string url", (t) => {
	// Reports cross a realm boundary (a worker), so a malformed entry must not reach endCapture and throw.
	const nm = path.resolve(dirname, "nm-fixture/node_modules");
	const goodUrl = pathToFileURL(path.join(nm, "worker-tool", "dist", "bundle.js")).href;
	const capture = beginCapture();
	runWithCapture(capture, () => {
		recordExternalToolFiles([{parentURL: undefined, specifier: "worker-tool"}, {url: goodUrl}]);
	});
	const files = endCapture(capture);

	t.true(files.some((f) => f.endsWith(path.join("worker-tool", "dist", "bundle.js"))),
		"the well-formed entry is still recorded");
	t.notThrows(() => endCapture(capture), "a malformed entry does not reach endCapture");
});

test("recordExternalToolFiles outside any capture scope is a no-op", (t) => {
	// Mirrors the hook: a resolution reported with no active scope has nowhere to go and is dropped.
	const capture = beginCapture();
	recordExternalToolFiles([{url: "file:///app/node_modules/worker-tool/dist/bundle.js",
		parentURL: undefined, specifier: "worker-tool"}]);
	const files = endCapture(capture);

	t.deepEqual(files, [], "a report fired outside the capture scope is not attributed to it");
});

test("shareToolFiles memoizes a non-empty set and recalls it for a blind capture", (t) => {
	const files = ["/nm/tool/index.js", "/nm/tool/package.json"];

	// First project captures the set: it is stored and returned unchanged.
	t.deepEqual(shareToolFiles("taskA\0stepX", files), files, "a non-empty set is returned as-is");
	// Later project's capture is blind (empty): the stored set is recalled.
	t.deepEqual(shareToolFiles("taskA\0stepX", []), files, "an empty capture recalls the stored set");
});

test("shareToolFiles keeps keys independent and returns empty for an unknown key", (t) => {
	shareToolFiles("taskB\0stepX", ["/nm/b/index.js"]);

	t.deepEqual(shareToolFiles("taskC\0stepX", []), [],
		"an unknown key recalls nothing, not another key's set");
});

test("shareToolFiles does not let a blind capture overwrite a stored set", (t) => {
	const files = ["/nm/tool/index.js"];
	shareToolFiles("taskD\0stepX", files);
	shareToolFiles("taskD\0stepX", []); // blind capture must not clear the memo

	t.deepEqual(shareToolFiles("taskD\0stepX", []), files,
		"the stored set survives an intervening empty capture");
});

test("shareToolFiles unions a later subset into the stored set rather than replacing it", (t) => {
	// Cold capture of a tool's whole subtree.
	const subtree = ["/nm/tool/entry.js", "/nm/tool/lib/a.js", "/nm/tool/package.json"];
	t.deepEqual(shareToolFiles("taskE\0stepX", subtree), subtree, "first capture is stored and returned");

	// A later project re-captures only the entry (the cached module re-fires the hook for its entry alone).
	// The memo must grow to the union, never shrink to the subset, so the subtree is not lost.
	const unioned = shareToolFiles("taskE\0stepX", ["/nm/tool/entry.js"]);
	t.deepEqual(unioned, subtree, "an entry-only re-capture returns the retained subtree, not the subset");

	// A capture carrying a genuinely new path adds it to the union.
	t.deepEqual(shareToolFiles("taskE\0stepX", ["/nm/tool/lib/b.js"]),
		["/nm/tool/entry.js", "/nm/tool/lib/a.js", "/nm/tool/lib/b.js", "/nm/tool/package.json"],
		"a new path is unioned into the stored set");
});

test("isToolFile excludes the UI5 tooling packages but tracks @ui5-scoped application packages", (t) => {
	const nm = "file:///app/node_modules/";

	// UI5 tooling packages: their versions are already folded into the build signature, so excluded.
	for (const tooling of ["@ui5/builder", "@ui5/fs", "@ui5/project", "@ui5/logger"]) {
		t.false(isToolFile(`${nm}${tooling}/lib/index.js`), `${tooling} is a barrier (excluded)`);
	}

	// @ui5-scoped application dependencies a task bundles are NOT tooling, so they are tracked. This is
	// the @ui5/webcomponents case: the old flat `@ui5/*` filter dropped them and missed version/entry bumps.
	t.true(isToolFile(`${nm}@ui5/webcomponents/dist/Button.js`),
		"@ui5/webcomponents (an application dependency) is tracked");
	t.true(isToolFile(`${nm}@ui5/webcomponents-base/dist/Device.js`),
		"@ui5/webcomponents-base is tracked");

	// Non-@ui5 packages are tracked, including build plumbing (no special-casing): tracking is fail-safe.
	t.true(isToolFile(`${nm}chart.js/dist/chart.cjs`), "a plain npm package is tracked");
	t.true(isToolFile(`${nm}workerpool/src/index.js`), "workerpool is tracked like any other package");

	// Not under node_modules (e.g. a workspace package resolved to its realpath) is not a tool file.
	t.false(isToolFile("file:///repo/packages/logger/lib/index.js"), "a non-node_modules path is not a tool");
});

test("isToolFile keys the barrier on the owning package, so a tool nested under tooling is tracked", (t) => {
	// The owning package is the LAST /node_modules/ segment. A tool hoisted under a tooling package is
	// attributed to the tool, not the tooling package, so it stays tracked.
	t.true(isToolFile("file:///app/node_modules/@ui5/builder/node_modules/terser/dist/bundle.min.js"),
		"terser nested under @ui5/builder is attributed to terser and tracked");
	// A non-tooling @ui5 package nested under a tooling package is likewise tracked by its own name.
	t.true(isToolFile("file:///app/node_modules/@ui5/project/node_modules/@ui5/webcomponents/dist/a.js"),
		"@ui5/webcomponents nested under @ui5/project is attributed to @ui5/webcomponents and tracked");
});

test.serial("a cold require is captured, a warm require of the same module is not, import() always re-fires",
	async (t) => {
		// The capture window observes a module only when a resolution fires the hook. Node's CJS loader
		// returns an already-cached module before consulting the hook, so a second require() of the same
		// module adds nothing; a dynamic import() re-fires on every call even when cached. A tool a capture
		// window must observe therefore has to be loaded for the first time inside that window, or reached via
		// import(). This precondition is why the recorder is sound for the shipped tasks;
		// pinning it here makes a regression (e.g. a loader change, or relying on a warm require) fail loudly.

		// Cold require inside a scope: the first resolution in this process fires the hook.
		const cold = beginCapture();
		runWithCapture(cold, () => requireRefireTool("cjs-refire-tool"));
		const coldFiles = endCapture(cold);
		t.true(coldFiles.some((f) => f.endsWith(path.join("cjs-refire-tool", "index.js"))),
			"a cold require is captured");

		// Warm require of the now-cached module inside a fresh scope: the CJS loader short-circuits before
		// the hook, so nothing is added.
		const warm = beginCapture();
		runWithCapture(warm, () => requireRefireTool("cjs-refire-tool"));
		const warmFiles = endCapture(warm);
		t.false(warmFiles.some((f) => f.endsWith(path.join("cjs-refire-tool", "index.js"))),
			"a warm require of an already-cached CJS module is not captured");

		// Dynamic import() re-fires even when the module is cached: capture it twice, both scopes see it.
		const esm1 = beginCapture();
		await runWithCapture(esm1, () => import(esmRefireToolUrl));
		const esm1Files = endCapture(esm1);
		t.true(esm1Files.some((f) => f.endsWith(path.join("esm-refire-tool", "index.js"))),
			"a cold import() is captured");

		const esm2 = beginCapture();
		await runWithCapture(esm2, () => import(esmRefireToolUrl));
		const esm2Files = endCapture(esm2);
		t.true(esm2Files.some((f) => f.endsWith(path.join("esm-refire-tool", "index.js"))),
			"a second import() of the cached module still re-fires the hook and is captured");
	});

test.serial("nested capture scopes attribute resolutions to the scope running when each fired",
	async (t) => {
		// Scopes are held in an AsyncLocalStorage, so they nest: an inner scope shadows the outer while it
		// runs, and the hook attributes each resolution to whichever scope was active when it fired. A
		// resolution fired inside the inner scope lands in the inner set; one fired in the outer scope, before
		// the inner opens, lands in the outer set. (Concurrency, two sibling scopes open at once, is covered at
		// the Node level by the ALS propagation spike; a resolution outside any scope is covered above.)

		let innerFiles;
		const outer = beginCapture();
		await runWithCapture(outer, async () => {
			// Resolution #1 fires while only the outer scope is active -> belongs to outer.
			await import(esmRefireToolUrl);

			const inner = beginCapture();
			// Resolution #2 fires while the inner scope is active -> belongs to inner, not outer. A dedicated
			// cold CJS module, so its require fires the hook here (a warm require would capture nothing).
			runWithCapture(inner, () => requireNestedInner("nested-inner-tool"));
			innerFiles = endCapture(inner);
		});
		const outerFiles = endCapture(outer);

		t.true(innerFiles.some((f) => f.endsWith(path.join("nested-inner-tool", "index.js"))),
			"the inner scope captures the resolution fired while it was active");
		t.false(innerFiles.some((f) => f.endsWith(path.join("esm-refire-tool", "index.js"))),
			"the inner scope does not capture a resolution fired before it opened");
		t.true(outerFiles.some((f) => f.endsWith(path.join("esm-refire-tool", "index.js"))),
			"the outer scope captures its own resolution");
		t.false(outerFiles.some((f) => f.endsWith(path.join("nested-inner-tool", "index.js"))),
			"the outer scope does not absorb the inner scope's resolution");
	});
