import { resolveHostFamilyVersion } from "../../scripts/packed-versions.ts";

const [major, minor, patch] = resolveHostFamilyVersion(process.cwd()).split(".").map(Number);

/**
 * stopReason Pi records when Forge calls ctx.abort() from its context_with_system hook before
 * dispatch. Pi 1.5.1 started reporting a cancelled lazy provider load as "aborted" (verified on
 * 1.5.0 = "error", 1.5.1 / 1.5.2 / 1.6.0 = "aborted"). Either way the aborted request is never
 * dispatched and the message says the operation was aborted.
 */
export const PRE_DISPATCH_ABORT_STOP_REASON =
	major > 1 || (major === 1 && (minor > 5 || (minor === 5 && patch >= 1))) ? "aborted" : "error";
