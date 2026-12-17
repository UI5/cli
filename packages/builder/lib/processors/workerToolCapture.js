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
// Observed resolutions in this realm, keyed by url+parentURL+specifier so a repeated resolution is recorded
// once. Each value is {url, parentURL, specifier}: the project recorder needs the specifier and importer to
// fold a bare specifier's nearer lookup positions, not just the resolved url.
const capturedResolutions = new Map();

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
				const parentURL = context?.parentURL;
				capturedResolutions.set(`${result.url}\0${parentURL}\0${specifier}`,
					{url: result.url, parentURL, specifier});
			}
			return result;
		},
	});
}

/**
 * Returns all tool resolutions captured in this worker realm so far. Does not clear the accumulator.
 *
 * A pooled worker is long-lived and shared across executions, and across tasks: the shared minifier/theme
 * pool can be reused by a custom task before the standard task runs. The captured set is therefore kept for
 * the worker's lifetime and returned in full on every execution, so whichever task reads it, in whatever
 * order, receives the complete subtree. Clearing on read would let the first reader consume it: a custom
 * task (whose taskUtil has no reporting method, so it discards the report) could then leave the following
 * standard task with an empty set, dropping the subtree back to version level and missing a transitive bump.
 * A module loads once per realm, so the hook fires for the tool's subtree on the first execution and not
 * again; the set is stable afterwards and re-returning it is cheap. The main thread's growing-only record
 * folds the repeated set idempotently.
 *
 * Each entry is `{url, parentURL, specifier}`, so the project recorder can fold a bare specifier's
 * nearer `node_modules/<pkg>` lookup positions, not just the resolved file.
 *
 * @private
 * @returns {Array<{url: string, parentURL: (string|undefined), specifier: string}>} The captured resolutions
 */
export function getCapturedToolFiles() {
	return [...capturedResolutions.values()];
}
