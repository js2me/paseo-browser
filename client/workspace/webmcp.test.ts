import { runInNewContext } from "node:vm";
import { afterEach, expect, it, vi } from "vitest";
import { runNativeWebMcp, webMcpExpression } from "./webmcp";

afterEach(() => vi.useRealTimers());

function fixture(frames = ["main"], reply?: Record<string, unknown>) {
  const send = vi.fn(async (method: string, _params?: unknown) =>
    method === "WebMCP.invokeTool" ? { invocationId: "current" } : {});
  const read = async (method: string) => ({
    events: method === "WebMCP.toolsAdded"
      ? [{ params: { tools: frames.map(frameId => ({ name: "echo", frameId })) } }]
      : [{ params: { invocationId: "other", status: "Completed", output: "wrong" } },
         ...(reply ? [{ params: { invocationId: "current", ...reply } }] : [])],
  });
  const run = (frameId?: string) => runNativeWebMcp({ toolName: "echo", frameId, input: {} }, send, read);
  return { send, read, run };
}

it("requires a frame for duplicate names and correlates the invocation response", async () => {
  const { run, send } = fixture(["main", "child"], { status: "Completed", output: "ok" });
  await expect(run()).rejects.toThrow("Ambiguous");
  expect(send).not.toHaveBeenCalledWith("WebMCP.invokeTool", expect.anything());
  await expect(run("child")).resolves.toEqual({ status: "Completed", output: "ok" });
  expect(send).toHaveBeenCalledWith("WebMCP.invokeTool", { frameId: "child", toolName: "echo", input: {} });
});

it("reports site errors and disables event delivery", async () => {
  const { run, send } = fixture(["main"], { status: "Error", errorText: "Bad input" });
  await expect(run()).rejects.toThrow("Bad input");
  expect(send).toHaveBeenLastCalledWith("WebMCP.disable");
});

it("requests cancellation on timeout without replaying the mutation", async () => {
  vi.useFakeTimers();
  const { run, send } = fixture();
  const check = expect(run()).rejects.toThrow("Outcome unknown");
  await vi.advanceTimersByTimeAsync(59_999);
  expect(send).not.toHaveBeenCalledWith("WebMCP.cancelInvocation", expect.anything());
  await vi.advanceTimersByTimeAsync(1);
  await check;
  expect(send).toHaveBeenCalledWith("WebMCP.cancelInvocation", { invocationId: "current" });
  expect(send.mock.calls.filter(([method]) => method === "WebMCP.invokeTool")).toHaveLength(1);
});

it("retries with JSON only when Chromium rejects object arguments before invoking a tool", async () => {
  const tool = { name: "echo" };
  const executeTool = vi.fn()
    .mockRejectedValueOnce(new DOMException("Failed to parse input arguments", "UnknownError"))
    .mockResolvedValueOnce("ok");
  const document = { modelContext: { getTools: async () => [tool], executeTool } };
  const expression = webMcpExpression({ toolName: "echo", input: { text: "hello" } });
  await expect(runInNewContext(expression, { document, navigator: {}, DOMException }))
    .resolves.toEqual({ status: "Completed", output: "ok" });
  expect(executeTool.mock.calls).toEqual([[tool, { text: "hello" }], [tool, '{"text":"hello"}']]);
});

it("does not replay a tool after it throws", async () => {
  const executeTool = vi.fn().mockRejectedValue(new DOMException("Tool execution failed", "UnknownError"));
  const document = { modelContext: { getTools: async () => [{ name: "save" }], executeTool } };
  const expression = webMcpExpression({ toolName: "save", input: {} });
  await expect(runInNewContext(expression, { document, navigator: {}, DOMException }))
    .rejects.toThrow("Tool execution failed");
  expect(executeTool).toHaveBeenCalledTimes(1);
});

it.each(["WebMCP.toolsAdded", "WebMCP.toolResponded"])("recovers from two failed %s reads with one invocation", async method => {
  vi.useFakeTimers();
  const { send, read } = fixture(["main"], { status: "Completed", output: "ok" });
  let failures = 0;
  const result = runNativeWebMcp({ toolName: "echo" }, send, async name => {
    if (name === method && failures++ < 2) throw Error("bridge busy");
    return read(name);
  });
  await vi.advanceTimersByTimeAsync(750);
  await expect(result).resolves.toEqual({ status: "Completed", output: "ok" });
  expect(send.mock.calls.filter(([name]) => name === "WebMCP.invokeTool")).toHaveLength(1);
});

it("stops after three failed response reads and requests cancellation", async () => {
  vi.useFakeTimers();
  const { send, read } = fixture();
  let attempts = 0;
  const result = runNativeWebMcp({ toolName: "echo" }, send, async name => {
    if (name === "WebMCP.toolsAdded") return read(name);
    attempts++;
    throw Error("bridge busy");
  });
  const check = expect(result).rejects.toThrow(/Outcome unknown.*bridge busy/);
  await vi.advanceTimersByTimeAsync(750);
  await check;
  expect(attempts).toBe(3);
  expect(send).toHaveBeenCalledWith("WebMCP.cancelInvocation", { invocationId: "current" });
  expect(send.mock.calls.filter(([name]) => name === "WebMCP.invokeTool")).toHaveLength(1);
});
