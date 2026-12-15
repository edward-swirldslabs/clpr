// Installed before any test module loads, so a module that keeps child_process' functions, or promisify(execFile),
// from its own load keeps the recording ones (shared/lib/network-touches.ts).
import { installNetworkTouchRecorder } from "#shared/network-touches.js";

installNetworkTouchRecorder();
