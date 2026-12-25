export const WEBMCP_RESPONSE_MS = 60_000;
export const NATIVE_FRAME_TTL_MS = 1500;

// Paseo ends plugin RPCs at 30 seconds. Panel actions need to expire in the
// relay first so unsent input is removed and the viewer gets a useful error.
export const PANEL_ACTION_TIMEOUT_MS = 15_000;

// Leave time for dispatch and cancellation, then for the relay to report errors.
export function desktopTimeoutMs(operation: string) {
  return operation === "execute_webmcp_tool" ? WEBMCP_RESPONSE_MS + 5_000 : 35_000;
}

export function mcpTimeoutMs(operation: string) {
  return desktopTimeoutMs(operation) + 5_000;
}
