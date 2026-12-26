import { afterEach, expect, it, vi } from "vitest";
vi.mock("react-native", () => ({ Platform: { OS: "web" } }));
import { mountNativeGuest } from "./web";

afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); });

async function fixture(bridge = true) {
  vi.useFakeTimers(); vi.setSystemTime(10_000);
  type GuestEvent = { isMainFrame?: boolean; url?: string; title?: string };
  const listeners = new Map<string, (event?: GuestEvent) => void>();
  const captureNativeFrame = vi.fn().mockResolvedValue(null);
  const sendNativeCommand = vi.fn().mockResolvedValue({ data: "c3RpbGw=" });
  const executeAutomationCommand = vi.fn().mockResolvedValue({ ok: true, result: {
    browserId: "browser", mimeType: "image/png", dataBase64: "cG5n", width: 1600, height: 1000,
  } });
  const drawImage = vi.fn();
  const fillRect = vi.fn();
  const canvas = { width: 0, height: 0,
    getContext: () => ({ fillStyle: "", drawImage, fillRect }),
    toDataURL: vi.fn().mockReturnValue("data:image/jpeg;base64,c3RvY2s="),
  };
  const decode = vi.fn().mockResolvedValue(undefined);
  vi.stubGlobal("Image", class {
    naturalWidth = 1600; naturalHeight = 1000; src = ""; decode = decode;
  });
  vi.stubGlobal("paseoDesktop", { browser: {
    profilePartition: "persist:test",
    registerAttachedBrowser: vi.fn().mockResolvedValue({}),
    unregisterWorkspaceBrowser: vi.fn().mockResolvedValue({}),
    executeAutomationCommand,
    ...(bridge ? { captureNativeFrame, sendNativeCommand } : {}),
  } });
  const guest = {
    style: {}, setAttribute: vi.fn(), remove: vi.fn(),
    addEventListener: (name: string, listener: (event?: GuestEvent) => void) => listeners.set(name, listener),
    getWebContentsId: () => 42,
    getBoundingClientRect: () => ({ width: 1600, height: 1000 }),
    getURL: vi.fn(() => "https://example.com"), getTitle: vi.fn(() => "Static page"),
    canGoBack: vi.fn(() => false), canGoForward: vi.fn(() => false),
    loadURL: vi.fn().mockResolvedValue(undefined),
    focus: vi.fn(), sendInputEvent: vi.fn(), insertText: vi.fn().mockResolvedValue(undefined),
  };
  const controller = mountNativeGuest({
    ownerDocument: { createElement: (kind: string) => kind === "canvas" ? canvas : guest,
      body: { appendChild: vi.fn() } },
    getBoundingClientRect: () => ({ left: 0, top: 0, width: 1600, height: 1000 }),
  }, { serverId: "host", workspaceId: "workspace" }, "browser", vi.fn())!;
  listeners.get("did-navigate")!({ url: "https://example.com/" });
  listeners.get("dom-ready")!();
  await vi.advanceTimersByTimeAsync(0);
  executeAutomationCommand.mockClear();
  controller.state();
  vi.setSystemTime(10_100);
  return { controller, listeners, captureNativeFrame, sendNativeCommand,
    executeAutomationCommand, canvas, drawImage, fillRect, decode, guest };
}

const streamFrame = (capturedAt: number) => ({
  capturedAt, width: 1280, height: 800, data: "data:image/jpeg;base64,c3RyZWFt",
});

it("keeps reading tab state without synchronous Electron calls while sign-in redirects", async () => {
  const { controller, listeners, guest, executeAutomationCommand } = await fixture();
  const history = Promise.withResolvers<unknown>();
  executeAutomationCommand.mockReturnValueOnce(history.promise);
  listeners.get("did-navigate")!({ url: "https://example.com/return" });
  listeners.get("dom-ready")!();
  await vi.advanceTimersByTimeAsync(0);
  expect(executeAutomationCommand).toHaveBeenCalledWith(expect.objectContaining({
    command: { command: "list_tabs", args: {} },
  }), { serverId: "host", uploadRoot: null });
  const url = "https://example.com/account";
  listeners.get("did-navigate-in-page")!({ isMainFrame: true, url });
  listeners.get("page-title-updated")!({ title: "Signed in" });
  for (let i = 0; i < 60; i++)
    expect(controller.state()).toMatchObject({ url, title: "Signed in" });
  expect(executeAutomationCommand).toHaveBeenCalledOnce();
  executeAutomationCommand.mockResolvedValueOnce({ok: true, result: { tabs: [
    { browserId: "other", url, canGoForward: true },
    { browserId: "browser", url, canGoBack: true, title: "Older title" },
  ]}});
  history.resolve({ok: true, result: { tabs: [
    { browserId: "browser", url: "https://example.com/return", canGoForward: true },
  ]}});
  await vi.advanceTimersByTimeAsync(0);
  expect(controller.state()).toMatchObject({ url, title: "Signed in", canGoBack: true, canGoForward: false });
  for (const read of [guest.getURL,guest.getTitle,guest.canGoBack,guest.canGoForward])
    expect(read).not.toHaveBeenCalled();
});

it("lets the bridge refresh its cached still before requesting a second full-size capture", async () => {
  const { controller, captureNativeFrame, executeAutomationCommand } = await fixture();
  captureNativeFrame.mockResolvedValue(streamFrame(Date.now()));
  expect(await controller.capture(1)).not.toBeNull();
  await vi.advanceTimersByTimeAsync(1100);
  expect(await controller.capture(2)).toBeNull();
  await vi.advanceTimersByTimeAsync(450);
  const still = Promise.withResolvers<ReturnType<typeof streamFrame>>();
  captureNativeFrame.mockReturnValueOnce(still.promise);
  await controller.capture(3);
  await vi.advanceTimersByTimeAsync(400);
  await controller.capture(4);
  still.resolve(streamFrame(Date.now()));
  await vi.advanceTimersByTimeAsync(66);
  expect(await controller.capture(5)).toMatchObject({ data: streamFrame(0).data });
  expect(executeAutomationCommand).not.toHaveBeenCalled();
});

it("uses a fresh screencast frame without also requesting a screenshot", async () => {
  const { controller, captureNativeFrame, sendNativeCommand, executeAutomationCommand } = await fixture();
  captureNativeFrame.mockResolvedValue(streamFrame(10_100));
  expect(await controller.capture(1)).toMatchObject({ capturedAt: 10_100 });
  expect(await controller.capture(2)).toBeNull();
  expect(sendNativeCommand).not.toHaveBeenCalled();
  expect(executeAutomationCommand).not.toHaveBeenCalled();
});

it("captures a quiet page at a bounded size without using the input command queue", async () => {
  const { controller, sendNativeCommand, executeAutomationCommand } = await fixture();
  expect(await controller.capture(1)).toBeNull();
  await vi.advanceTimersByTimeAsync(1000);
  await controller.capture(2);
  await vi.advanceTimersByTimeAsync(66);
  expect(await controller.capture(3)).toMatchObject({
    data: "data:image/jpeg;base64,c3RvY2s=", width: 1280, height: 800, sequence: 3,
  });
  await vi.advanceTimersByTimeAsync(500);
  expect(await controller.capture(4)).toBeNull();
  expect(executeAutomationCommand).toHaveBeenCalledOnce();
  expect(sendNativeCommand).not.toHaveBeenCalled();
});

it("resizes a visible HiDPI guest before encoding a fallback screenshot", async () => {
  const { controller, guest, executeAutomationCommand, sendNativeCommand } = await fixture();
  const toDataURL = vi.fn(() => "data:image/png;base64,cG5n");
  const resize = vi.fn(() => ({ toDataURL }));
  const capturePage = vi.fn().mockResolvedValue({ getSize: () => ({ width: 3200, height: 2000 }), resize });
  Object.assign(guest, { capturePage });
  await controller.capture(1);
  await vi.advanceTimersByTimeAsync(1000);
  await controller.capture(2);
  await vi.advanceTimersByTimeAsync(66);
  expect(await controller.capture(3)).toMatchObject({ width: 1280, height: 800, browserId: "browser" });
  expect(capturePage).toHaveBeenCalledOnce();
  expect(resize).toHaveBeenCalledWith(expect.objectContaining({ width: 1280, height: 800 }));
  expect(toDataURL).toHaveBeenCalledOnce();
  expect(executeAutomationCommand).not.toHaveBeenCalled();
  expect(sendNativeCommand).not.toHaveBeenCalled();
});

it("keeps the painted Desktop fallback for parked or unresponsive surfaces", async () => {
  const { controller, guest, executeAutomationCommand } = await fixture();
  const capturePage = vi.fn(() => new Promise(() => {}));
  Object.assign(guest, { capturePage });
  await controller.capture(1);
  await vi.advanceTimersByTimeAsync(1000);
  await controller.capture(2);
  await vi.advanceTimersByTimeAsync(1100);
  expect(await controller.capture(3)).toMatchObject({ browserId: "browser" });
  await vi.advanceTimersByTimeAsync(1100);
  await controller.capture(4);
  await vi.advanceTimersByTimeAsync(66);
  expect(await controller.capture(5)).toMatchObject({ browserId: "browser" });
  expect(capturePage).toHaveBeenCalledOnce();
  expect(executeAutomationCommand).toHaveBeenCalledTimes(2);
  controller.present(null);
  await vi.advanceTimersByTimeAsync(1100);
  await controller.capture(6);
  expect(executeAutomationCommand).toHaveBeenCalledTimes(3);
});

it("drops a late surface capture when a redirect has replaced the page", async () => {
  const { controller, guest, listeners, executeAutomationCommand } = await fixture();
  const surface = Promise.withResolvers<unknown>();
  const capturePage = vi.fn(() => surface.promise);
  Object.assign(guest, { capturePage });
  await controller.capture(1);
  await vi.advanceTimersByTimeAsync(1000);
  await controller.capture(2);
  expect(capturePage).toHaveBeenCalledOnce();
  listeners.get("did-navigate")!({ url: "https://example.com/account" });
  const toDataURL = vi.fn();
  surface.resolve({ getSize: () => ({ width: 800, height: 600 }), toDataURL });
  await vi.advanceTimersByTimeAsync(100);
  expect(await controller.capture(3)).toBeNull();
  expect(toDataURL).not.toHaveBeenCalled();
  expect(executeAutomationCommand).not.toHaveBeenCalled();
});

it("drains painted frames while the bridge still and fallback screenshot are both pending", async () => {
  const { controller, captureNativeFrame, executeAutomationCommand, sendNativeCommand, decode } = await fixture();
  captureNativeFrame.mockImplementationOnce(() => new Promise(() => {}));
  const still = Promise.withResolvers<void>();
  decode.mockReturnValueOnce(still.promise);
  await controller.capture(1);
  await vi.advanceTimersByTimeAsync(1000);
  expect(await controller.capture(2)).toBeNull();
  await vi.advanceTimersByTimeAsync(250);
  captureNativeFrame.mockResolvedValue(streamFrame(Date.now()));
  expect(await controller.capture(3)).toMatchObject({ sequence: 3, capturedAt: Date.now() });
  expect(captureNativeFrame).toHaveBeenCalledTimes(2);
  expect(executeAutomationCommand).toHaveBeenCalledOnce();
  expect(sendNativeCommand).not.toHaveBeenCalled();
  still.resolve();
  await vi.advanceTimersByTimeAsync(66);
  expect(await controller.capture(4)).toBeNull();
});

it("bounds outstanding reads on an unresponsive Desktop and still sends input", async () => {
  const { controller, captureNativeFrame, executeAutomationCommand, sendNativeCommand } = await fixture();
  captureNativeFrame.mockImplementation(() => new Promise(() => {}));
  executeAutomationCommand.mockImplementation(() => new Promise(() => {}));
  for (let i = 1; i <= 40; i++) {
    expect(await controller.capture(i)).toBeNull();
    await vi.advanceTimersByTimeAsync(500);
  }
  expect(captureNativeFrame).toHaveBeenCalledTimes(2);
  expect(executeAutomationCommand).toHaveBeenCalledOnce();
  await controller.execute({ id: "input", operation: "input", input: {
    browserId: "browser", generation: controller.state()!.generation, kind: "type", text: "ok",
  } });
  expect(sendNativeCommand).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ method: "Input.insertText" }));
});

it("does not send an old cached frame to a returning viewer", async () => {
  const { controller, captureNativeFrame } = await fixture();
  const pending = Promise.withResolvers<ReturnType<typeof streamFrame>>();
  captureNativeFrame.mockReturnValueOnce(pending.promise);
  await controller.capture(1);
  pending.resolve(streamFrame(Date.now()));
  await vi.advanceTimersByTimeAsync(15_000);
  expect(await controller.capture(2)).toBeNull();
});

it("rejects captures and taps from before a top-level fragment navigation", async () => {
  const { controller, listeners, captureNativeFrame, sendNativeCommand } = await fixture();
  const before = controller.state()!.generation;
  const pending = Promise.withResolvers<ReturnType<typeof streamFrame>>();
  captureNativeFrame.mockReturnValueOnce(pending.promise);
  await controller.capture(1);
  listeners.get("did-navigate-in-page")!({ isMainFrame: false });
  expect(controller.state()?.generation).toBe(before);
  listeners.get("did-navigate-in-page")!({ isMainFrame: true });
  expect(controller.state()?.generation).toBe(before + 1);
  pending.resolve(streamFrame(Date.now() + 100));
  await vi.advanceTimersByTimeAsync(120);
  expect(await controller.capture(2)).toBeNull();
  await expect(controller.execute({ id: "stale", operation: "input",
    input: { browserId: "browser", generation: before, kind: "tap", x: 2, y: 5 },
  })).rejects.toThrow("Page changed");
  expect(sendNativeCommand).not.toHaveBeenCalled();
});

it("reports oversized fallback images and clears the error on stream recovery", async () => {
  const { controller, captureNativeFrame, canvas } = await fixture();
  canvas.toDataURL.mockReturnValueOnce("data:image/jpeg;base64," + "A".repeat(1_100_000));
  await controller.capture(1);
  await vi.advanceTimersByTimeAsync(1000);
  await controller.capture(2);
  await vi.advanceTimersByTimeAsync(66);
  await expect(controller.capture(3)).rejects.toThrow("size limit");
  await vi.advanceTimersByTimeAsync(66);
  captureNativeFrame.mockResolvedValue(streamFrame(Date.now()));
  expect(await controller.capture(4)).toMatchObject({ capturedAt: Date.now() });
});

it("sends the registered host with each native automation request", async () => {
  const { controller, executeAutomationCommand } = await fixture();
  await controller.execute({ id: "inspect", operation: "automation", input: { name: "snapshot" } });
  expect(executeAutomationCommand).toHaveBeenCalledExactlyOnceWith({
    type: "browser.automation.execute.request", requestId: "inspect", workspaceId: "workspace",
    command: { command: "snapshot", args: { browserId: "browser" } },
  }, { serverId: "host", uploadRoot: null });
});

it("broadcasts the same native guest on stock Paseo without a CDP bridge", async () => {
  const { controller, executeAutomationCommand, canvas, fillRect, drawImage, guest } = await fixture(false);
  expect(controller.state()?.cdp).toBe(false);
  expect(await controller.capture(1)).toMatchObject({
    browserId: "browser", data: "data:image/jpeg;base64,c3RvY2s=", width: 1280, height: 800,
  });
  expect(executeAutomationCommand).toHaveBeenCalledWith(expect.objectContaining({
    workspaceId: "workspace", command: { command: "screenshot", args: { browserId: "browser", fullPage: false } },
  }), { serverId: "host", uploadRoot: null });
  expect(fillRect).toHaveBeenCalledWith(0, 0, 1280, 800);
  expect(drawImage).toHaveBeenCalledWith(expect.anything(), 0, 0, 1280, 800);
  expect(canvas.toDataURL).toHaveBeenCalledWith("image/jpeg", 0.65);
  expect(guest.remove).not.toHaveBeenCalled();
  vi.setSystemTime(10_250);
  expect(await controller.capture(2)).toBeNull();
  vi.setSystemTime(10_300);
  expect(await controller.capture(3)).not.toBeNull();
  expect(executeAutomationCommand).toHaveBeenCalledTimes(2);
});

it("discards stock screenshots from a replaced page, a disposed guest or another browser", async () => {
  const { controller, listeners, executeAutomationCommand, decode } = await fixture(false);
  decode.mockImplementationOnce(async () => listeners.get("did-navigate")!());
  expect(await controller.capture(1)).toBeNull();
  vi.setSystemTime(10_400);
  executeAutomationCommand.mockResolvedValueOnce({ ok: true, result: {
    browserId: "other", mimeType: "image/png", dataBase64: "cG5n",
  } });
  await expect(controller.capture(2)).rejects.toThrow("invalid browser screenshot");
  vi.setSystemTime(10_700);
  decode.mockImplementationOnce(async () => controller.dispose());
  expect(await controller.capture(3)).toBeNull();
});

it("supports mobile taps, text and keys through the native guest without CDP", async () => {
  const { controller, guest } = await fixture(false);
  const input = async (values: Record<string, unknown>) => controller.execute({
    id: "input", operation: "input", input: {
      browserId: "browser", generation: controller.state()!.generation, ...values,
    },
  });
  await input({ kind: "tap", x: 123, y: 234 });
  expect(guest.sendInputEvent.mock.calls).toEqual([
    [{type:"mouseDown", x:123, y:234, button:"left", clickCount:1}],
    [{type:"mouseUp", x:123, y:234, button:"left", clickCount:1}],
  ]);
  await input({ kind: "type", text: "hello" });
  expect(guest.insertText).toHaveBeenCalledExactlyOnceWith("hello");
  await input({ kind: "key", key: "Enter" });
  expect(guest.sendInputEvent).toHaveBeenLastCalledWith({type:"keyUp", keyCode:"Enter"});
  await expect(input({kind:"tap", x:0, y:0, generation:-1})).rejects.toThrow("Page changed");
  await expect(input({kind:"tap", x:-1, y:0})).rejects.toThrow("Invalid input coordinates");
});

it.each([true, false])("moves the agent cursor without clicking and fences stale pages (CDP=%s)", async (bridge) => {
  const { controller, guest, sendNativeCommand } = await fixture(bridge);
  const executeJavaScript = vi.fn().mockResolvedValue(undefined);
  Object.assign(guest, { executeJavaScript });
  const input = { browserId: "browser", generation: controller.state()!.generation, x: 42, y: 75, action: "move" };
  await controller.execute({ id: "cursor", operation: "cursor", input });
  expect(executeJavaScript).toHaveBeenCalledWith(expect.stringContaining("__paseoAgentCursor"));
  if (bridge) expect(sendNativeCommand).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
    method: "Input.dispatchMouseEvent", params: { type: "mouseMoved", x: 42, y: 75, button: "none" },
  }));
  else expect(guest.sendInputEvent).toHaveBeenCalledExactlyOnceWith({ type: "mouseMove", x: 42, y: 75 });
  await expect(controller.execute({ id: "old", operation: "cursor", input: { ...input, generation: -1 } })).rejects.toThrow("Page changed");
  await expect(controller.execute({ id: "outside", operation: "cursor", input: { ...input, x: 99999 } })).rejects.toThrow("coordinates");
  expect(executeJavaScript).toHaveBeenCalledTimes(1);
});

it("keeps the latest cursor position without waiting for a paused page", async () => {
  const { controller, guest, sendNativeCommand } = await fixture();
  const overlay = Promise.withResolvers<void>();
  const executeJavaScript = vi.fn().mockReturnValue(overlay.promise);
  Object.assign(guest, { executeJavaScript });
  const input = { browserId: "browser", generation: controller.state()!.generation, x: 42, y: 75, action: "move" };
  await controller.execute({ id: "first", operation: "cursor", input });
  await controller.execute({ id: "second", operation: "cursor", input: { ...input, x: 100 } });
  await controller.execute({ id: "third", operation: "cursor", input: { ...input, x: 110 } });
  expect(sendNativeCommand).toHaveBeenCalledTimes(3);
  expect(executeJavaScript).toHaveBeenCalledTimes(1);
  overlay.resolve();
  await vi.advanceTimersByTimeAsync(0);
  expect(executeJavaScript).toHaveBeenCalledTimes(2);
  expect(executeJavaScript).toHaveBeenLastCalledWith(expect.stringContaining("translate3d(110px, 75px, 0)"));
});

it("discards queued cursor positions when the page changes", async () => {
  const { controller, guest, listeners } = await fixture();
  const overlay = Promise.withResolvers<void>();
  const executeJavaScript = vi.fn().mockReturnValue(overlay.promise);
  Object.assign(guest, { executeJavaScript });
  const input = { browserId: "browser", generation: controller.state()!.generation, x: 42, y: 75, action: "move" };
  await controller.execute({ id: "first", operation: "cursor", input });
  await controller.execute({ id: "second", operation: "cursor", input: { ...input, x: 100 } });
  listeners.get("did-navigate")!();
  overlay.resolve();
  await vi.advanceTimersByTimeAsync(0);
  expect(executeJavaScript).toHaveBeenCalledTimes(1);
});

it.each(["open", "navigate"])("normalizes address-bar URLs before native %s", async (operation) => {
  const { controller, guest } = await fixture();
  for (const [input, expected] of [
    ["vk.ru", "https://vk.ru/"],
    ["  vk.ru/feed?q=test#news  ", "https://vk.ru/feed?q=test#news"],
    ["localhost:3000/path", "https://localhost:3000/path"],
    ["http://localhost:3000/path", "http://localhost:3000/path"],
    ["https://example.com/", "https://example.com/"],
    ["about:blank", "about:blank"],
  ]) {
    await controller.execute({ id: "navigation", operation, input: { url: input } });
    expect(guest.loadURL).toHaveBeenLastCalledWith(expected);
  }
  expect(guest.loadURL).toHaveBeenCalledTimes(6);
  for (const url of ["", "https://", "not a website", "javascript:alert(1)", "file:///etc/passwd"]) {
    await expect(controller.execute({ id: "invalid", operation, input: { url } })).rejects.toThrow(/HTTP|HTTPS/);
  }
  expect(guest.loadURL).toHaveBeenCalledTimes(6);
});
