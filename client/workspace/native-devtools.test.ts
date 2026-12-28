import { afterEach, expect, it, vi } from "vitest";

vi.mock("react-native", () => ({ Platform: { OS: "web" } }));
import { mountNativeGuest } from "./web";

afterEach(() => vi.unstubAllGlobals());

function fixture() {
  const listeners = new Map<string, () => void>();
  const openDevTools = vi.fn();
  const guest = {
    style: {},
    setAttribute: vi.fn(),
    addEventListener: (name: string, listener: () => void) => listeners.set(name, listener),
    getWebContentsId: () => 42,
    getBoundingClientRect: () => ({ width: 800, height: 600 }),
    openDevTools,
    remove: vi.fn(),
  };
  const browser = {
    profilePartition: "persist:paseo-profile-work",
    registerAttachedBrowser: vi.fn().mockResolvedValue({}),
    unregisterWorkspaceBrowser: vi.fn().mockResolvedValue({}),
    executeAutomationCommand: vi.fn().mockResolvedValue({ ok: true, result: { tabs: [] } }),
  };
  vi.stubGlobal("paseoDesktop", { browser });
  const controller = mountNativeGuest({
    ownerDocument: { createElement: () => guest, body: { appendChild: vi.fn() } },
    getBoundingClientRect: () => ({ left: 0, top: 0, width: 800, height: 600 }),
  }, { serverId: "host", workspaceId: "workspace" }, "browser")!;
  return { browser, guest, controller, domReady: () => listeners.get("dom-ready")!() };
}

it("registers the webview's original partition before making the guest ready", async () => {
  const { browser, guest, controller, domReady } = fixture();
  const partition = browser.profilePartition;
  expect(guest.setAttribute).toHaveBeenCalledWith("partition", partition);
  browser.profilePartition = "persist:paseo-browser";
  domReady();
  expect(controller.state()).toBeNull();
  await Promise.resolve();
  expect(browser.registerAttachedBrowser).toHaveBeenCalledExactlyOnceWith({
    partition, serverId: "host",
    browserId: "browser", workspaceId: "workspace", webContentsId: 42,
  });
  expect(controller.state()).toMatchObject({ browserId: "browser", url: "about:blank" });
  controller.dispose();
});

it("keeps a registration failure until the guest registers successfully", async () => {
  const { browser, controller, domReady } = fixture();
  browser.registerAttachedBrowser.mockRejectedValueOnce(Error("Invalid attached browser registration"));
  domReady();
  await Promise.resolve();
  expect(controller.state()).toBeNull();
  expect(controller.registrationError).toContain("Invalid attached browser registration");
  domReady();
  await Promise.resolve();
  expect(controller.registrationError).toBeNull();
  expect(controller.state()).toMatchObject({ browserId: "browser" });
  controller.dispose();
});

it("opens real guest DevTools detached only while the guest is ready and alive", async () => {
  const { controller, domReady, guest } = fixture();
  expect(() => controller.openDevTools()).toThrow("not ready");
  domReady();
  await Promise.resolve();
  controller.openDevTools();
  expect(guest.openDevTools).toHaveBeenCalledExactlyOnceWith({ mode: "detach", activate: true });
  controller.dispose();
  expect(() => controller.openDevTools()).toThrow("not ready");
});
