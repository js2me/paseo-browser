type Params = Record<string, unknown>;
type Send = (method: string, params?: Params) => Promise<unknown>;
type Read = (method: string, clear: boolean) => Promise<unknown>;
type Tool = { name: string; frameId: string; stackTrace?: unknown };
type Reply = {
  invocationId: string;
  status: string;
  errorText?: string;
  exception?: { description?: string };
  output?: unknown;
};

// WebMCP.enable publishes the current registry as events, not in its response.
// Refresh it on every call so navigation and SPA changes don't leave stale tools.
export async function runNativeWebMcp(args: Params, send: Send, read: Read) {
  await send("WebMCP.disable");
  await read("WebMCP.toolsAdded", true);
  await send("WebMCP.enable");
  try {
    const { events } = await read("WebMCP.toolsAdded", true) as {
      events: { params: { tools: Tool[] } }[];
    };
    const tools = events.flatMap(event => event.params.tools)
      .map(({ stackTrace: _, ...tool }) => tool);
    if (!args.toolName) return { tools };
    const matches = tools.filter(tool => tool.name === args.toolName &&
      (!args.frameId || tool.frameId === args.frameId));
    if (!matches.length) throw Error("WebMCP tool unavailable. Refresh list_webmcp_tools.");
    if (matches.length > 1) throw Error("Ambiguous WebMCP tool. Pass frameId from list_webmcp_tools.");
    const { invocationId } = await send("WebMCP.invokeTool", {
      frameId: matches[0].frameId, toolName: args.toolName, input: args.input,
    }) as { invocationId: string };
    // Leave other callers' replies intact. The bridge bounds the event buffer.
    const deadline = Date.now() + 10_000;
    do {
      const { events } = await read("WebMCP.toolResponded", false) as { events: { params: Reply }[] };
      const reply = events.find(event => event.params.invocationId === invocationId)?.params;
      if (reply) {
        if (reply.status !== "Completed")
          throw Error(reply.exception?.description ?? reply.errorText ?? `WebMCP: ${reply.status}`);
        return { status: reply.status, output: reply.output };
      }
      await new Promise(resolve => setTimeout(resolve, 75));
    } while (Date.now() < deadline);
    await send("WebMCP.cancelInvocation", { invocationId }).catch(() => {});
    throw Error("WebMCP timed out. Outcome unknown. Check page state before retrying.");
  } finally {
    await send("WebMCP.disable").catch(() => {});
  }
}

// Standard Desktop without the DevTools bridge can still use the page API.
// Only data crosses into the guest. Never interpolate a site tool name as code.
export function webMcpExpression(args: Params) {
  return `(async () => {
    const { toolName, input, frameId } = JSON.parse(${JSON.stringify(JSON.stringify(args))});
    if (frameId) throw Error("WebMCP frame selection requires Desktop DevTools");
    const context = document.modelContext ?? navigator.modelContext;
    const legacy = navigator.modelContextTesting;
    const modern = context?.getTools && context?.executeTool;
    if (!modern && !legacy?.listTools)
      throw Error("WebMCP unavailable. Use HTTPS or localhost and a WebMCP-capable Desktop.");
    const tools = modern ? await context.getTools() : await legacy.listTools();
    if (!toolName) return { tools: tools.map(tool => ({
      name: tool.name, description: tool.description, origin: tool.origin,
      annotations: tool.annotations, inputSchema: typeof tool.inputSchema === "string"
        ? JSON.parse(tool.inputSchema) : tool.inputSchema
    })) };
    const matches = tools.filter(tool => tool.name === toolName);
    if (matches.length !== 1) throw Error("Missing or ambiguous WebMCP tool. Refresh list_webmcp_tools.");
    const serializedInput = JSON.stringify(input ?? {});
    if (!modern) return { status: "Completed", output: await legacy.executeTool(toolName, serializedInput) };
    let output;
    try {
      output = await context.executeTool(matches[0], input ?? {});
    } catch (error) {
      // Chromium 152–154 only accepts a JSON string. Retry only when Chromium
      // rejected the arguments before the tool could run.
      if (!(error instanceof DOMException) || error.name !== "UnknownError" ||
          error.message !== "Failed to parse input arguments") throw error;
      output = await context.executeTool(matches[0], serializedInput);
    }
    return { status: "Completed", output };
  })()`;
}
