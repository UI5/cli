import {
	createReaderCollection,
	createReaderCollectionPrioritized,
	createResource,
	createFilterReader,
	createLinkReader,
	createFlatReader
} from "@ui5/fs/resourceFactory";
import {quantizeTime} from "./quantizeTime.js";
import {recordExternalToolFiles} from "./ToolDependencyRecorder.js";

/**
 * Convenience functions for UI5 tasks.
 * An instance of this class is passed to every standard UI5 task that requires it.
 *
 * Custom tasks that define a specification version >= 2.2 will receive an interface
 * to an instance of this class when called.
 * The set of available functions on that interface depends on the specification
 * version defined for the extension.
 *
 * @public
 * @class
 * @alias @ui5/project/build/helpers/TaskUtil
 * @hideconstructor
 */
class TaskUtil {
	/**
	 * Standard Build Tags. See UI5 CLI
	 * [RFC 0008]{@link https://github.com/UI5/cli/blob/main/rfcs/0008-resource-tagging-during-build.md}
	 * for details.
	 *
	 * @public
	 * @typedef {object} @ui5/project/build/helpers/TaskUtil~StandardBuildTags
	 * @property {string} OmitFromBuildResult
	 * 		Setting this tag to true will prevent the resource from being written to the build target directory
	 * @property {string} IsBundle
	 * 		This tag identifies resources that contain (i.e. bundle) multiple other resources
	 * @property {string} IsDebugVariant
	 * 		This tag identifies resources that are a debug variant (typically named with a "-dbg" suffix)
	 * 		of another resource. This tag is visible to other projects
	 * @property {string} HasDebugVariant
	 * 		This tag identifies resources for which a debug variant has been created.
	 * 		This tag is visible to other projects
	 */

	/**
	 * Since <code>@ui5/project/build/helpers/ProjectBuildContext</code> is a private class, TaskUtil must not be
	 * instantiated by modules other than @ui5/project itself.
	 *
	 * @param {object} parameters
	 * @param {@ui5/project/build/helpers/ProjectBuildContext} parameters.projectBuildContext ProjectBuildContext
	 * @public
	 */
	constructor({projectBuildContext}) {
		this._projectBuildContext = projectBuildContext;
		/**
		 * @member {@ui5/project/build/helpers/TaskUtil~StandardBuildTags}
		 * @public
		*/
		this.STANDARD_TAGS = Object.freeze({
			// "Project" tags:
			// Will be stored on project instance and are hence part of the build manifest
			IsDebugVariant: "ui5:IsDebugVariant",
			HasDebugVariant: "ui5:HasDebugVariant",

			// "Build" tags:
			// Stored on the executing project's ProjectResources, including tags on dependency resources
			// Available to that project's build tasks and output filtering until the build finishes
			OmitFromBuildResult: "ui5:OmitFromBuildResult",
			IsBundle: "ui5:IsBundle"
		});
	}

	/**
	 * Stores a tag with value for a given resource's path. Note that the tag is independent of the supplied
	 * resource instance. For two resource instances with the same path, the same tag value is returned.
	 * If the path of a resource is changed, any tag information previously stored for that resource is lost.
	 *
	 * </br></br>
	 * This method is only available to custom task extensions defining
	 * <b>Specification Version 2.2 and above</b>.
	 *
	 * @param {@ui5/fs/Resource} resource Resource-instance the tag should be stored for
	 * @param {string} tag Name of the tag. Currently only the
	 * 	[STANDARD_TAGS]{@link @ui5/project/build/helpers/TaskUtil#STANDARD_TAGS} are allowed
	 * @param {string|boolean|integer} [value=true] Tag value. Must be primitive
	 * @public
	 */
	setTag(resource, tag, value) {
		if (typeof resource === "string") {
			throw new Error("Deprecated parameter: " +
				"Since UI5 CLI 3.0, #setTag requires a resource instance. Strings are no longer accepted");
		}

		const collection = this._projectBuildContext.getResourceTagCollection(resource, tag);
		return collection.setTag(resource, tag, value);
	}

	/**
	 * Retrieves the value for a stored tag. If no value is stored, <code>undefined</code> is returned.
	 *
	 * </br></br>
	 * This method is only available to custom task extensions defining
	 * <b>Specification Version 2.2 and above</b>.
	 *
	 * @param {@ui5/fs/Resource} resource Resource-instance the tag should be retrieved for
	 * @param {string} tag Name of the tag
	 * @returns {string|boolean|integer|undefined} Tag value for the given resource.
	 * 										<code>undefined</code> if no value is available
	 * @public
	 */
	getTag(resource, tag) {
		if (typeof resource === "string") {
			throw new Error("Deprecated parameter: " +
				"Since UI5 CLI 3.0, #getTag requires a resource instance. Strings are no longer accepted");
		}
		const collection = this._projectBuildContext.getResourceTagCollection(resource, tag);
		return collection.getTag(resource, tag);
	}

	/**
	 * Clears the value of a tag stored for the given resource's path.
	 * It's like the tag was never set for that resource.
	 *
	 * </br></br>
	 * This method is only available to custom task extensions defining
	 * <b>Specification Version 2.2 and above</b>.
	 *
	 * @param {@ui5/fs/Resource} resource Resource-instance the tag should be cleared for
	 * @param {string} tag Tag
	 * @public
	 */
	clearTag(resource, tag) {
		if (typeof resource === "string") {
			throw new Error("Deprecated parameter: " +
				"Since UI5 CLI 3.0, #clearTag requires a resource instance. Strings are no longer accepted");
		}
		const collection = this._projectBuildContext.getResourceTagCollection(resource, tag);
		return collection.clearTag(resource, tag);
	}

	/**
	 * Reads an environment variable.
	 *
	 * Tasks whose output depends on an environment variable must read it through this method rather
	 * than accessing <code>process.env</code> directly. During a build the task receives a
	 * [MonitoredTaskUtil]{@link @ui5/project/build/helpers/MonitoredTaskUtil} that records the read
	 * and folds it into the task's build-cache signature, so that changing the variable between
	 * builds invalidates the task's cached result (the same way a changed resource does). Reading
	 * <code>process.env</code> directly is not tracked and can lead to a stale cached result being
	 * served.
	 *
	 * </br></br>
	 * This method is only available to custom task extensions defining
	 * <b>Specification Version 5.0 and above</b>.
	 *
	 * @param {string} name Environment variable name
	 * @returns {string|undefined} The environment variable value, or <code>undefined</code> if unset
	 * @public
	 */
	getEnv(name) {
		return process.env[name];
	}

	/**
	 * Reads the build's time quantized to a fixed granularity.
	 *
	 * The returned value comes from a single timestamp fixed once per build run (shared by every
	 * project and task in the run), not a fresh <code>Date</code> per call, so all time reads within
	 * a run agree.
	 *
	 * Tasks whose output depends on the current time (for example
	 * [replaceCopyright]{@link @ui5/builder/tasks/replaceCopyright}, which expands
	 * <code>${currentYear}</code>) must read it through this method rather than calling
	 * <code>new Date()</code> directly. During a build the task receives a
	 * [MonitoredTaskUtil]{@link @ui5/project/build/helpers/MonitoredTaskUtil} that records the read
	 * and folds it into the task's build-cache signature, so a cached result re-runs once the time
	 * bucket rolls over (a <code>"year"</code>-granularity result is re-run at the next calendar year).
	 * A direct <code>Date</code> read is not tracked and can serve a stale result.
	 *
	 * The granularity is the contract: it names the bucket at which the output is stable. A
	 * millisecond-precision read would change on every build and miss the cache every time, so this
	 * method never returns a raw timestamp. Reading at <code>"year"</code> means "re-run only when the
	 * year changes".
	 *
	 * </br></br>
	 * This method is only available to custom task extensions defining
	 * <b>Specification Version 5.0 and above</b>.
	 *
	 * @param {string} granularity Time bucket, one of <code>"year"</code>, <code>"month"</code>,
	 *   <code>"day"</code>, <code>"hour"</code>
	 * @returns {string} Current time quantized to the granularity, e.g. <code>"2026"</code> for
	 *   <code>"year"</code> or <code>"2026-09-25T14"</code> for <code>"hour"</code>
	 * @throws {Error} If the granularity is not one of the supported buckets
	 * @public
	 */
	getTime(granularity) {
		return quantizeTime(granularity, this._projectBuildContext.getBuildTime());
	}

	/**
	 * Returns the build run's shared timestamp as a raw <code>Date</code>.
	 *
	 * The value is the single timestamp fixed once per build run (shared by every project and task in
	 * the run), the same source [getTime]{@link @ui5/project/build/helpers/TaskUtil#getTime} quantizes.
	 *
	 * Unlike <code>getTime</code>, this read is deliberately <b>not</b> tracked as a build-cache input:
	 * the [MonitoredTaskUtil]{@link @ui5/project/build/helpers/MonitoredTaskUtil} passes it through
	 * untracked, so its value never folds into the task's cache signature. A cached result therefore
	 * keeps the timestamp it embedded on the build that produced it, rather than re-running because the
	 * timestamp advanced. That staleness is intended: a build timestamp changes on every build, so
	 * tracking it would force a cache miss every time and defeat caching for any task that reads it.
	 * Read through <code>getTime</code> instead when the output should re-run once a time bucket rolls
	 * over (for example a copyright year).
	 *
	 * </br></br>
	 * This method is only available to custom task extensions defining
	 * <b>Specification Version 5.0 and above</b>.
	 *
	 * @returns {Date} The current build run's timestamp
	 * @public
	 */
	getBuildTime() {
		return this._projectBuildContext.getBuildTime();
	}

	/**
	 * Returns the effective framework identity and version for the build graph, including workspace
	 * resolution and full-graph fallback detection. Reads are tracked together as a build-cache input.
	 * Unknown fields are empty strings. The returned object is detached from the graph's state.
	 *
	 * </br></br>
	 * This method is only available to custom task extensions defining
	 * <b>Specification Version 5.0 and above</b>.
	 *
	 * @public
	 * @returns {{name: string, version: string}} Effective framework metadata
	 */
	getResolvedFrameworkInfo() {
		return this._projectBuildContext.getResolvedFrameworkInfo();
	}

	/**
	 * Check whether the project currently being built is the root project.
	 *
	 * </br></br>
	 * This method is only available to custom task extensions defining
	 * <b>Specification Version 2.2 and above</b>.
	 *
	 * @returns {boolean} <code>true</code> if the currently built project is the root project
	 * @public
	 */
	isRootProject() {
		return this._projectBuildContext.isRootProject();
	}

	/**
	 * Retrieves a build option defined by its <code>key</code.
	 * If no option with the given <code>key</code> is stored, <code>undefined</code> is returned.
	 *
	 * @param {string} key The option key
	 * @returns {any|undefined} The build option (or undefined)
	 * @private
	 */
	getBuildOption(key) {
		return this._projectBuildContext.getOption(key);
	}

	/**
	 * Callback that is executed once the build has finished
	 *
	 * @public
	 * @callback @ui5/project/build/helpers/TaskUtil~cleanupTaskCallback
	 * @param {boolean} force Whether the cleanup callback should
	 * 							gracefully wait for certain jobs to be completed (<code>false</code>)
	 * 							or enforce immediate termination (<code>true</code>)
	 */

	/**
	 * Register a function that must be executed once the build is finished. This can be used to, for example,
	 * clean up files temporarily created on the file system. If the callback returns a Promise, it will be waited for.
	 * It will also be executed in cases where the build has failed or has been aborted.
	 *
	 * </br></br>
	 * This method is only available to custom task extensions defining
	 * <b>Specification Version 2.2 and above</b>.
	 *
	 * @param {@ui5/project/build/helpers/TaskUtil~cleanupTaskCallback} callback Callback to
	 * 									register; it will be waited for if it returns a Promise
	 * @public
	 */
	registerCleanupTask(callback) {
		return this._projectBuildContext.registerCleanupTask(callback);
	}

	/**
	 * Report external tool resolutions a task made in a realm the main-thread build-cache recorder cannot
	 * observe, so their content is folded into the stage's tool-content signature. A task that offloads a
	 * tool to a worker thread (the realm's module resolutions are invisible here) captures the tool's
	 * resolutions in that realm and passes them here, so a change to the tool or any of its transitive
	 * dependencies invalidates the stage instead of serving a stale cache hit.
	 *
	 * Each resolution carries the resolved <code>file:</code> URL plus the <code>specifier</code> and
	 * importer <code>parentURL</code>, so a bare specifier also gets its nearer lookup positions
	 * tracked (a closer install that would displace it moves the digest).
	 *
	 * Only effective while the task's build-cache capture window is open (during task execution); a call
	 * outside it is a no-op. The reported resolutions are unioned into the stage's recorded tool set and
	 * never shrink it, matching how the main-thread hook records in-process tool loads.
	 *
	 * This method is internal to the standard tasks. It is intentionally absent from the custom task
	 * interface; tracking a custom task's own worker tool is a separate follow-up (CPOUI5FOUNDATION-1396).
	 *
	 * @param {Array<{url: string, parentURL: (string|undefined), specifier: (string|undefined)}>} resolutions
	 *   Tool resolutions observed in the other realm
	 * @private
	 */
	recordToolDependencies(resolutions) {
		recordExternalToolFiles(resolutions);
	}

	/**
	 * Specification Version-dependent [Project]{@link @ui5/project/specifications/Project} interface.
	 * For details on individual functions, see [Project]{@link @ui5/project/specifications/Project}
	 *
	 * @public
	 * @typedef {object} @ui5/project/build/helpers/TaskUtil~ProjectInterface
	 * @property {Function} getType Get the project type
	 * @property {Function} getName Get the project name
	 * @property {Function} getVersion Get the project version
	 * @property {Function} getNamespace Get the project namespace
	 * @property {Function} getRootReader Get the project rootReader
	 * @property {Function} getReader Get the project reader
	 * @property {Function} getRootPath Get the local File System path of the project's root directory
	 * @property {Function} getSourcePath Get the local File System path of the project's source directory
	 * @property {Function} getCustomConfiguration Get the project Custom Configuration
	 * @property {Function} isFrameworkProject Check whether the project is a UI5-Framework project
	 * @property {Function} getFrameworkName Get the project's framework name configuration
	 * @property {Function} getFrameworkVersion Get the project's framework version configuration
	 * @property {Function} getFrameworkDependencies Get the project's framework dependencies configuration
	 */

	/**
	 * Retrieve a single project from the dependency graph
	 *
	 * </br></br>
	 * This method is only available to custom task extensions defining
	 * <b>Specification Version 3.0 and above</b>.
	 *
	 * @param {string|@ui5/fs/Resource} [projectNameOrResource]
	 * Name of the project to retrieve or a Resource instance to retrieve the associated project for.
	 * Defaults to the name of the project currently being built
	 * @returns {@ui5/project/build/helpers/TaskUtil~ProjectInterface|undefined}
	 * Specification Version-dependent interface to the Project instance or <code>undefined</code>
	 * if the project name is unknown or the provided resource is not associated with any project.
	 * @public
	 */
	getProject(projectNameOrResource) {
		if (projectNameOrResource) {
			if (typeof projectNameOrResource === "string" || projectNameOrResource instanceof String) {
				// A project name has been provided
				return this._projectBuildContext.getProject(projectNameOrResource);
			} else {
				// A Resource instance has been provided
				return projectNameOrResource.getProject();
			}
		}
		// No parameter has been provided, default to the project currently being built.
		return this._projectBuildContext.getProject();
	}

	/**
	 * Retrieve a list of direct dependencies of a given project from the dependency graph.
	 * Note that this list does not include transitive dependencies.
	 *
	 * </br></br>
	 * This method is only available to custom task extensions defining
	 * <b>Specification Version 3.0 and above</b>.
	 *
	 * @param {string} [projectName] Name of the project to retrieve. Defaults to the project currently being built
	 * @returns {string[]} Names of all direct dependencies
	 * @throws {Error} If the requested project is unknown to the graph
	 * @public
	 */
	getDependencies(projectName) {
		return this._projectBuildContext.getDependencies(projectName);
	}

	/**
	 * Specification Version-dependent set of [@ui5/fs/resourceFactory]{@link @ui5/fs/resourceFactory}
	 * functions provided to tasks.
	 * For details on individual functions, see [@ui5/fs/resourceFactory]{@link @ui5/fs/resourceFactory}
	 *
	 * @public
	 * @typedef {object} @ui5/project/build/helpers/TaskUtil~resourceFactory
	 * @property {Function} createResource Creates a [Resource]{@link @ui5/fs/Resource}.
	 * 	Accepts the same parameters as the [Resource]{@link @ui5/fs/Resource} constructor.
	 * @property {Function} createReaderCollection Creates a reader collection:
	 *	[ReaderCollection]{@link @ui5/fs/ReaderCollection}
	 * @property {Function} createReaderCollectionPrioritized Creates a prioritized reader collection:
	 *	[ReaderCollectionPrioritized]{@link @ui5/fs/ReaderCollectionPrioritized}
	 * @property {Function} createFilterReader
	 * 	Create a [Filter-Reader]{@link @ui5/fs/readers/Filter} with the given reader.
	 * @property {Function} createLinkReader
	 * 	Create a [Link-Reader]{@link @ui5/fs/readers/Filter} with the given reader.
	 * @property {Function} createFlatReader Create a [Link-Reader]{@link @ui5/fs/readers/Link}
	 * where all requests are prefixed with <code>/resources/&lt;namespace&gt;</code>.
	 */

	/**
	 * Provides limited access to [@ui5/fs/resourceFactory]{@link @ui5/fs/resourceFactory} functions
	 *
	 * </br></br>
	 * This attribute is only available to custom task extensions defining
	 * <b>Specification Version 3.0 and above</b>.
	 *
	 * @type {@ui5/project/build/helpers/TaskUtil~resourceFactory}
	 * @public
	 */
	resourceFactory = {
		createResource,
		createReaderCollection,
		createReaderCollectionPrioritized,
		createFilterReader,
		createLinkReader,
		createFlatReader,
	};

	/**
	 * Get an interface to an instance of this class that only provides those functions
	 * that are supported by the given custom task extension specification version.
	 *
	 * @param {@ui5/project/specifications/SpecificationVersion} specVersion
	 * SpecVersionComparator instance of the custom task
	 * @returns {object} An object with bound instance methods supported by the given specification version
	 */
	getInterface(specVersion) {
		if (specVersion.lte("2.1")) {
			// Tasks defining specVersion <= 2.1 do not have access to any TaskUtil APIs
			return undefined;
		}

		const baseInterface = {
			STANDARD_TAGS: this.STANDARD_TAGS,
		};
		bindFunctions(this, baseInterface, [
			"setTag", "clearTag", "getTag", "isRootProject", "registerCleanupTask"
		]);

		if (specVersion.gte("3.0")) {
			// getProject function, returning an interfaced project instance
			baseInterface.getProject = (projectName) => {
				const project = this.getProject(projectName);
				const baseProjectInterface = {};
				bindFunctions(project, baseProjectInterface, [
					"getType", "getName", "getVersion", "getNamespace",
					"getRootReader", "getReader", "getRootPath", "getSourcePath",
					"getCustomConfiguration", "isFrameworkProject", "getFrameworkName",
					"getFrameworkVersion", "getFrameworkDependencies"
				]);
				return baseProjectInterface;
			};
			// getDependencies function, returning an array of project names
			baseInterface.getDependencies = (projectName) => {
				return this.getDependencies(projectName);
			};

			baseInterface.resourceFactory = Object.create(null);
			[
				// Once new functions get added, extract this array into a variable
				// and enhance based on spec version once new functions get added
				"createResource", "createReaderCollection", "createReaderCollectionPrioritized",
				"createFilterReader", "createLinkReader", "createFlatReader",
			].forEach((factoryFunction) => {
				baseInterface.resourceFactory[factoryFunction] = this.resourceFactory[factoryFunction];
			});
		}

		if (specVersion.gte("5.0")) {
			bindFunctions(this, baseInterface, [
				"getEnv", "getTime", "getBuildTime", "getResolvedFrameworkInfo"
			]);
		}
		return baseInterface;
	}

	getReadOnlyInterface(specVersion) {
		if (specVersion.lte("2.1")) {
			// Tasks defining specVersion <= 2.1 do not have access to any TaskUtil APIs
			return undefined;
		}

		const baseInterface = {
			STANDARD_TAGS: this.STANDARD_TAGS,
		};
		bindFunctions(this, baseInterface, [
			"getTag", "isRootProject"
		]);

		if (specVersion.gte("3.0")) {
			// getProject function, returning an interfaced project instance
			baseInterface.getProject = (projectName) => {
				const project = this.getProject(projectName);
				const baseProjectInterface = {};
				bindFunctions(project, baseProjectInterface, [
					"getType", "getName", "getVersion", "getNamespace",
					"getRootReader", "getReader", "getRootPath", "getSourcePath",
					"getCustomConfiguration", "isFrameworkProject", "getFrameworkName",
					"getFrameworkVersion", "getFrameworkDependencies"
				]);
				return baseProjectInterface;
			};
			// getDependencies function, returning an array of project names
			baseInterface.getDependencies = (projectName) => {
				return this.getDependencies(projectName);
			};

			baseInterface.resourceFactory = Object.create(null);
			[
				// Once new functions get added, extract this array into a variable
				// and enhance based on spec version once new functions get added
				"createResource", "createReaderCollection", "createReaderCollectionPrioritized",
				"createFilterReader", "createLinkReader", "createFlatReader",
			].forEach((factoryFunction) => {
				baseInterface.resourceFactory[factoryFunction] = this.resourceFactory[factoryFunction];
			});
		}

		if (specVersion.gte("5.0")) {
			bindFunctions(this, baseInterface, [
				"getEnv", "getTime", "getBuildTime", "getResolvedFrameworkInfo"
			]);
		}
		return baseInterface;
	}
}

function bindFunctions(sourceObject, targetObject, funcNames) {
	funcNames.forEach((funcName) => {
		targetObject[funcName] = sourceObject[funcName].bind(sourceObject);
	});
}

export default TaskUtil;
