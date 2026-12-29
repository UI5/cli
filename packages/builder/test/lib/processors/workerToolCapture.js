import test from "ava";
import path from "node:path";
import {fileURLToPath} from "node:url";
import {Worker} from "node:worker_threads";

const dirname = path.dirname(fileURLToPath(import.meta.url));
const probePath = path.join(dirname, "__helper__", "workerToolCaptureProbe.js");
// The fixture tool lives under test/fixtures/ so the repo's gitignore tracks its node_modules
// (node_modules is ignored everywhere except under test/fixtures/**).
const fixtureEntry = path.join(dirname, "..", "..", "fixtures", "workerToolCapture",
	"node_modules", "probe-tool", "index.js");

// The capture helper no-ops on the main thread by design, so the hook behavior is exercised in a real
// worker thread via the probe, which reports the captured set back.
function runProbe(entry) {
	return new Promise((resolve, reject) => {
		const worker = new Worker(probePath, {workerData: {entry}});
		worker.once("message", (msg) => {
			worker.terminate();
			resolve(msg);
		});
		worker.once("error", (err) => {
			worker.terminate();
			reject(err);
		});
	});
}

test("captures the tool subtree resolved in the worker realm and returns it on every read", async (t) => {
	const {first, second} = await runProbe(fixtureEntry);

	t.true(first.some((r) => r.url.endsWith("/probe-tool/index.js")),
		"the tool entry resolved in the worker is captured");
	t.true(first.some((r) => r.url.endsWith("/probe-tool/lib/dep.js")),
		"a transitive file the tool requires is captured, so the subtree is tracked, not just the entry");
	t.true(first.every((r) => r.url.startsWith("file:") && r.url.includes("/node_modules/")),
		"only file: URLs under node_modules are captured");
	t.true(first.every((r) => "specifier" in r && "parentURL" in r),
		"each resolution carries its specifier and importer so the recorder can fold nearer lookup positions");

	t.deepEqual(second, first,
		"a second read returns the same set: the accumulator is not consumed, so a later reader " +
		"(e.g. a standard task after a custom task reused the pool) still receives the full subtree");
});
