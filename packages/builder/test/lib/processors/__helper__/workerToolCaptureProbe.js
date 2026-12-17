// Probe worker for the workerToolCapture unit test. Runs in a real worker thread (the helper no-ops on the
// main thread), installs the capture hook, dynamically imports a fixture tool, and reports the captured set
// twice so the test can assert the read is idempotent (the accumulator is not consumed on read).
import {parentPort, workerData} from "node:worker_threads";
import {pathToFileURL} from "node:url";
import {installToolCaptureHook, getCapturedToolFiles} from "../../../../lib/processors/workerToolCapture.js";

// Install before loading the fixture, so its resolutions fire the hook.
installToolCaptureHook();

await import(pathToFileURL(workerData.entry).href);

const first = getCapturedToolFiles();
const second = getCapturedToolFiles();
parentPort.postMessage({first, second});
