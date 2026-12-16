import module from "node:module";
import {isMainThread} from "node:worker_threads";

/**
 * Captures the tool files loaded inside a worker realm, so the main thread can fold them into the build
 * cache's tool-content signature.
 *
 * A standard task may offload its tool to a worker thread (minify -> terser, buildThemes -> less-openui5).
 * That worker is a separate realm the main-thread tool-dependency recorder cannot observe, so without this
 * the stage tracks the tool only at version level (the entry the dispatch resolves on the main thread). This
 * module installs a resolve hook in the worker realm and accumulates every resolved `file:` URL under a
 * `node_modules`, which the worker reports back to the main thread (see
 * {@link @ui5/project/build/helpers/TaskUtil#recordToolDependencies}) so a change to the tool or any of its
 * transitive dependencies invalidates the stage.
 *
 * The filter here is deliberately coarse (only "is it under a node_modules"): the UI5-tooling barrier and the
 * `package.json` folding live in the project recorder's `endCapture`/`isToolFile`, applied once on the main
 * thread, so this module carries no knowledge of which packages are tools.
 *
 * @private
 * @module @ui5/builder/processors/workerToolCapture
 */

let hookInstalled = false;
const capturedToolFiles = new Set();

/**
 * Installs the resolve hook in the current realm, unless this is the main thread. Idempotent.
 *
 * The worker entry modules (`minifierWorker.js`, `themeBuilderWorker.js`) are also imported on the main
 * thread (for their serialize helpers, and for the in-process no-workers path), so installing
 * unconditionally would add a resolve hook that fires on every main-thread resolution for no benefit: the
 * project recorder's own main-thread hook already observes an in-process tool load. The `isMainThread` guard
 * keeps this hook to the worker realm it is meant for.
 *
 * Must be called before the tool's module graph loads. In an ES module every static `import` evaluates
 * before any module-body code, so a worker that wants its tool captured installs the hook at module top and
 * loads the tool with a dynamic `import()` afterwards.
 *
 * @private
 */
export function installToolCaptureHook() {
	if (isMainThread || hookInstalled) {
		return;
	}
	hookInstalled = true;
	module.registerHooks({
		resolve(specifier, context, nextResolve) {
			const result = nextResolve(specifier, context);
			if (typeof result?.url === "string" && result.url.startsWith("file:") &&
				result.url.includes("/node_modules/")) {
				capturedToolFiles.add(result.url);
			}
			return result;
		},
	});
}

/**
 * Returns the tool files captured since the last call and clears the accumulator.
 *
 * A pooled worker is long-lived and handles many executions, but a module loads only once per realm, so the
 * resolve hook fires for the tool's subtree on the first execution and not again. Returning the set once and
 * clearing it means the first execution reports the subtree and later executions report an empty array. The
 * main thread's growing-only record treats an empty report as "nothing new", never a shrink.
 *
 * @private
 * @returns {string[]} The captured `file:` URLs
 */
export function takeCapturedToolFiles() {
	const files = [...capturedToolFiles];
	capturedToolFiles.clear();
	return files;
}
