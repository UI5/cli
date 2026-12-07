import crypto from "node:crypto";
import AbstractReader from "@ui5/fs/AbstractReader";
import AbstractReaderWriter from "@ui5/fs/AbstractReaderWriter";
import {assertDistinctWrite, flushWriteBuffer, getInputName} from "@ui5/fs/internal/stepWriteBuffer";
import {getLogger} from "@ui5/logger";
import MonitoredTaskUtil from "./MonitoredTaskUtil.js";
import * as toolDependencyRecorder from "./ToolDependencyRecorder.js";

const log = getLogger("build:helpers:StepRunner");

// Key identity of a scalar step's single implicit invocation. A scalar step is a one-key group, so its
// invocation data has exactly one entry under this fixed id.
const SCALAR_KEY_ID = "scalar:0";

/**
 * A step may return a resource or an array of resources. A resource is anything carrying the two
 * identity accessors the key logic already relies on, so the check stays consistent with {@link #keyId}.
 *
 * @param {*} value Candidate return value
 * @returns {boolean} <code>true</code> if the value is a resource
 */
function isResource(value) {
	return !!value && typeof value.getPath === "function" && typeof value.getIntegrity === "function";
}

/**
 * Names a rejected return value in an error message without assuming it is serializable.
 *
 * @param {*} value Rejected value
 * @returns {string} A short human-readable type description
 */
export function describeValue(value) {
	if (value === null) {
		return "null";
	}
	if (value === undefined) {
		return "undefined";
	}
	if (typeof value === "object") {
		const name = value.constructor?.name;
		return name && name !== "Object" ? `a ${name}` : "a plain object";
	}
	return `a ${typeof value}`;
}

/**
 * Validates a step-based task's complete step list in one pass, before any step runs. The
 * [TaskRunner]{@link @ui5/project/build/TaskRunner} calls this at discovery, before it derives the step
 * names and creates one pipeline stage per step: a malformed declaration (a bad shape, a duplicate name, an
 * invalid <code>needs</code>) must be rejected before it can create a corrupt stage (two steps sharing a
 * name would create two stages with the same stage id). {@link StepRunner#runSteps} calls it again at its
 * entry, so a directly or standalone instantiated runner validates the same way.
 *
 * Every rule is static over the step descriptors (no reader, taskUtil, options or cache state is consulted),
 * so one upfront pass can replace the former per-step check that ran interleaved with execution. The
 * "earlier steps" set a step's <code>needs</code> may reference is reconstructed by iterating in declaration
 * order; because a step may reference only an earlier step, a forward or self reference throws, which is also
 * what makes a <code>needs</code> cycle impossible.
 *
 * @param {*} steps The value the task factory returned
 * @param {object} [parameters]
 * @param {string} [parameters.taskName] The task name, named in the array- and element-shape messages when
 *   the caller is the TaskRunner (absent for a standalone runner)
 * @throws {Error} If the step list or any step declaration is invalid
 */
export function validateSteps(steps, {taskName} = {}) {
	const where = taskName ? ` for task '${taskName}'` : "";
	if (!Array.isArray(steps)) {
		throw new Error(
			`Step factory${where} must return an array of step objects, got ${describeValue(steps)}`);
	}
	const seen = new Set();
	for (let i = 0; i < steps.length; i++) {
		const step = steps[i];
		if (!step || typeof step !== "object") {
			throw new Error(`Step at index ${i}${where} must be an object, got ${describeValue(step)}`);
		}
		if (typeof step.name !== "string" || !step.name) {
			throw new Error(`Step at index ${i}${where} must have a non-empty string 'name'`);
		}
		if (seen.has(step.name)) {
			throw new Error(`Duplicate step name '${step.name}'${where}`);
		}
		const isScalar = typeof step.run === "function";
		const hasKeys = typeof step.keys === "function";
		const hasEach = typeof step.each === "function";
		const isMap = hasKeys && hasEach;
		if (isScalar && (hasKeys || hasEach)) {
			// A scalar step with stray map fields would otherwise pass as scalar with its keys/each silently
			// ignored (no fan-out), the mirror of the half-defined map step rejected below.
			throw new Error(
				`Step '${step.name}' is a scalar step ({name, run}) and must not also define ` +
				`'keys' or 'each'`);
		}
		if (!isScalar && (hasKeys !== hasEach)) {
			// A half-defined map step is the common authoring typo; name the missing half rather than the
			// generic scalar-or-map message.
			throw new Error(
				`Map step '${step.name}' must define both 'keys' and 'each' functions`);
		}
		if (!isScalar && !isMap) {
			// The only invalid shape left: neither a scalar ({name, run}) nor a complete map
			// ({name, keys, each}) step. The scalar-with-stray-fields and half-defined-map cases are
			// already rejected above.
			throw new Error(
				`Step '${step.name}' must be either a scalar step ({name, run}) or a ` +
				`map step ({name, keys, each})`);
		}
		if (step.needs !== undefined) {
			if (!Array.isArray(step.needs)) {
				throw new Error(
					`Step '${step.name}' 'needs' must be an array of earlier step names, ` +
					`got ${describeValue(step.needs)}`);
			}
			for (let j = 0; j < step.needs.length; j++) {
				const needed = step.needs[j];
				if (typeof needed !== "string") {
					throw new Error(
						`Step '${step.name}' 'needs' entries must be strings; ` +
						`entry ${j} is ${describeValue(needed)}`);
				}
				if (!seen.has(needed)) {
					throw new Error(
						`Step '${step.name}' needs '${needed}', which is not an earlier step`);
				}
			}
		}
		seen.add(step.name);
	}
}

/**
 * Validates a task descriptor: the object a task factory returns from its default export, from
 * Specification Version 5.0 (and for every built-in task). A descriptor carries the whole task
 * contract in one object instead of the former scattered exports and flags: exactly one of
 * <code>steps</code> (the step-based path) or <code>task</code> (a legacy single-stage body), plus the
 * optional <code>determineRequiredDependencies</code> / <code>determineBuildSignature</code> callbacks
 * and an optional declared <code>specVersion</code>.
 *
 * The rules are static over the descriptor; the factory that produced it must stay pure and cheap (it is
 * called once per build, including early for the build signature), so it must not read or write resources
 * or import heavy processors. The step-equality check against the task extension's configured
 * Specification Version is NOT done here (it needs a
 * [SpecificationVersion]{@link @ui5/project/specifications/SpecificationVersion} instance only the caller
 * holds); this helper only validates that a declared <code>specVersion</code> is a string.
 *
 * @param {*} descriptor The value the task factory returned
 * @param {object} [parameters]
 * @param {string} [parameters.taskName] The task name, named in the error messages
 * @throws {Error} If the descriptor is invalid
 */
export function validateDescriptor(descriptor, {taskName} = {}) {
	const where = taskName ? ` for task '${taskName}'` : "";
	if (!descriptor || typeof descriptor !== "object") {
		throw new Error(
			`Task factory${where} must return a descriptor object, got ${describeValue(descriptor)}`);
	}
	const hasSteps = descriptor.steps !== undefined;
	const hasTask = descriptor.task !== undefined;
	if (hasSteps === hasTask) {
		throw new Error(
			`Task descriptor${where} must define exactly one of 'steps' or 'task'`);
	}
	if (hasSteps) {
		validateSteps(descriptor.steps, {taskName});
	}
	if (hasTask && typeof descriptor.task !== "function") {
		throw new Error(
			`Task descriptor${where} 'task' must be a function, got ${describeValue(descriptor.task)}`);
	}
	for (const cb of ["determineRequiredDependencies", "determineBuildSignature", "determineExpectedOutput"]) {
		if (descriptor[cb] !== undefined && typeof descriptor[cb] !== "function") {
			throw new Error(
				`Task descriptor${where} '${cb}' must be a function, got ${describeValue(descriptor[cb])}`);
		}
	}
	if (descriptor.specVersion !== undefined && typeof descriptor.specVersion !== "string") {
		throw new Error(
			`Task descriptor${where} 'specVersion' must be a string, ` +
			`got ${describeValue(descriptor.specVersion)}`);
	}
}

/**
 * Collects the reads and writes of a single invocation (a scalar step's one invocation, or one key of a map
 * step). Project reads (workspace) and dependency reads are kept apart so they can be folded back into
 * the task's project vs. dependency request graph independently: a dependency path folded into the
 * project graph would resolve against the wrong reader and corrupt the signature.
 */
class InvocationRecorder {
	projectReads = new Set();
	dependencyReads = new Set();
	// Glob patterns an invocation issued, kept so a cached key's glob stays in the stage request set: a stored
	// pattern is re-executed against the current reader on lookup, which is how a newly matching file moves
	// the stage signature. Without it, a map-step key served from cache would drop its globs (its each body
	// does not re-run), so an added match would not re-run the stage. Project and dependency patterns are
	// kept apart like the paths, so each is re-executed against its own reader.
	projectPatterns = new Set();
	dependencyPatterns = new Set();
	writes = new Set();
}

/**
 * Records the reads a step makes against the dependencies reader. Every read is delegated to the
 * task-level (already monitored) reader, so the task's overall requests are still captured once via
 * that monitor; this wrapper additionally attributes the read to the current step.
 */
class RecordingReader extends AbstractReader {
	#reader;
	#recorder;

	constructor(reader, recorder) {
		super(reader.getName());
		this.#reader = reader;
		this.#recorder = recorder;
	}

	async _byGlob(virPattern, options) {
		const resources = await this.#reader.byGlob(virPattern, options);
		this.#recorder.dependencyPatterns.add(virPattern);
		for (const resource of resources) {
			this.#recorder.dependencyReads.add(resource.getPath());
		}
		return resources;
	}

	async _byPath(virPath, options) {
		// Record the probed path verbatim, even when it resolves to nothing: probing an absent path
		// (e.g. a theme's not-yet-existing library marker) is an input, so a later creation of that
		// path must re-run this step on a delta build.
		this.#recorder.dependencyReads.add(virPath);
		return this.#reader.byPath(virPath, options);
	}
}

/**
 * Records the reads and writes a step makes against the workspace. Reads are attributed like
 * {@link RecordingReader}. Writes are attributed so a delta re-run can drop outputs a step no longer
 * produces, and are either persisted immediately (sequential mode) or buffered for an ordered flush
 * (concurrent mode).
 */
class RecordingReaderWriter extends AbstractReaderWriter {
	#workspace;
	#recorder;
	#writeBuffer;
	#invocationIndex;
	#inputName;
	#stepName;
	#taskName;

	/**
	 * @param {@ui5/fs/AbstractReaderWriter} workspace Task-level monitored workspace
	 * @param {InvocationRecorder} recorder Recorder for this invocation
	 * @param {Map<string, object>|null} writeBuffer Shared buffer for concurrent writes, or
	 *   <code>null</code> to write through immediately (sequential mode)
	 * @param {number} invocationIndex Position of this invocation in the key order, used to flush buffered writes
	 *   deterministically and to detect two invocations writing the same path
	 * @param {string|undefined} inputName String map key or resource path, if available
	 * @param {string} stepName Name of the map step
	 * @param {string|undefined} taskName Name of the task, if available
	 */
	constructor(workspace, recorder, writeBuffer, invocationIndex, inputName, stepName, taskName) {
		super(workspace.getName());
		this.#workspace = workspace;
		this.#recorder = recorder;
		this.#writeBuffer = writeBuffer;
		this.#invocationIndex = invocationIndex;
		this.#inputName = inputName;
		this.#stepName = stepName;
		this.#taskName = taskName;
	}

	async _byGlob(virPattern, options) {
		const resources = await this.#workspace.byGlob(virPattern, options);
		this.#recorder.projectPatterns.add(virPattern);
		for (const resource of resources) {
			this.#recorder.projectReads.add(resource.getPath());
		}
		return resources;
	}

	async _byPath(virPath, options) {
		this.#recorder.projectReads.add(virPath);
		return this.#workspace.byPath(virPath, options);
	}

	// Overrides _write rather than the public write (unlike @ui5/builder's runTask BufferedWriter) because
	// this writer also records every write for the build cache, and AbstractReaderWriter.write has already
	// defaulted options by the time it delegates here. The buffered entry therefore stores the defaulted
	// options as the single replay argument, which flushWriteBuffer replays via write(resource, ...args).
	// The same-path guard, its error message and the key-order flush are shared with runTask through
	// @ui5/fs/internal/stepWriteBuffer so the two runners cannot drift.
	async _write(resource, options) {
		const resourcePath = resource.getPath();
		this.#recorder.writes.add(resourcePath);
		if (this.#writeBuffer) {
			// Concurrent mode: buffer and flush in key order once all keys finish. Concurrent keys are
			// required to be independent, so two keys writing the same path is a contract violation
			// rather than a last-wins race.
			assertDistinctWrite(this.#writeBuffer, resourcePath, this.#invocationIndex, this.#inputName,
				this.#stepName, this.#taskName);
			this.#writeBuffer.set(resourcePath, {
				resource,
				args: [options],
				index: this.#invocationIndex,
				inputName: this.#inputName,
			});
			return;
		}
		// Sequential mode: persist immediately so a later key reads what this key wrote.
		return this.#workspace.write(resource, options);
	}
}

/**
 * Per-task driver behind the step-factory build API. A step-based task default-exports a factory
 * <code>build(options) => Step[]</code>; the [TaskRunner]{@link @ui5/project/build/TaskRunner} calls the
 * factory, hands the resulting ordered step list to this driver, and folds the driver's outcome into the
 * task's build-cache entry.
 *
 * Two step shapes are supported:
 * <ul>
 *   <li>scalar: <code>{name, needs?, run}</code> where
 *     <code>run: async ({needs, workspace, dependencies, taskUtil, options}) => value?</code> runs once</li>
 *   <li>map: <code>{name, needs?, sequential?, keys, each}</code> where <code>keys</code> enumerates the
 *     key set and <code>each</code> runs once per key</li>
 * </ul>
 *
 * Write contract: every write an invocation makes must go through its own <code>workspace</code> (the recording
 * reader/writer passed in the invocation's context). A write through any other handle (a stage workspace captured
 * in a closure, a writer reached some other way) is not attributed to the invocation, so a delta build cannot drop
 * that output when the invocation stops producing it: {@link #computeStaleOutputs} derives stale outputs from the
 * invocation's recorded <code>writes</code>, so an unrecorded write leaves a stale file behind. The step API hands
 * an invocation no writable handle other than its <code>workspace</code> (the factory receives <code>options</code>
 * only, and <code>taskUtil.getProject().getReader()</code> is read-only), so honoring this is the default; a
 * custom step that reaches a writer another way breaks the stale-output guarantee.
 *
 * Steps run in array order via {@link #runSteps}. A scalar step is a one-key group; a map step is a
 * multi-key group. Each invocation runs against per-step recording readers and a per-step
 * [MonitoredTaskUtil]{@link @ui5/project/build/helpers/MonitoredTaskUtil} that record what it reads,
 * writes, returns, reads as a non-resource input, and tags. The recording lets a delta build re-run only
 * the invocations whose observed inputs changed and drop the outputs of invocations that no longer produce them,
 * without any delta bookkeeping in the task itself. An invocation whose recorded non-resource input (an env var,
 * a dependency version) no longer resolves to its stored value re-runs; an invocation whose consumed
 * <code>needs</code> return changed re-runs; an invocation served from cache replays its recorded tag operations
 * so its tags reappear this build.
 *
 * A step lists earlier step names in <code>needs</code>, and those steps' returns arrive as
 * <code>needs.&lt;name&gt;</code>. A step may return resources (stored in the CAS by integrity, rebuilt on a
 * cache hit) or a JSON-serializable value (persisted inline with the invocation's invocation data). Either is
 * injected into a consumer via <code>needs</code>, and the return's signature folds into the consumer's
 * per-invocation selection so a changed producer return re-runs the consumer.
 *
 * A key is identified by content and identity: a resource key by its path and a content discriminator (the
 * path distinguishes resources that share content but produce different output, the discriminator makes a
 * content change a new key that cannot yield a stale hit), a string key by its value. The discriminator is
 * tiered like <code>isResourceUnchanged</code> (<code>lastModified</code> + <code>size</code> when
 * statically available, SSRI integrity otherwise); see {@link #keyId}. A compound key is the caller's
 * responsibility to express as a stable string.
 *
 * @private
 */
export default class StepRunner {
	#steps;
	#taskName;
	#options;
	#prepareStage;
	#reopenStage;
	#recordStage;
	#createStageContext;
	#getPreviousInvocationData;
	#returnValueStore;
	#resolveInputValue;
	#applyTagOperations;
	#notifyStepExecution;
	#signal;
	#loadTimeToolFiles;

	// Each step's return value and return signature, filled as steps run so a later step's needs can pull
	// them. Only populated on the factory (runSteps) path.
	#returns = new Map();
	#returnSignatures = new Map();

	/**
	 * The StepRunner drives one pipeline stage per step: before a step it calls
	 * <code>prepareStage(step)</code> (which switches the project to the step's own stage and returns the
	 * stage's cache verdict), runs or restores the step against a fresh per-stage context, then calls
	 * <code>recordStage(step, ...)</code> to record that stage. A map step's single stage still carries an
	 * internal per-key delta; a scalar step is a one-key stage. There is no cross-step fold: each step's
	 * stage records only its own reads, inputs, and stale outputs.
	 *
	 * @param {object} parameters
	 * @param {object[]} [parameters.steps] Ordered step list from the task factory (factory path)
	 * @param {string} [parameters.taskName] Name of the task that owns the steps
	 * @param {object} [parameters.options] Task options, passed through to each step's context
	 * @param {function(string): Promise<(object|boolean)>} [parameters.prepareStage] Switches the project to
	 *   the named step's stage and returns its cache verdict: <code>true</code> (fully cached, do not run),
	 *   an object (delta cacheInfo for the map step's internal key-delta), or a falsy value (run every invocation).
	 *   Absent for standalone use (no cache): every invocation runs. This verdict is read three ways in
	 *   {@link #runSteps}: compared against <code>true</code> for the full-hit short-circuit, passed to
	 *   <code>markStageExecuting</code> as a "was this a delta" flag, and treated as "run everything if
	 *   falsy" by {@link #selectInvocationsToRun}. An explicit verdict shape would read more clearly, but it is
	 *   deferred: the shape is shared with the stage-signature code and reshaping it belongs with that work.
	 * @param {function(string): Promise<(object|boolean)>} [parameters.reopenStage] Reopens the named step's
	 *   stage with a fresh live writer after a full cache hit that must be re-run (a consumed
	 *   <code>needs</code> return changed), and returns the cache verdict to run it under (deliberately a
	 *   falsy value for a full re-run, not a delta; see {@link #runSteps} for why pruning is not attempted
	 *   here). The full-hit restore had installed a read-only cached stage; re-running needs a writable one.
	 *   Absent for standalone use, where a full hit never occurs.
	 * @param {function(string, object): Promise<void>} [parameters.recordStage] Records the named step's
	 *   stage from the run outcome <code>{projectRequests, dependencyRequests, inputRecording,
	 *   rootRequests, cacheInfo, invocationData, staleOutputs}</code>. Absent for standalone use.
	 * @param {function(): {workspace, dependencies, taskUtil, monitoredTaskUtil, getResourceRequests,
	 *   getInputRecording}} parameters.createStageContext Returns a fresh per-stage context bound to the
	 *   stage the last <code>prepareStage</code> switched to: the monitored workspace/dependencies readers,
	 *   the pass-through <code>taskUtil</code> the step invocations wrap per key, and drains for the monitored
	 *   task-level requests and inputs. Called once per step that runs.
	 * @param {function(string): (Map<string, object>|undefined)} [parameters.getPreviousInvocationData]
	 *   Returns the named step's stage's previous per-key invocation data, or undefined on a first build.
	 * @param {object} [parameters.returnValueStore] CAS-backed store for resource return values, with
	 *   <code>store(resources)</code> (persist content, return path-aligned descriptors) and
	 *   <code>restore(descriptor)</code> (rebuild a resource from a descriptor). Absent for standalone
	 *   use without a build cache: resource returns are then handed back for the current build but not
	 *   persisted, so a later delta build cannot restore an invocation that is served from cache. Serializable
	 *   returns persist inline and need no store.
	 * @param {function(string, string): (string|undefined)} [parameters.resolveInputValue] Re-derives the
	 *   current normalized value of a recorded non-resource input (env var, time bucket, dependency
	 *   version, ...), the same resolver the task-level input lookup uses. A cached invocation whose recorded
	 *   input no longer resolves to its stored value is re-run. Absent for standalone use, where no input
	 *   can be re-resolved and an invocation is selected on its resource reads alone.
	 * @param {function(Array<object>): void} [parameters.applyTagOperations] Replays a restored invocation's
	 *   recorded tag operations into the project tag collection, so an invocation served from cache contributes
	 *   the same tags it would have set had it run. Absent for standalone use, where tags are not persisted.
	 * @param {function(boolean): void} [parameters.notifyStepExecution] Called once, before the first step
	 *   that actually executes runs anything, with whether that step's stage carries a delta verdict. The
	 *   TaskRunner reports the task started from it, so <code>task-start</code> precedes the work it
	 *   announces. Not called when every step is served from cache (the task is reported skipped instead).
	 * @param {AbortSignal} [parameters.signal] Build abort signal, checked between invocations
	 * @param {string[]} [parameters.loadTimeToolFiles] External tool files the task resolved at
	 *   module-load time (its top-level imports), captured before any step runs. Folded into every step's
	 *   stage signature, because a top-level import is visible to every step and the loader cannot say which
	 *   step uses it. Empty for standalone use and for a task that imports no tool at its top level.
	 */
	constructor({
		steps, taskName, options, prepareStage, recordStage, createStageContext, getPreviousInvocationData,
		returnValueStore, resolveInputValue, applyTagOperations, notifyStepExecution, signal, reopenStage,
		loadTimeToolFiles = []
	}) {
		this.#steps = steps;
		this.#taskName = taskName;
		this.#options = options;
		this.#prepareStage = prepareStage;
		this.#reopenStage = reopenStage;
		this.#recordStage = recordStage;
		this.#createStageContext = createStageContext;
		this.#getPreviousInvocationData = getPreviousInvocationData;
		this.#returnValueStore = returnValueStore;
		this.#resolveInputValue = resolveInputValue;
		this.#applyTagOperations = applyTagOperations;
		this.#notifyStepExecution = notifyStepExecution;
		this.#signal = signal;
		this.#loadTimeToolFiles = loadTimeToolFiles;
	}

	/**
	 * Runs the step list in array order, caching each invocation's result.
	 *
	 * A scalar step runs its <code>run</code> once; a map step enumerates keys via <code>keys</code> then
	 * runs <code>each</code> per key. Before a step runs, a <code>needs</code> object is assembled from the
	 * returns of the earlier steps it names and passed in the step context. Each step's return is recorded
	 * so later steps can consume it.
	 *
	 * @returns {Promise<void>}
	 */
	async runSteps() {
		validateSteps(this.#steps);
		let anyStepExecuted = false;
		const writtenResourcePaths = [];

		// Marks the task as executing. Called from the one place a stage stops being a pure cache hit, so
		// the "task started" report and the anyStepExecuted verdict cannot drift apart: the TaskRunner
		// emits task-start from the notification, before the stage does any work. Only the first executing
		// stage notifies, since the later stages of one task are not separate executions to report.
		const markStageExecuting = (cacheInfo) => {
			if (!anyStepExecuted) {
				this.#notifyStepExecution?.(!!cacheInfo);
			}
			anyStepExecuted = true;
		};

		// A step-based task with no steps (e.g. replaceCopyright with no copyright configured) still has a
		// single stage that must participate in caching: prepare it, and if it is not a cache hit, record an
		// empty result so the empty stage caches and a later build reports it as skipped. Its stage id is
		// task/{taskName} (stepName undefined), matching the single stage setTasks created for it.
		if (this.#steps.length === 0) {
			if (!this.#prepareStage) {
				markStageExecuting(false);
				return {anyStepExecuted: true, writtenResourcePaths};
			}
			const cacheInfo = await this.#prepareStage(undefined);
			if (cacheInfo === true) {
				return {anyStepExecuted: false, writtenResourcePaths};
			}
			markStageExecuting(cacheInfo);
			const ctx = this.#createStageContext();
			if (this.#recordStage) {
				// No step runs here, so there is no execution-window capture to share; the load-time set is
				// shared at its own capture site (TaskDefinitions / Task).
				await this.#recordStage(undefined, {
					ctx, cacheInfo, invocationData: new Map(), staleOutputs: [],
					toolFiles: [...this.#loadTimeToolFiles],
				});
			}
			return {anyStepExecuted: true, writtenResourcePaths};
		}

		for (const step of this.#steps) {
			this.#signal?.throwIfAborted();

			// Switch the project to this step's own stage and get its cache verdict. Standalone use (no
			// prepareStage) always runs every invocation.
			let cacheInfo = this.#prepareStage ? await this.#prepareStage(step.name) : false;
			const previous = this.#getPreviousInvocationData ?
				this.#getPreviousInvocationData(step.name) : undefined;

			const needs = this.#buildNeeds(step.needs);
			const needsSignatures = this.#collectNeedsSignatures(step.needs);

			const isScalar = typeof step.run === "function";

			if (cacheInfo === true) {
				// Full stage-cache hit: the step's own stage signature matched. A consumed needs return is
				// deliberately excluded from the stage signature (see #foldStageKeys), so a full hit can
				// occur even though a producer this step needs re-ran this build with a changed return. The
				// delta path catches that via needsInputs in #selectInvocationsToRun, but a full hit never runs
				// #selectInvocationsToRun. Check it here: when a consumed return changed, reopen the stage with a
				// live writer and re-run it rather than serving stale cached output.
				if (this.#canRestoreCachedStage(step, previous, isScalar) &&
						!this.#needsReturnChanged(previous, needsSignatures)) {
					// Fully cached stage: the step does not run. Rebuild its return from the persisted
					// per-key invocation data (in key order) so later steps' needs still resolve, and replay
					// each key's tag operations so its tags reappear this build (the stage writer was already
					// restored).
					const {results, invocationData, entries} =
						this.#restoreCachedStage(previous, isScalar);
					this.#returns.set(step.name, isScalar ? results[0] : results);
					this.#returnSignatures.set(step.name,
						this.#computeStepReturnSignature(invocationData, entries, isScalar));
					continue;
				}
				log.verbose(
					`step '${step.name}': re-running despite a full stage-cache hit ` +
					`(a consumed needs return changed, or the stage's invocation data cannot be restored)`);
				// Reopen the stage (fresh writer) and re-run it as a full execution: the hook returns a
				// falsy verdict, so #selectInvocationsToRun runs every invocation rather than pruning. Reopening
				// installs a fresh EMPTY writable stage (unlike a delta verdict, whose stage was pre-seeded with the
				// cached outputs at import), so the invocations cannot be pruned without first re-seeding that
				// stage; re-running the whole stage keeps the output complete without that machinery. No
				// shipped multi-step task is penalized: generateThemeDesignerResources is the only task
				// wiring needs, and a changed scan return means its themes must regenerate anyway. The cost
				// of a full re-run here is a large map consumer gated behind a trivially-changed producer
				// return, which no shipped task has. Standalone use has no hook and no full hit.
				cacheInfo = this.#reopenStage ? await this.#reopenStage(step.name) : false;
			}

			// A step past the fully-cached short-circuit executes its stage (fresh recording), even if it
			// enumerates zero invocations this build (an empty map step). This is "the task ran" for reporting,
			// distinct from a stage served entirely from cache.
			markStageExecuting(cacheInfo);

			// Fresh per-stage context bound to the stage prepareStage just switched to. Created before key
			// enumeration so the keys() enumerator's reads are captured by the stage's monitored readers.
			const ctx = this.#createStageContext();

			let entries;
			let callback;
			let options;
			if (isScalar) {
				// A scalar step is a single implicit invocation; writes persist immediately (sequential) so the
				// step reads back its own writes and later steps see them.
				entries = [{key: undefined, index: 0, keyId: SCALAR_KEY_ID}];
				callback = (key, invocationCtx) => step.run(invocationCtx);
				options = {sequential: true};
			} else {
				entries = await this.#enumerateKeys(step, needs, ctx);
				callback = (key, invocationCtx) => step.each(key, invocationCtx);
				options = step.sequential ? {sequential: true} : undefined;
			}

			// Observe which external tool files the step's invocations load, so
			// their content folds into the stage signature. Brackets the whole group: a step-based task's
			// processor (terser for minify, less-openui5 for buildThemes) loads inside the invocation
			// bodies. In-process tools (UI5_CLI_NO_WORKERS) are seen by the main-thread hook directly. A tool
			// that only runs in a worker thread is resolved on the main thread via import.meta.resolve inside
			// this same window (see minifier.js, buildThemes.js), so the main-thread hook records it without
			// the worker reporting back.
			const toolCapture = toolDependencyRecorder.beginCapture();
			let runGroupResult;
			let toolFiles;
			try {
				runGroupResult = await toolDependencyRecorder.runWithCapture(toolCapture, () => this.#runGroup(
					step.name, entries, options, callback,
					{needs, needsSignatures, cacheInfo, previous, ctx, isScalar}));
			} finally {
				// The execution-window capture (in-process tools loaded in a step body, and the worker tools
				// resolved on the main thread) is blind on a later project of a `ui5 build --all` run once the
				// module is cached, so share it across projects keyed by stage id. The load-time set is NOT put
				// through this memo: a shared custom-task instance returns it non-empty on every project, which
				// would mask a blind window capture and drop a step-loaded tool. It is shared at its own capture
				// site (TaskDefinitions / Task) and unioned in here.
				const windowTools = toolDependencyRecorder.shareToolFiles(
					`${this.#taskName}\0${step.name}`,
					toolDependencyRecorder.endCapture(toolCapture));
				toolFiles = [...new Set([...windowTools, ...this.#loadTimeToolFiles])].sort();
			}
			const {results, invocationData, freshInvocationData} = runGroupResult;

			this.#returns.set(step.name, isScalar ? results[0] : results);
			this.#returnSignatures.set(step.name,
				this.#computeStepReturnSignature(invocationData, entries, isScalar));

			// Record this step's stage. There is no cross-step fold, but the stage still folds its
			// own keys' reads and inputs (including keys restored from cache on a delta build, whose reads
			// and inputs the stage-level monitor never saw), so the stage re-keys on its complete input set.
			if (this.#recordStage) {
				const staleOutputs = this.#computeStaleOutputs(
					previous, invocationData, entries, freshInvocationData);
				const {reads, inputs} = this.#foldStageKeys(invocationData);
				const stageWritten = await this.#recordStage(step.name, {
					ctx, cacheInfo, invocationData, staleOutputs, foldedReads: reads, foldedInputs: inputs,
					toolFiles,
				});
				if (stageWritten) {
					writtenResourcePaths.push(...stageWritten);
				}
			}
		}
		return {anyStepExecuted, writtenResourcePaths};
	}

	/**
	 * Whether a full stage-cache hit can be faithfully reconstructed from its persisted per-key invocation
	 * data. A full hit serves the stage from {@link #restoreCachedStage} without running it, so the per-key
	 * sidecar must describe the stage. It can fail to, because the stage result and its sidecar are two
	 * independent rows with independent write conditions (a missing sidecar after discardIncrementalState,
	 * or a drop-to-zero map). When the sidecar does not describe the stage, re-run it rather than serving a
	 * reconstruction that is wrong:
	 *
	 * - <code>previous === undefined</code>: no sidecar at all. A scalar producer would restore an
	 *   <code>undefined</code> return that crashes a consumer dereferencing it through <code>needs</code>.
	 * - A scalar step whose <code>previous.size !== 1</code>: a scalar step records exactly its one implicit
	 *   invocation, so any other count means the sidecar does not match.
	 * - A <code>needs</code>-declaring step whose <code>previous.size === 0</code>: {@link #needsReturnChanged}
	 *   has no recorded <code>needsInputs</code> to compare against, so it cannot observe that a consumed
	 *   producer return changed (the zero-key map step gated behind a <code>needs</code> flag). Re-running
	 *   re-enumerates <code>keys()</code> against the current <code>needs</code>.
	 *
	 * An empty map step that declares no <code>needs</code> stays restorable, so its cache is preserved.
	 *
	 * @param {object} step The step descriptor
	 * @param {Map<string, object>|undefined} previous The stage's previous per-key invocation data
	 * @param {boolean} isScalar Whether the step is scalar
	 * @returns {boolean} <code>true</code> if the stage can be served from cache
	 */
	#canRestoreCachedStage(step, previous, isScalar) {
		if (previous === undefined) {
			return false;
		}
		if (isScalar) {
			return previous.size === 1;
		}
		if (step.needs?.length && previous.size === 0) {
			return false;
		}
		return true;
	}

	/**
	 * Whether any of a fully-cached stage's keys consumed a <code>needs</code> return whose current
	 * signature differs from the value it recorded on its previous run. Mirrors the needs check in
	 * {@link #selectInvocationsToRun}, applied to the full-hit path where that selection never runs. A stage with
	 * no previous data, no <code>needs</code>, or unchanged returns reports <code>false</code>, so the
	 * full-hit fast path is preserved for the common case.
	 *
	 * @param {Map<string, object>|undefined} previous The stage's previous per-key invocation data
	 * @param {Map<string, string>} [needsSignatures] Current producer return signatures by producer name
	 * @returns {boolean} <code>true</code> if a consumed return changed
	 */
	#needsReturnChanged(previous, needsSignatures) {
		if (!previous || !needsSignatures || needsSignatures.size === 0) {
			return false;
		}
		for (const data of previous.values()) {
			if (data.needsInputs?.some(
				(needed) => needsSignatures.get(needed.name) !== needed.value)) {
				return true;
			}
		}
		return false;
	}

	/**
	 * Rebuilds a fully-cached stage's per-key results without running the step: each key's return is
	 * restored from its persisted descriptor (in key order), so later steps' <code>needs</code> resolve.
	 *
	 * Tags are not replayed here. On a full hit the stage was installed by
	 * <code>ProjectBuildCache.prepareStageExecutionAndValidateCache</code> via
	 * <code>ProjectResources.setStage</code>, carrying the stage's complete cached tag operations (the full
	 * set captured at record time, including the <code>keys</code> enumerator's tags, which belong to no
	 * key). Those reach the live tag collection through <code>#applyCachedResourceTags</code> when a later
	 * stage or the result stage reads over this one. A per-key replay would re-apply a strict subset of the
	 * same operations for nothing. The delta path (<code>#runGroup</code>) does replay, because there the
	 * stage re-runs and is re-recorded, so a restored key's tags must land in the monitored collection to be
	 * captured and persisted again.
	 *
	 * @param {Map<string, object>|undefined} previous The stage's previous per-key invocation data
	 * @param {boolean} isScalar Whether the step is scalar
	 * @returns {{results: Array, invocationData: Map<string, object>, entries: Array<{keyId: string}>}}
	 */
	#restoreCachedStage(previous, isScalar) {
		const invocationData = previous ?? new Map();
		const entries = [...invocationData.keys()].map((keyId, index) => ({keyId, index}));
		const results = new Array(entries.length);
		for (const {keyId, index} of entries) {
			const prev = invocationData.get(keyId);
			results[index] = this.#restoreReturn(prev?.returns);
		}
		return {results, invocationData, entries};
	}

	/**
	 * Output paths a stage produced on a previous build but no longer produces (a re-run invocation that writes
	 * fewer paths, or a key gone this build), so they can be dropped from the carried-forward stage. Scoped
	 * to this one stage: a stage owns its outputs, so a path it stops producing is stale for it.
	 *
	 * A path is only dropped when nothing in the stage claims it this build, so the writes of every key
	 * present this build are subtracted, including those of a key served from cache (which still owns the
	 * paths it wrote on an earlier build). The re-run comparison, in contrast, runs over the invocations that
	 * actually executed: a cached invocation's entry is carried over from <code>previous</code> unchanged, so
	 * comparing it against itself could never report a dropped path anyway.
	 *
	 * This relies on each invocation's recorded <code>writes</code> being a complete record of what it produced,
	 * which holds only while invocations honor the write contract (see the class description): a write that went
	 * through a handle other than the invocation's <code>workspace</code> is absent from <code>writes</code>, so
	 * this derivation cannot drop it and the stale output survives.
	 *
	 * @param {Map<string, object>|undefined} previous The stage's previous per-key invocation data
	 * @param {Map<string, object>} invocationData The stage's complete per-key invocation data this build
	 *   (re-run invocations merged over the carried-over cached ones)
	 * @param {Array<{keyId: string}>} entries The stage's key entries this build
	 * @param {Map<string, object>} freshInvocationData The per-key data of the invocations that ran this build
	 * @returns {string[]} Paths to drop
	 */
	#computeStaleOutputs(previous, invocationData, entries, freshInvocationData) {
		if (!previous) {
			return [];
		}
		const currentWrites = new Set();
		for (const data of invocationData.values()) {
			data.writes.forEach((path) => currentWrites.add(path));
		}
		const currentKeyIds = new Set(entries.map((entry) => entry.keyId));
		const stale = new Set();
		for (const [keyId, prev] of previous) {
			if (!currentKeyIds.has(keyId)) {
				// Key gone this build: every path it owned is stale.
				prev.writes.forEach((path) => stale.add(path));
				continue;
			}
			const reRun = freshInvocationData.get(keyId);
			if (reRun) {
				// Re-run invocation: any path it owned but did not re-write is stale.
				prev.writes.forEach((path) => {
					if (!reRun.writes.includes(path)) {
						stale.add(path);
					}
				});
			}
		}
		for (const path of currentWrites) {
			stale.delete(path);
		}
		return [...stale];
	}

	/**
	 * Folds a stage's every key's reads and non-resource inputs into one request set and one input set,
	 * from the stage's complete per-key invocation data. This includes keys served from cache on a delta
	 * build (whose reads and inputs the stage-level monitor never observed), so the stage re-keys on its
	 * full input set and a first-seen or cached-key input stays tracked. This is the map step's internal
	 * key-delta fold (kept for the map step); it does NOT fold across steps.
	 *
	 * The <code>needs</code> returns a key consumes are deliberately excluded (tracked separately in
	 * <code>needsInputs</code> for per-key selection only): they are re-derived from producer reads/inputs
	 * that are themselves tracked, so folding one into the stage signature would permanently miss the cache.
	 *
	 * Because a consumer stage's signature omits the producer return, a cached consumer's correctness rests
	 * on two checks instead of the signature: {@link #needsReturnChanged} on the full-hit path and the
	 * <code>needsInputs</code> comparison in {@link #selectInvocationsToRun} on the delta path. These are the only
	 * two paths that reach a cached stage through the StepRunner. A whole project restored from the
	 * project-level result cache never runs the StepRunner at all (and <code>ProjectBuildCache.#importStages</code>
	 * installs those stages blindly by signature), yet that is safe without a needs check: the result
	 * signature aggregates every stage's inputs, the producer stage included (project source, dependency
	 * reads, non-resource inputs and root reads across all stages), so any change that could alter a
	 * producer's return perturbs the result signature, misses the result cache, and defers to the StepRunner
	 * where these two checks run. The gap the needs checks close is specific to a single consumer stage whose
	 * own signature omits the producer; aggregation closes it at the project level.
	 *
	 * The recorder stores resolved paths and the glob patterns an invocation issued, and the same path or pattern is
	 * commonly read by more than one key (a shared marker probe, a dependency a map step's keys each resolve,
	 * a shared glob), so the raw concatenation held one entry per read. The duplicates collapse downstream (the
	 * request graph keys on a Set), but carrying them inflates the recording the TaskRunner folds onto the
	 * stage monitor and the request-key set the request graph's exact-match lookup rebuilds, so the fold dedups
	 * each bucket into a Set here (and the TaskRunner's <code>foldReadsInto</code> dedups again against the
	 * monitored requests). Deduplication does not move the resulting signature. A cached key's patterns are
	 * folded back too, so a glob a map-step key issued on a previous run keeps moving the stage signature when
	 * a newly matching file appears, even on a build where that key did not re-run.
	 *
	 * @param {Map<string, object>} invocationData The stage's complete per-key invocation data
	 * @returns {{reads: {project: {paths: string[], patterns: string[]},
	 *   dependencies: {paths: string[], patterns: string[]}},
	 *   inputs: Array<{type: string, name: string, value: string|undefined}>}} Folded reads and inputs
	 */
	#foldStageKeys(invocationData) {
		const projectPaths = new Set();
		const dependencyPaths = new Set();
		const projectPatterns = new Set();
		const dependencyPatterns = new Set();
		const mergedInputs = new Map();
		for (const data of invocationData.values()) {
			for (const path of data.reads ?? []) {
				projectPaths.add(path);
			}
			for (const path of data.dependencyReads ?? []) {
				dependencyPaths.add(path);
			}
			for (const pattern of data.patterns ?? []) {
				projectPatterns.add(pattern);
			}
			for (const pattern of data.dependencyPatterns ?? []) {
				dependencyPatterns.add(pattern);
			}
			for (const input of data.inputs ?? []) {
				mergedInputs.set(`${input.type}\0${input.name}`, input);
			}
		}
		return {
			reads: {
				project: {paths: [...projectPaths], patterns: [...projectPatterns]},
				dependencies: {paths: [...dependencyPaths], patterns: [...dependencyPatterns]},
			},
			inputs: [...mergedInputs.values()],
		};
	}

	/**
	 * Assembles the <code>needs</code> object passed to a step from the recorded returns of the steps it
	 * names.
	 *
	 * One object is shared by the step's <code>keys</code> enumerator and all of its invocations, so it is
	 * frozen: an invocation assigning to <code>needs.&lt;producer&gt;</code> would otherwise leak into its
	 * siblings and into the recorded <code>needsInputs</code> of whichever invocation ran next, making a delta
	 * build's per-invocation selection depend on execution order. The freeze is shallow, since a producer may
	 * return resources whose own state must stay writable; a step that needs a mutable copy makes one.
	 *
	 * @param {string[]} [names] Names of earlier steps this step needs
	 * @returns {object} Frozen <code>{[name]: return}</code>
	 */
	#buildNeeds(names) {
		const needs = {};
		if (names) {
			for (const name of names) {
				needs[name] = this.#returns.get(name);
			}
		}
		return Object.freeze(needs);
	}

	/**
	 * The current return signatures of the steps a step needs, for per-invocation delta selection.
	 *
	 * @param {string[]} [names] Names of earlier steps this step needs
	 * @returns {Map<string, string>} Producer step name to its current return signature
	 */
	#collectNeedsSignatures(names) {
		const signatures = new Map();
		if (names) {
			for (const name of names) {
				signatures.set(name, this.#returnSignatures.get(name));
			}
		}
		return signatures;
	}

	/**
	 * Runs a map step's <code>keys</code> enumerator against the stage's own context.
	 *
	 * The enumerator owns no key, so there is no per-key invocation entry to attribute its activity to,
	 * and none is needed: it runs whenever the stage runs, so its reads and non-resource inputs are
	 * captured by the stage's monitored readers and MonitoredTaskUtil and fold into the stage signature,
	 * and the tags it sets reach the project tag collection and are recorded as the stage's tag
	 * operations, which a fully cached stage restores along with its writer.
	 *
	 * @param {object} step The map step
	 * @param {object} needs The step's needs object
	 * @param {object} ctx The per-stage context ({workspace, dependencies, taskUtil})
	 * @returns {Promise<Array<{key: *, index: number, keyId: string}>>} Resolved key entries
	 */
	async #enumerateKeys(step, needs, ctx) {
		const keys = await step.keys({
			needs,
			workspace: ctx.workspace,
			dependencies: ctx.dependencies,
			taskUtil: ctx.taskUtil,
			options: this.#options,
		});
		if (!keys) {
			return [];
		}
		return this.#resolveEntries(keys);
	}

	/**
	 * The combined return signature of a step, used by a consumer's per-invocation selection to detect a changed
	 * producer return. A scalar step's signature derives from its single invocation's return; a map step's from the
	 * order-independent set of its invocations' returns.
	 *
	 * The map case hashes a <code>keyId -&gt; signature</code> map sorted by <code>keyId</code>, not a
	 * positional array in <code>entries</code> order. <code>entries</code> order is <code>keys()</code>
	 * order, which for the shipped tasks is <code>workspace.byGlob(...)</code> order, so a reordering that
	 * changes nothing semantically (an adapter change, filesystem ordering, a reader-collection reshuffle)
	 * would otherwise move the signature and re-run every consumer for nothing.
	 *
	 * Both cases return a fixed-size SHA-256 hex digest rather than the raw serialization, so the value is
	 * consistent with every other signature in the cache system and the per-invocation <code>needsInputs</code>
	 * each consumer records stays O(1) in size. The raw map serialization would be O(producer key count),
	 * copied into every consumer invocation, so a map producer feeding a map consumer would persist an
	 * O(producers x consumers) sidecar.
	 *
	 * @param {Map<string, object>} invocationData The step's per-key invocation data this build
	 * @param {Array<{keyId: string}>} entries The step's key entries this build
	 * @param {boolean} isScalar Whether the step is scalar
	 * @returns {string} The step's return signature, a SHA-256 hex digest
	 */
	#computeStepReturnSignature(invocationData, entries, isScalar) {
		if (isScalar) {
			// A scalar step is a single implicit invocation, so there is no key order to normalize.
			const first = entries[0];
			const raw = first ?
				this.#returnDescriptorSignature(invocationData?.get(first.keyId)?.returns) : "none";
			return this.#hashSignature(raw);
		}
		const pairs = entries
			.map(({keyId}) => [keyId, this.#returnDescriptorSignature(invocationData?.get(keyId)?.returns)])
			.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
		return this.#hashSignature(JSON.stringify(pairs));
	}

	/**
	 * Hashes a step's raw return serialization into a fixed-size SHA-256 hex digest.
	 *
	 * @param {string} data The raw serialization to hash
	 * @returns {string} SHA-256 hex digest
	 */
	#hashSignature(data) {
		return crypto.createHash("sha256").update(data).digest("hex");
	}

	/**
	 * A stable string signature of a recorded return descriptor.
	 *
	 * @param {object|null} [returns] Recorded return descriptor
	 * @returns {string} Signature (content integrities for resources, serialized value for a value)
	 */
	#returnDescriptorSignature(returns) {
		if (!returns) {
			return "none";
		}
		if (returns.kind === "value") {
			return `v:${JSON.stringify(returns.value)}`;
		}
		return `r:${JSON.stringify({isArray: returns.isArray, integrities: returns.items.map((x) => x.integrity)})}`;
	}

	async #resolveEntries(keys) {
		return Promise.all([...keys].map(async (key, index) => ({
			key,
			index,
			keyId: await this.#keyId(key),
		})));
	}

	async #keyId(key) {
		if (key && typeof key.getIntegrity === "function") {
			// The path distinguishes resources that share content but produce different output (e.g. two
			// libraries' identical library.source.less); the trailing component makes a content change a
			// new key, so the invocation re-runs and its previous output is dropped rather than served stale.
			//
			// That trailing component is tiered like isResourceUnchanged (utils.js), cheapest first, to
			// avoid hashing every key's content on every build (a stale-cache sap.m build spent ~420 ms
			// here, see performance-investigation.md §12): lastModified + size when both are statically
			// available (no content read), falling back to the SSRI integrity when either is missing (a
			// memory- or generated resource with no lastModified, or one whose size is not statically
			// known). A resource restored from a stage cache carries its integrity, so getIntegrity()
			// resolves without reading content and the fallback stays cheap for that path too.
			//
			// Residual staleness risk, identical to isResourceUnchanged's and accepted for the same
			// reason: a content change that preserves BOTH lastModified and size keeps the same key, so
			// the invocation is not re-run. A real edit moves mtime; the gap is for mtime-preserving replacements
			// (cp -p, tar -x, atomic rename) that also hold size constant. The changed-path delta does not
			// cover this case either, since it is derived through the same tiered comparison.
			const lastModified = key.getLastModified?.();
			if (typeof lastModified === "number" && typeof key.hasSize === "function" && key.hasSize()) {
				return `resource:${key.getPath()}\0m${lastModified}\0s${await key.getSize()}`;
			}
			return `resource:${key.getPath()}\0i${await key.getIntegrity()}`;
		}
		if (typeof key === "string") {
			return `string:${key}`;
		}
		throw new Error(
			"Map-step keys must be resources or strings. " +
			"Express a compound key as a stable string.");
	}

	/**
	 * Validates an invocation's return value and, for a resource return, persists its content in the CAS. A
	 * serializable value is persisted inline in the invocation entry; a resource return is stored in the
	 * CAS by integrity; anything else throws.
	 *
	 * @param {*} returnValue The value the invocation returned
	 * @returns {Promise<object|null>} The persisted return descriptor:
	 *   <code>{kind: "resources", isArray, items: [{path, integrity, ...}]}</code>,
	 *   <code>{kind: "value", value}</code>, or <code>null</code> when the invocation returned nothing (or a
	 *   resource return has no store to persist against)
	 */
	async #recordReturn(returnValue) {
		const normalized = this.#normalizeReturn(returnValue);
		if (!normalized) {
			return null;
		}
		if (normalized.kind === "value") {
			// Serializable value: persisted inline, no CAS involved.
			return {kind: "value", value: normalized.value};
		}
		if (!this.#returnValueStore) {
			// Standalone use: the fresh resource(s) are handed back for this build via the results array,
			// but with no CAS to persist against there is nothing for a later build to restore.
			return null;
		}
		const items = await this.#returnValueStore.store(normalized.resources);
		return {kind: "resources", isArray: normalized.isArray, items};
	}

	/**
	 * Rebuilds a cached invocation's return from the descriptor recorded on its previous run.
	 *
	 * @param {object|null} [returns] The recorded return descriptor, or falsy when the invocation returned nothing
	 * @returns {*} The value, the single resource, the array of resources, or <code>undefined</code>
	 */
	#restoreReturn(returns) {
		if (!returns) {
			return undefined;
		}
		if (returns.kind === "value") {
			return returns.value;
		}
		if (!this.#returnValueStore) {
			throw new Error(
				"Cannot restore a cached step's returned resources without a return value store");
		}
		const items = returns.items.map((descriptor) => this.#returnValueStore.restore(descriptor));
		return returns.isArray ? items : items[0];
	}

	/**
	 * Classifies a return value as nothing, resource(s), or a serializable value, throwing on anything
	 * else (a returned array mixing resources and non-resources, or a value that is not JSON-serializable).
	 *
	 * @param {*} value The value the invocation returned
	 * @returns {{kind: string, isArray: boolean|undefined, resources: object[]|undefined,
	 *   value: *}|null} The classified
	 *   return, or <code>null</code> when the invocation returned nothing
	 */
	#normalizeReturn(value) {
		if (value === undefined || value === null) {
			return null;
		}
		if (Array.isArray(value) && value.every(isResource)) {
			return {kind: "resources", isArray: true, resources: value};
		}
		if (isResource(value)) {
			return {kind: "resources", isArray: false, resources: [value]};
		}
		if (Array.isArray(value) && value.some(isResource)) {
			const i = value.findIndex((entry) => !isResource(entry));
			throw new Error(
				`A returned array must contain only resources; array entry ${i} is ${describeValue(value[i])}`);
		}
		// Serializable value: reject anything JSON cannot represent (a function, a symbol, ...).
		let serializable = true;
		try {
			serializable = JSON.stringify(value) !== undefined;
		} catch {
			serializable = false;
		}
		if (!serializable) {
			throw new Error(
				`A step may return resources or a JSON-serializable value; got ${describeValue(value)}`);
		}
		return {kind: "value", value};
	}

	#selectInvocationsToRun(entries, previous, needsSignatures, cacheInfo, isScalar) {
		if (!cacheInfo || !previous || isScalar) {
			// Full build, or a step with no previous data: run every invocation. A scalar step always re-runs
			// on a delta verdict too: it is a single implicit invocation, so the per-invocation reads delta cannot
			// prune it, and that delta cannot catch a file newly matching a glob the step evaluated. The
			// recorder stores resolved paths, not patterns, so a file that did not exist on the previous
			// build appears in no recorded read; the owning stage signature does change (the stage-level
			// monitor recorded the glob), so prepareStage returns a delta verdict here rather than a full
			// hit. A full stage-cache hit (cacheInfo === true) never reaches this method, so an unchanged
			// scalar step stays cached.
			return entries;
		}
		const changedProject = new Set(cacheInfo.changedProjectResourcePaths ?? []);
		const changedDependency = new Set(cacheInfo.changedDependencyResourcePaths ?? []);
		return entries.filter(({keyId}) => {
			const prev = previous.get(keyId);
			if (!prev) {
				// New key (a new string key, or a resource whose changed content yields a new integrity).
				return true;
			}
			// An invocation whose recorded reads intersect the changed paths must re-run: this is the reverse
			// mapping that re-runs the owner of a changed cross-resource input (a .js whose .js.map
			// changed, a theme whose gating marker was added or removed).
			if (prev.reads.some((path) => changedProject.has(path)) ||
				prev.dependencyReads.some((path) => changedDependency.has(path))) {
				return true;
			}
			// An invocation whose recorded non-resource input no longer resolves to its stored value must re-run,
			// so only the invocation that read a changed env var, rolled-over time bucket or bumped dependency
			// version re-runs. Without a resolver (standalone use) an input cannot be re-derived, so the
			// invocation is selected on its resource reads alone.
			if (this.#resolveInputValue && prev.inputs?.some(
				(input) => this.#resolveInputValue(input.type, input.name) !== input.value)) {
				return true;
			}
			// An invocation whose consumed needs return changed must re-run: the producer ran (or was restored)
			// earlier this build, so its current return signature is known. A producer that re-ran with a
			// changed return advances its signature; a restored producer keeps its previous one.
			if (needsSignatures && prev.needsInputs?.some(
				(needed) => needsSignatures.get(needed.name) !== needed.value)) {
				return true;
			}
			return false;
		});
	}

	/**
	 * Replays a restored invocation's recorded tag operations into the project tag collection, so an invocation served
	 * from cache contributes the same tags it would have set had it run. <code>get</code> operations carry
	 * no persistent effect and are skipped by the applier. A no-op without an applier (standalone use) or
	 * when the invocation recorded no tag operations.
	 *
	 * @param {Array<object>} [tagOperations] The invocation's recorded tag operations
	 */
	#replayTagOperations(tagOperations) {
		if (this.#applyTagOperations && tagOperations?.length) {
			this.#applyTagOperations(tagOperations);
		}
	}

	#mergeInvocationData(current, entries, previous, cacheInfo) {
		if (!cacheInfo || !previous) {
			return current;
		}
		// A delta build re-runs only some invocations, so the persisted map must stay the complete set: keep a
		// previous entry whose key is still present but was not re-run, drop keys no longer present, and
		// let a re-run entry supersede its predecessor.
		const currentKeyIds = new Set(entries.map((entry) => entry.keyId));
		const merged = new Map();
		for (const [keyId, data] of previous) {
			if (!current.has(keyId) && currentKeyIds.has(keyId)) {
				merged.set(keyId, data);
			}
		}
		for (const [keyId, data] of current) {
			merged.set(keyId, data);
		}
		return merged;
	}

	/**
	 * Runs one step's stage (a scalar step's implicit invocation, or a map step's keys): selects the invocations to
	 * run, restores the rest from cache, records each invocation's reads/writes/inputs/tags/return, and merges
	 * the result into the stage's persisted invocation data.
	 *
	 * @param {string} group Step name
	 * @param {Array<{key: *, index: number, keyId: string}>} entries Resolved key entries
	 * @param {object} [options] Optional settings ({sequential})
	 * @param {Function} callback <code>async (key, invocationCtx) => value?</code>
	 * @param {object} context
	 * @param {object} [context.needs] The step's needs object, injected into each invocation's context
	 * @param {Map<string, string>} [context.needsSignatures] Current producer return signatures, recorded
	 *   with each invocation for the next build's selection
	 * @param {object|boolean} [context.cacheInfo] The stage's delta cache verdict (map step internal key-delta)
	 * @param {Map<string, object>} [context.previous] The stage's previous per-key invocation data
	 * @param {object} context.ctx The per-stage context ({workspace, dependencies, taskUtil})
	 * @param {boolean} [context.isScalar] Whether this stage is a scalar step (a single implicit invocation),
	 *   which is selected to run on any delta verdict (see {@link #selectInvocationsToRun})
	 * @returns {Promise<{results: Array, invocationData: Map<string, object>,
	 *   freshInvocationData: Map<string, object>}>} Per-key results aligned to <code>entries</code> order,
	 *   the stage's complete per-key invocation data, and the subset of it recorded by the invocations that
	 *   ran this build
	 */
	async #runGroup(group, entries, options, callback,
		{needs, needsSignatures, cacheInfo, previous, ctx, isScalar}) {
		const sequential = options?.sequential ?? false;
		const concurrent = !sequential;
		const toRun = this.#selectInvocationsToRun(entries, previous, needsSignatures, cacheInfo, isScalar);
		const toRunIndices = new Set(toRun.map((entry) => entry.index));

		const currentInvocationData = new Map();
		const results = new Array(entries.length);
		const writeBuffer = concurrent ? new Map() : null;
		const recordedNeeds = needsSignatures ?
			[...needsSignatures].map(([name, value]) => ({name, value})) : [];

		// An invocation served from cache did not run, so its return is rebuilt from the previous run's recorded
		// descriptor, and its recorded tag operations are replayed so its tags reappear this build. Its
		// slots are disjoint from the re-run invocations below, so this can happen before or after they run.
		for (const {keyId, index} of entries) {
			if (toRunIndices.has(index)) {
				continue;
			}
			const prev = previous?.get(keyId);
			results[index] = this.#restoreReturn(prev?.returns);
			this.#replayTagOperations(prev?.tagOperations);
		}

		const runInvocation = async ({key, keyId, index}) => {
			this.#signal?.throwIfAborted();
			const recorder = new InvocationRecorder();
			const workspace = new RecordingReaderWriter(ctx.workspace, recorder, writeBuffer, index,
				getInputName(key), group, this.#taskName);
			const dependencies = ctx.dependencies ?
				new RecordingReader(ctx.dependencies, recorder) : undefined;
			// A per-invocation MonitoredTaskUtil wrapping the stage's taskUtil: it attributes the invocation's
			// non-resource inputs and tag operations to the invocation for per-invocation selection and restore, while
			// reads still delegate through the stage's monitored readers.
			const taskUtil = new MonitoredTaskUtil(ctx.taskUtil, {recordTagOperations: true});

			const returnValue = await callback(key, {workspace, dependencies, taskUtil, needs, options: this.#options});
			results[index] = returnValue;
			currentInvocationData.set(keyId, {
				reads: [...recorder.projectReads],
				dependencyReads: [...recorder.dependencyReads],
				patterns: [...recorder.projectPatterns],
				dependencyPatterns: [...recorder.dependencyPatterns],
				writes: [...recorder.writes],
				inputs: taskUtil.getInputRecording(),
				needsInputs: recordedNeeds,
				tagOperations: taskUtil.getTagOperations(),
				returns: await this.#recordReturn(returnValue),
			});
		};

		if (concurrent) {
			await Promise.all(toRun.map(runInvocation));
			await flushWriteBuffer(writeBuffer, ctx.workspace);
		} else {
			for (const entry of toRun) {
				await runInvocation(entry);
			}
		}

		// The return value store buffers each invocation's returned content; flush this step's buffer in one
		// transaction now that every invocation has recorded its return. A no-op for a step that returned
		// nothing, and for standalone use with no store.
		this.#returnValueStore?.flush?.();

		const invocationData = this.#mergeInvocationData(currentInvocationData, entries, previous, cacheInfo);

		if (log.isLevelEnabled("verbose")) {
			log.verbose(`step '${group}': ran ${toRun.length} of ${entries.length} invocation(s)`);
		}
		return {results, invocationData, freshInvocationData: currentInvocationData};
	}
}


