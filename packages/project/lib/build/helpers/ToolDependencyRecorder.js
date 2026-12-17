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
				addResolution(capture, {url: result.url, parentURL: context.parentURL, specifier});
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
 * Adds externally observed tool resolutions to the capture scope currently running, as if the resolve hook
 * had seen them. A build task whose tool loads in a realm the main-thread hook cannot observe (a worker
 * thread) captures the tool's resolutions in that realm and reports them back here, so the stage's
 * tool-content signature covers the tool's subtree rather than only its main-thread-resolved entry.
 *
 * Each reported resolution carries the resolved `file:` URL plus the `specifier` and importer `parentURL`,
 * so a bare specifier gets the same nearer-lookup folding ({@link nearerLookupPackageJsonUrls})
 * the main-thread hook applies. The resulting URLs are the same shape the hook records, so {@link
 * endCapture} filters and folds them identically. A call outside any capture scope is a no-op, the same as
 * a resolution the hook sees outside a scope.
 *
 * Internal to the standard-task tool tracking: reached only through
 * {@link @ui5/project/build/helpers/TaskUtil#recordToolDependencies}. The input shape (resolution objects,
 * not plain URL strings) is part of that internal contract.
 *
 * @private
 * @param {Array<{url: string, parentURL: (string|undefined), specifier: (string|undefined)}>} resolutions
 *   Resolutions observed outside this realm (e.g. reported by a worker)
 */
export function recordExternalToolFiles(resolutions) {
	const capture = captureStore.getStore();
	if (!capture) {
		return;
	}
	for (const resolution of resolutions) {
		addResolution(capture, resolution);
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
 * Whether a module specifier is a bare package specifier (e.g. `terser`, `@scope/pkg`, `pkg/sub`), as
 * opposed to a relative (`./x`), absolute (`/x`), subpath-imports (`#internal`) or scheme-prefixed
 * (`node:`, `file:`, a Windows drive `C:`) specifier. Only a bare specifier walks the `node_modules` chain,
 * so only it can be displaced by a closer install (see {@link nearerLookupPackageJsonUrls}).
 *
 * @param {string} specifier The resolution's specifier
 * @returns {boolean}
 */
function isBareSpecifier(specifier) {
	if (typeof specifier !== "string" || specifier === "") {
		return false;
	}
	// Relative, absolute, or a package's own "imports" subpath (#...): none walk node_modules for <pkg>.
	if (specifier.startsWith(".") || specifier.startsWith("/") || specifier.startsWith("#")) {
		return false;
	}
	// A scheme (node:, file:, http:) or a Windows drive letter (C:) is not a bare specifier.
	return !/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(specifier);
}

/**
 * The `package.json` URLs of the `node_modules/<pkg>` lookup positions that sit **nearer** to the importer
 * than the one the specifier actually resolved to, i.e. the positions Node probed and found empty while
 * walking up from the importer. If any of these later fills in (a version-incompatible nested install, an
 * `overrides` change, a workspace reshuffle), the specifier would resolve to that nearer copy instead, even
 * though every recorded file stays byte-identical. Folding these (absent) `package.json` paths into the
 * tracked set lets the content digest notice such a displacement: an absent position folds a stable
 * `<missing>` marker, and a copy appearing there folds its bytes and moves the digest.
 *
 * `parentURL` is used only to locate these nearer positions, not to attribute the resolution to a task
 * (attribution is the {@link AsyncLocalStorage} scope). Over-enumeration is harmless (an absent position
 * never fires), so the walk does not replicate Node's full resolution rules; it must only not miss a level
 * between the importer and the resolved package's base.
 *
 * This assumes npm's nested-hoisting layout, where the importer sits under the directory that holds the
 * winning `node_modules`. In layouts where the importer and the resolved package live in separate subtrees
 * (pnpm's `.pnpm` store, a symlinked or `file:`-linked tool, cross-workspace hoisting), `parentURL` is not
 * under the base and no positions are emitted; such a tool keeps only version-level protection (its entry
 * and `package.json`). A nearer install that would displace it there is not tracked. Documented limitation.
 *
 * @param {string} [parentURL] The importing module's file: URL, or undefined for an entry resolution
 * @param {string} resolvedUrl The resolved file: URL (under a node_modules)
 * @returns {string[]} The nearer `package.json` lookup-position file: URLs, or an empty array
 */
function nearerLookupPackageJsonUrls(parentURL, resolvedUrl) {
	if (typeof parentURL !== "string" || !parentURL.startsWith("file:")) {
		return [];
	}
	const marker = "/node_modules/";
	const markerStart = resolvedUrl.lastIndexOf(marker);
	const packageName = packageNameOf(resolvedUrl);
	if (markerStart === -1 || !packageName) {
		return [];
	}
	// The directory that holds the winning node_modules (the resolved package's base). Nearer positions are
	// the node_modules dirs below this one, between the importer and here.
	const base = resolvedUrl.slice(0, markerStart);
	const positions = [];
	let dir = parentURL.slice(0, Math.max(parentURL.lastIndexOf("/"), 0));
	// Walk up from the importer's directory while still strictly below the base, emitting a position at
	// each level. A node_modules directory itself is never a lookup base, so skip it.
	while (dir.length > base.length && dir.startsWith(`${base}/`)) {
		if (!dir.endsWith("/node_modules")) {
			positions.push(`${dir}/node_modules/${packageName}/package.json`);
		}
		const nextSlash = dir.lastIndexOf("/");
		if (nextSlash <= 0) {
			break;
		}
		dir = dir.slice(0, nextSlash);
	}
	return positions;
}

/**
 * Adds a single observed resolution to a capture set: the resolved file, plus, for a bare specifier, the
 * nearer `node_modules/<pkg>/package.json` lookup positions a closer install could resolve to instead
 * ({@link nearerLookupPackageJsonUrls}).
 *
 * @param {Set<string>} capture The capture set
 * @param {{url: string, parentURL: (string|undefined), specifier: (string|undefined)}} resolution
 *   The observed resolution
 */
function addResolution(capture, {url, parentURL, specifier}) {
	// Boundary guard: a resolution may be reported from another realm (a worker). Ignore a malformed entry
	// without a string url, so a bad report cannot reach endCapture's packageNameOf and throw.
	if (typeof url !== "string") {
		return;
	}
	capture.add(url);
	if (isBareSpecifier(specifier)) {
		for (const position of nearerLookupPackageJsonUrls(parentURL, url)) {
			capture.add(position);
		}
	}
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
