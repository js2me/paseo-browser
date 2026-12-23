export const WEBMCP_RESPONSE_MS = 60_000;

// Leave time for dispatch and cancellation, then for the relay to report errors.
export function desktopTimeoutMs(operation: string) {
  return operation === "execute_webmcp_tool" ? WEBMCP_RESPONSE_MS + 5_000 : 35_000;
}

export function mcpTimeoutMs(operation: string) {
  return desktopTimeoutMs(operation) + 5_000;
}
