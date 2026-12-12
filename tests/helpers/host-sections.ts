import { resolveHostFamilyVersion } from "../../scripts/packed-versions.ts";

const [major, minor, patch] = resolveHostFamilyVersion(process.cwd()).split(".").map(Number);

/**
 * Pi 1.9.1 added a host-owned `model` system prompt section naming the model a request is sent to.
 * Forge previews it like any other host section; it is not a Forge section.
 */
export const HOST_HAS_MODEL_SECTION = major > 1 || (major === 1 && (minor > 9 || (minor === 9 && patch >= 1)));
