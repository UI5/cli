import module from "node:module";
import {AsyncLocalStorage} from "node:async_hooks";
import {fileURLToPath} from "node:url";
import {getLogger} from "@ui5/logger";
const log = getLogger("build:helpers:ToolDependencyRecorder");

/**
 * Records a task's external tool dependencies.
 *
 * A build task may load an external tool to transform content. The tool's version is an input to the
 * build, but the cache never observes it, so a tool change with no @ui5/builder release is a stale cache
 * hit. This recorder observes which module
 * files a task resolves during execution via {@link module.registerHooks}, so their content can be
 * folded into the stage signature.
 *
 * The hook is installed once per thread and is a no-op outside a capture. {@link runWithCapture} runs a
 * task's (or step's, or module load's) work inside a capture scope held in an {@link AsyncLocalStorage}; the
 * hook attributes each resolution to the scope it, or an async continuation of it, runs in, so resolutions
 * from unrelated async work are ignored (a host program that invokes the build API and imports its own
 * modules concurrently does not pollute a task's set). {@link endCapture} returns the tool files observed in
 * the scope. `resolve` fires on every ESM `import` (including a dynamic `import()` of an already-cached
 * module) and on the first `require` of a CJS module. It does NOT fire on a `require` of an already-cached
 * CJS module: Node's CJS loader returns the cached export before consulting the hook. So a tool a capture
 * must observe has to be loaded for the first time inside the scope, or reached via `import()` which
 * re-fires regardless of cache state.
 *
 * Scopes nest via the AsyncLocalStorage (an inner scope shadows the outer while it runs); the module-load
 * capture is plan-time and separate from the per-stage execution scope, and the shipped executor runs tasks
 * and projects serially, so scopes never overlap in practice. A package-name filter ({@link isToolFile})
 * excludes the UI5 tooling packages. The hook is per-realm, so a tool loaded in a worker thread is not
 * observed here; the worker dispatch resolves such a tool's entry on the main thread, within the scope, so
 * it is recorded at version level (entry + `package.json`).
 *
 * @module @ui5/project/build/helpers/ToolDependencyRecorder
 */

let hookInstalled = false;
// The capture Set for the scope currently running, held by async context: a resolution is attributed to the
// task (or step, or module load) whose runWithCapture scope it, or an async continuation of it, runs in.
// Outside any scope getStore() is undefined, so a resolution from unrelated async work is ignored.
const captureStore = new AsyncLocalStorage();

// UI5 tooling packages whose versions are already folded into the build signature (a change inside one
// ships as a release that bumps its version and invalidates the cache), or that cannot affect build output
// at all (logger). Re-tracking their files as tool content would be redundant, so they are excluded.
// Matched against the file's OWNING package name, so an @ui5-scoped application dependency a task bundles
// is NOT excluded and is tracked like any other package.
const UI5_TOOLING_BARRIER = new Set(["@ui5/builder", "@ui5/fs", "@ui5/project", "@ui5/logger"]);

/**
 * Installs the resolve hook once per thread. Idempotent.
 */
function ensureHookInstalled() {
	if (hookInstalled) {
		return;
	}
	hookInstalled = true;
	module.registerHooks({
		resolve(specifier, context, nextResolve) {
			const result = nextResolve(specifier, context);
			// Attribution is by async execution scope (captureStore), not by context.parentURL. parentURL is
			// the importing module, not the task: a tool reached through task code resolves with a shared
			// processor or a nested dependency as its parent, so recovering the task from it would mean walking
			// an import chain that bottoms out in shared build infrastructure (the step runner, the task
			// repository), not a per-task root. A module also resolves once per realm, so parentURL sees only
			// the first importer; a second task reusing an already-loaded tool fires no resolution to attribute
			// to it at all. The association we need is temporal, which resolutions happen while a task runs, so
			// runWithCapture tags the task's whole async execution and the hook records resolutions in that
			// scope and nothing outside it.
			// Only file: resolutions are tool candidates; node: builtins and other schemes are skipped.
			const capture = captureStore.getStore();
			if (capture && typeof result?.url === "string" && result.url.startsWith("file:")) {
				capture.add(result.url);
			}
			return result;
		},
	});
	log.verbose("Installed module resolution hook for tool-dependency recording");
}

/**
 * The owning package name of a file: URL under a node_modules: the segment after the LAST `/node_modules/`
 * (two segments for an `@scope/name` package), or null when the URL is not under a node_modules.
 *
 * Using the LAST `/node_modules/` means the name is the package that actually ships the file, so a tool
 * nested under a tooling package's node_modules is attributed to the nested package, not the enclosing
 * tooling package, and stays tracked.
 *
 * @param {string} fileUrl A file: URL
 * @returns {string|null} The owning package name, or null
 */
function packageNameOf(fileUrl) {
	const marker = "/node_modules/";
	const markerStart = fileUrl.lastIndexOf(marker);
	if (markerStart === -1) {
		return null;
	}
	const segments = fileUrl.slice(markerStart + marker.length).split("/");
	const packageSegmentCount = segments[0].startsWith("@") ? 2 : 1;
	if (segments.length < packageSegmentCount) {
		return null;
	}
	return segments.slice(0, packageSegmentCount).join("/");
}

/**
 * Whether a resolved file URL counts as a tracked tool file.
 *
 * The file must live under a node_modules (an installed package), and its owning package must not be a UI5
 * tooling package already covered by the build signature ({@link UI5_TOOLING_BARRIER}). Only the UI5
 * *tooling* packages are barriers: a dependency in the `@ui5` scope that a task bundles is tracked like
 * any other package, so a version or entry change to it still moves the stage's tool-content digest.
 *
 * @param {string} fileUrl A file: URL
 * @returns {boolean}
 */
export function isToolFile(fileUrl) {
	const packageName = packageNameOf(fileUrl);
	if (!packageName) {
		return false;
	}
	return !UI5_TOOLING_BARRIER.has(packageName);
}

/**
 * Begins a capture. Returns a capture object: run the work to observe inside it with {@link runWithCapture},
 * then finalize it with {@link endCapture}.
 *
 * @public
 * @returns {Set<string>} An opaque capture object to pass to {@link runWithCapture} and {@link endCapture}
 */
export function beginCapture() {
	ensureHookInstalled();
	return new Set();
}

/**
 * Runs `fn` within `capture`: every module resolution `fn` triggers, directly or in an async continuation,
 * is attributed to `capture`. Resolutions from async work outside this scope are not. Returns `fn`'s return
 * value (await it if `fn` is async), so observation covers the whole of `fn`'s execution.
 *
 * @public
 * @param {Set<string>} capture The capture object from {@link beginCapture}
 * @param {Function} fn The work to observe
 * @returns {*} `fn`'s return value
 */
export function runWithCapture(capture, fn) {
	return captureStore.run(capture, fn);
}

/**
 * Adds externally observed tool files to the capture scope currently running, as if the resolve hook had
 * seen them. A build task whose tool loads in a realm the main-thread hook cannot observe (a worker thread)
 * captures the tool's resolutions in that realm and reports the resolved `file:` URLs back here, so the
 * stage's tool-content signature covers the tool's subtree rather than only its main-thread-resolved entry.
 *
 * The URLs are the same shape the hook records (`file:` URLs from a resolution's `result.url`), so
 * {@link endCapture} filters and folds them identically. A call outside any capture scope is a no-op, the
 * same as a resolution the hook sees outside a scope.
 *
 * @public
 * @param {string[]} fileUrls Resolved `file:` URLs observed outside this realm (e.g. reported by a worker)
 */
export function recordExternalToolFiles(fileUrls) {
	const capture = captureStore.getStore();
	if (!capture) {
		return;
	}
	for (const url of fileUrls) {
		capture.add(url);
	}
}

/**
 * Derives the `package.json` URL of the package a tool file belongs to.
 *
 * The resolver reads a package's `package.json` as metadata, but the tool never `import`s it, so it is
 * absent from the observed resolutions. Folding it into the tracked set anyway makes "content subsumes
 * version" literally true (a version-only bump whose shipped files are byte-identical still moves the
 * digest) and captures declared-surface changes (`dependencies` ranges, `exports`/`main`) that alter
 * resolution without changing a currently-loaded file.
 *
 * Keyed on the owning package (the LAST `/node_modules/` segment, via {@link packageNameOf}), so a nested
 * dependency resolves to its own `package.json`, not a hoisted copy.
 *
 * @param {string} fileUrl A file: URL under a node_modules
 * @returns {string|null} The package's `package.json` file: URL, or null if none can be derived
 */
function packageJsonUrlOf(fileUrl) {
	const marker = "/node_modules/";
	const markerStart = fileUrl.lastIndexOf(marker);
	const packageName = packageNameOf(fileUrl);
	if (markerStart === -1 || !packageName) {
		return null;
	}
	const afterMarker = markerStart + marker.length;
	return `${fileUrl.slice(0, afterMarker)}${packageName}/package.json`;
}

/**
 * Finalizes a capture and returns the tool files observed in it, as absolute paths. Each tracked package's
 * `package.json` is folded in alongside the observed files (see {@link packageJsonUrlOf}).
 *
 * @public
 * @param {Set<string>} capture The capture object from {@link beginCapture}
 * @returns {string[]} Sorted absolute paths of the resolved tool files
 */
export function endCapture(capture) {
	const files = new Set();
	for (const url of capture) {
		if (!isToolFile(url)) {
			continue;
		}
		files.add(fileURLToPath(url));
		const packageJsonUrl = packageJsonUrlOf(url);
		if (packageJsonUrl) {
			files.add(fileURLToPath(packageJsonUrl));
		}
	}
	return [...files].sort();
}

// A stage's recorded tool set, keyed by its logical stage id (taskName + step name), shared across the
// projects of one process. An in-process tool loads once per realm, and a cached require does not re-fire
// the resolve hook, so the first project of a `ui5 build --all` run captures the tool but a later project's
// identical stage captures nothing. The sticky record in BuildStageCache only spans builds of one project,
// so without this the later project records an empty set and serves the tool stale. The worker path does not
// need this (its collector accumulates at module level and returns the full set on every call).
const sharedToolFiles = new Map();

/**
 * Shares a stage's captured tool files across the projects of one process.
 *
 * Call it with the tool set a stage captured this build, keyed by the stage's logical id. A non-empty set
 * is **unioned** into the set memoized under the key and the union is returned; an empty set is treated as
 * "the capture was blind this project" and the memoized set (or empty) is returned unchanged. The key is
 * the same across projects for a standard task, so the recalled set belongs to the same module and the
 * same tools.
 *
 * Unioning rather than replacing matters because a re-captured set can be a strict subset of a prior
 * capture: a second `import()`/`require` of an already-loaded module re-fires the resolve hook only for the
 * module's entry, not for the subtree the first load resolved. Replacing on a non-empty capture would then
 * let a later project's entry-only re-capture overwrite an earlier project's full subtree. The memo only
 * grows (never shrinks), so the worst case is a spurious stage re-run, never a dropped tool.
 *
 * @public
 * @param {string} key The stage's logical id (e.g. `${taskName}\0${stepName}`)
 * @param {string[]} files The tool files the stage captured this build
 * @returns {string[]} The files to record: the captured set unioned with any prior project's set
 */
export function shareToolFiles(key, files) {
	const existing = sharedToolFiles.get(key);
	if (files.length === 0) {
		return existing ?? [];
	}
	if (!existing) {
		sharedToolFiles.set(key, files);
		return files;
	}
	const merged = [...new Set([...existing, ...files])].sort();
	sharedToolFiles.set(key, merged);
	return merged;
}
