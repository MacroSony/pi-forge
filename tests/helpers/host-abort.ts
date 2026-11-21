import { resolveHostFamilyVersion } from "../../scripts/packed-versions.ts";

const [major, minor] = resolveHostFamilyVersion(process.cwd()).split(".").map(Number);

/**
 * stopReason Pi records when Forge calls ctx.abort() from a context hook before dispatch.
 * Pi 1.6 records the run as "aborted"; earlier hosts recorded "error". Either way the
 * provider is never called and the message says the operation was aborted.
 */
export const PRE_DISPATCH_ABORT_STOP_REASON = major > 1 || (major === 1 && minor >= 6) ? "aborted" : "error";
