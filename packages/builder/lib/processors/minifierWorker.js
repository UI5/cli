import workerpool from "workerpool";
import {installToolCaptureHook, getCapturedToolFiles} from "./workerToolCapture.js";

// Install the tool-capture hook before terser loads. terser is imported dynamically (not statically) inside
// execMinification so its module graph resolves after the hook is in place and the worker can report the
// subtree back to the main thread for build-cache tracking.
installToolCaptureHook();

// Memoized terser minify function, loaded on the first execution in this worker realm.
let minifyPromise;
function loadMinify() {
	if (!minifyPromise) {
		minifyPromise = import("terser").then((terser) => terser.minify);
	}
	return minifyPromise;
}

/**
 * @private
 * @module @ui5/builder/processors/minifierWorker
 */

/**
 * Preserve comments which contain:
 * <ul>
 *  <li>copyright notice</li>
 *  <li>license terms</li>
 *  <li>"@ui5-bundle"</li>
 *  <li>"@ui5-bundle-raw-include"</li>
 * </ul>
 *
 * @type {RegExp}
 */
const copyrightCommentsAndBundleCommentPattern = /copyright|\(c\)(?:[0-9]+|\s+[0-9A-Za-z])|released under|license|\u00a9|^@ui5-bundle-raw-include |^@ui5-bundle /i;

/**
 * Task to minify resources.
 *
 * @private
 * @function default
 * @static
 *
 * @param {object} parameters Parameters
 * @param {string} parameters.filename
 * @param {string} parameters.dbgFilename
 * @param {string} parameters.code
 * @param {string} parameters.resourcePath
 * @param {object} parameters.sourceMapOptions
 * @returns {Promise<object>} Resolves with <code>{result, toolFiles}</code>: the terser minify result and
 * 	the tool files captured in this worker realm (the full subtree once terser has loaded, see
 * 	{@link module:@ui5/builder/processors/workerToolCapture.getCapturedToolFiles})
 */
export default async function execMinification({
	filename,
	dbgFilename,
	code,
	resourcePath,
	sourceMapOptions
}) {
	const minify = await loadMinify();
	try {
		const result = await minify({
			// Use debug-name since this will be referenced in the source map "sources"
			[dbgFilename]: code
		}, {
			output: {
				comments: copyrightCommentsAndBundleCommentPattern,
				wrap_func_args: false
			},
			compress: false,
			mangle: {
				reserved: [
					"jQuery",
					"jquery",
					"sap",
				]
			},
			sourceMap: sourceMapOptions
		});
		return {result, toolFiles: getCapturedToolFiles()};
	} catch (err) {
		// Note: err.filename contains the debug-name
		throw new Error(
			`Minification failed with error: ${err.message} in file ${resourcePath} ` +
			`(line ${err.line}, col ${err.col}, pos ${err.pos})`, {
				cause: err
			});
	}
}

// Test execution via ava is never done on the main thread
/* istanbul ignore else */
if (!workerpool.isMainThread) {
	// Script got loaded through workerpool
	workerpool.worker({
		execMinification
	});
}
