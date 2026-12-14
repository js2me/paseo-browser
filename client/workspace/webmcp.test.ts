import { afterEach, expect, it, vi } from "vitest";
import { runNativeWebMcp } from "./webmcp";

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
  return { send, run };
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
  await vi.advanceTimersByTimeAsync(11_000);
  await check;
  expect(send).toHaveBeenCalledWith("WebMCP.cancelInvocation", { invocationId: "current" });
  expect(send.mock.calls.filter(([method]) => method === "WebMCP.invokeTool")).toHaveLength(1);
});
