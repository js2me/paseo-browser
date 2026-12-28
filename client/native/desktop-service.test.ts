import { afterEach, expect, it, vi } from "vitest";

const { guests } = vi.hoisted(() => ({ guests: [] as any[] }));
vi.mock("../workspace/web", () => ({
  nativeDesktopBrowserApi: () => ({}),
  isLocalNativeBrowserHost: async (id: string) => id === "host",
  createNativeBrowserId: () => `guest-${guests.length}`,
  mountNativeGuest: () => {
    const guest = {
      state: () => ({ browserId: `guest-${guests.indexOf(guest)}`, url: "about:blank" }),
      inputEnabled: vi.fn(), present: vi.fn(), dispose: vi.fn(), openDevTools: vi.fn(),
      capture: vi.fn().mockResolvedValue(null),
    };
    guests.push(guest);
    return guest;
  },
}));
import { NativeDesktopService } from "./desktop-service";

const panel = { current: { getBoundingClientRect: () => ({ width: 800, height: 600 }) } };
const scope = { serverId: "host", workspaceId: "workspace" };
const paseo = { hosts: { list: async () => ({ self: { serverId: scope.serverId } }) } } as any;

afterEach(() => { vi.useRealTimers(); guests.length = 0; });

it("keeps the selected guest's registration error in the panel and relay until recovery", async () => {
  vi.useFakeTimers();
  const rpc = vi.fn(async (_contract: unknown, _input: any) =>
    ({ accepted: true, controller: null, streaming: false, commands: [] }));
  const service = new NativeDesktopService({ paseo, rpc: rpc as any });
  const listener = vi.fn();
  service.attach(scope, panel, "about:blank", listener);
  const guest = guests[0];
  const ready = guest.state;
  const error = "Invalid attached browser registration";
  guest.state = () => null;
  guest.registrationError = error;
  await vi.advanceTimersByTimeAsync(450);
  expect(listener.mock.lastCall![0]).toMatchObject({ state: null, error });
  expect(rpc.mock.lastCall![1]).toMatchObject({ state: null, error });
  guest.registrationError = null;
  guest.state = ready;
  await vi.advanceTimersByTimeAsync(150);
  expect(listener.mock.lastCall![0]).toMatchObject({ state: ready(), error: null });
  expect(rpc.mock.lastCall![1]).toMatchObject({ state: ready(), error: null });
  service.dispose();
});

it("mirrors an already hosted workspace without creating a local guest", async () => {
  vi.useFakeTimers();
  const rpc = vi.fn(async () => ({ workspaceIds: ["workspace"], requestedWorkspaceIds: [] }));
  const service = new NativeDesktopService({ paseo, rpc: rpc as any });
  const listener = vi.fn();
  const detach = service.attachPanel(scope, panel, "https://example.test/", listener);
  await vi.advanceTimersByTimeAsync(0);
  expect(guests).toHaveLength(0);
  expect(listener).toHaveBeenCalledWith({ remote: true, state: null, controller: null, error: null });
  detach();
  service.dispose();
});

it("hands a rejected desktop panel off to the mirror without publishing its local guest", async () => {
  vi.useFakeTimers();
  const rpc = vi.fn(async () => ({ accepted: false, controller: null, streaming: false, commands: [] }));
  const service = new NativeDesktopService({ paseo, rpc: rpc as any });
  const listener = vi.fn();
  const detach = service.attach(scope, panel, "about:blank", listener);
  await vi.advanceTimersByTimeAsync(0);
  expect(listener).toHaveBeenLastCalledWith({ remote: true, state: null, controller: null, error: null });
  expect(guests[0].dispose).toHaveBeenCalledTimes(1);
  expect(() => service.openDevTools("workspace")).toThrow("not ready");
  detach();
  await vi.advanceTimersByTimeAsync(1000);
  expect(rpc).toHaveBeenCalledTimes(1);
  service.dispose();
});

it("presents the same guest in the visible panel across retained chat switches", async () => {
  vi.useFakeTimers();
  const rpc = vi.fn(async () => ({ accepted: true, controller: null, streaming: false, commands: [] }));
  const service = new NativeDesktopService({ paseo, rpc: rpc as any });
  let firstVisible = true;
  const first = { current: { getBoundingClientRect: () => ({ width: firstVisible ? 800 : 0, height: 600 }) } };
  const second = { current: {
    getBoundingClientRect: () => ({ width: 800, height: 600 }),
    checkVisibility: () => !firstVisible,
  } };
  service.attach(scope, first, "about:blank", () => {});
  const detachSecond = service.attach(scope, second, "about:blank", () => {});
  const guest = guests[0];
  expect(guest.present).toHaveBeenLastCalledWith(first.current);

  firstVisible = false;
  await vi.advanceTimersByTimeAsync(150);
  expect(guest.present).toHaveBeenLastCalledWith(second.current);

  firstVisible = true;
  detachSecond();
  expect(guest.present).toHaveBeenLastCalledWith(first.current);
  const replacement = { getBoundingClientRect: () => ({ width: 900, height: 600 }) };
  first.current = replacement;
  await vi.advanceTimersByTimeAsync(150);
  expect(guest.present).toHaveBeenLastCalledWith(replacement);
  expect(guests).toHaveLength(1);
  service.dispose();
});

it("samples each tab once per heartbeat and updates the panel only when its state changes", async () => {
  vi.useFakeTimers();
  const commands: any[] = [];
  const rpc = vi.fn(async () => ({
    accepted: true, controller: null, streaming: true, commands: commands.splice(0),
  }));
  const service = new NativeDesktopService({ paseo, rpc: rpc as any });
  const listener = vi.fn();
  service.attach(scope, panel, "about:blank", listener);
  commands.push({ id: "new", operation: "tabs.create", input: {} });
  await vi.advanceTimersByTimeAsync(200);
  const first = vi.spyOn(guests[0], "state");
  const second = vi.spyOn(guests[1], "state");
  listener.mockClear();
  rpc.mockClear();
  await vi.advanceTimersByTimeAsync(660);
  expect(rpc).toHaveBeenCalledTimes(10);
  expect(first).toHaveBeenCalledTimes(10);
  expect(second).toHaveBeenCalledTimes(10);
  expect(listener).not.toHaveBeenCalled();
  first.mockReturnValue({ browserId: "guest-0", url: "https://example.test/", title: "Signed in" });
  await vi.advanceTimersByTimeAsync(132);
  expect(listener).toHaveBeenCalledOnce();
  expect(listener.mock.calls[0][0].state.tabs[0].title).toBe("Signed in");
  second.mockReturnValue({ browserId: "guest-1", url: "about:blank", canGoBack: true });
  await vi.advanceTimersByTimeAsync(66);
  expect(listener).toHaveBeenCalledTimes(2);
  expect(listener.mock.calls[1][0].state.canGoBack).toBe(true);
  service.dispose();
});

it("identifies an unready selected tab so the agent can switch back", async () => {
  vi.useFakeTimers();
  const commands: any[] = [];
  const results: any[] = [];
  const rpc = vi.fn(async (_contract, input) => {
    results.push(...input.results);
    return { accepted: true, controller: null, streaming: true, commands: commands.splice(0) };
  });
  const service = new NativeDesktopService({ paseo, rpc: rpc as any });
  service.attach(scope, panel, "about:blank", () => {});
  commands.push({ id: "new", operation: "tabs.create", input: {} });
  await vi.advanceTimersByTimeAsync(66);
  guests[1].state = () => null;
  commands.push({ id: "list", operation: "tabs.list", input: {} });
  await vi.advanceTimersByTimeAsync(132);
  expect(results.find(({ id }) => id === "list").result).toMatchObject({
    selected: "guest-1", tabs: [{ browserId: "guest-0" }, { browserId: "guest-1" }],
  });
  service.dispose();
});

it("never uploads to the replacement tab after an asynchronous workspace lookup", async () => {
  vi.useFakeTimers();
  const lookup = Promise.withResolvers<{ workspaceDirectory: string }>();
  const commands: any[] = [];
  const results: any[] = [];
  const rpc = vi.fn(async (_contract, input) => {
    results.push(...input.results);
    return { accepted: true, controller: null, streaming: true, commands: commands.splice(0) };
  });
  const service = new NativeDesktopService({
    paseo: { ...paseo, workspaces: { ref: () => ({ refresh: () => lookup.promise }) } },
    rpc: rpc as any,
  });
  service.attach(scope, panel, "about:blank", () => {});
  commands.push({ id: "file", operation: "automation", input: { name: "upload" } });
  await vi.advanceTimersByTimeAsync(66);
  commands.push({ id: "new", operation: "tabs.create", input: {} });
  await vi.advanceTimersByTimeAsync(66);
  guests[1].execute = vi.fn().mockResolvedValue({});
  lookup.resolve({ workspaceDirectory: "/example" });
  await vi.advanceTimersByTimeAsync(132);
  expect(guests[1].execute).not.toHaveBeenCalled();
  expect(results.find(({ id }) => id === "file").error).toMatch(/tab changed/i);
  service.dispose();
});

it("opens DevTools on the selected tab without requiring exclusive control", async () => {
  vi.useFakeTimers();
  let controller: string | null = null;
  let commands: any[] = [];
  const service = new NativeDesktopService({ paseo, rpc: vi.fn(async () => {
    const next = commands; commands = [];
    return { accepted: true, controller, streaming: false, commands: next };
  }) as any });
  expect(() => service.openDevTools("workspace")).toThrow("not ready");
  service.attach(scope, panel, "about:blank", () => {});
  await vi.advanceTimersByTimeAsync(0);
  service.openDevTools("workspace");
  expect(guests[0].openDevTools).toHaveBeenCalledTimes(1);
  commands = [{ id: "create", operation: "tabs.create", input: {} }];
  await vi.advanceTimersByTimeAsync(150);
  service.openDevTools("workspace");
  expect(guests[1].openDevTools).toHaveBeenCalledTimes(1);
  expect(guests[0].openDevTools).toHaveBeenCalledTimes(1);
  controller = "other-agent";
  await vi.advanceTimersByTimeAsync(150);
  service.openDevTools("workspace");
  expect(guests[1].openDevTools).toHaveBeenCalledTimes(2);
  expect(guests[0].openDevTools).toHaveBeenCalledTimes(1);
  service.dispose();
  expect(() => service.openDevTools("workspace")).toThrow("not ready");
});


it("starts and parks a remotely requested workspace without mounting a panel", async () => {
  vi.useFakeTimers();
  const rpc = vi.fn(async (contract: {name: string}) => contract.name === "native.presence"
    ? { workspaceIds: [], requestedWorkspaceIds: ["remote-workspace"] }
    : { accepted: true, controller: null, streaming: true, commands: [] });
  const service = new NativeDesktopService({ paseo, rpc: rpc as any });
  service.start(); service.start();
  await vi.advanceTimersByTimeAsync(0);
  expect(guests).toHaveLength(1);
  expect(guests[0].present).toHaveBeenCalledWith(null);
  await vi.advanceTimersByTimeAsync(2100);
  expect(guests).toHaveLength(1);
  service.dispose();
  const calls = rpc.mock.calls.length;
  await vi.advanceTimersByTimeAsync(3000);
  expect(rpc).toHaveBeenCalledTimes(calls);
});

it.each([true, false])("keeps commands and heartbeats running while capture stalls (CDP: %s)", async (cdp) => {
  vi.useFakeTimers();
  let commands: any[] = [];
  const rpc = vi.fn(async () => {
    const next = commands; commands = [];
    return { accepted: true, controller: null, streaming: true, commands: next };
  });
  const service = new NativeDesktopService({ paseo, rpc: rpc as any });
  service.attach(scope, panel, "about:blank", () => {});
  const guest = guests[0];
  guest.state = () => ({ browserId: "guest-0", cdp });
  guest.capture = vi.fn(() => new Promise(() => {}));
  guest.execute = vi.fn().mockResolvedValue({ opened: true });
  await vi.advanceTimersByTimeAsync(150);
  commands = [{ id: "open", operation: "navigate", input: {url:"https://example.com"} }];
  await vi.advanceTimersByTimeAsync(6000);
  expect(guest.execute).toHaveBeenCalledWith(expect.objectContaining({ id: "open" }));
  expect(rpc.mock.calls.length).toBeGreaterThan(20);
  expect(guest.capture).toHaveBeenCalledTimes(1);
  service.dispose();
});

it("recovers the mirror on tab switch even if capture on the previous tab never finished", async () => {
  vi.useFakeTimers();
  const commands: any[] = [];
  const rpc = vi.fn(async (_contract: unknown, _input: any) => ({
    accepted: true, controller: null, streaming: true, commands: commands.splice(0),
  }));
  const service = new NativeDesktopService({ paseo, rpc: rpc as any });
  service.attach(scope, panel, "about:blank", () => {});
  const first = guests[0];
  first.state = () => ({ browserId: "guest-0", url: "https://first.test/", generation: 1 });
  const blocked = Promise.withResolvers<never>();
  first.capture.mockReturnValue(blocked.promise);
  await vi.advanceTimersByTimeAsync(6500);
  const lastExchange = () => rpc.mock.calls.at(-1)![1];
  expect(lastExchange().error).toContain("has not sent a frame");
  commands.push({ id: "new", operation: "tabs.create", input: {} });
  await vi.advanceTimersByTimeAsync(66);
  const second = guests[1];
  second.state = () => ({ browserId: "guest-1", url: "https://second.test/", generation: 1 });
  second.capture.mockImplementation(async (sequence: number) => ({ browserId: "guest-1", generation: 1, sequence }));
  await vi.advanceTimersByTimeAsync(150);
  expect(lastExchange().frame.browserId).toBe("guest-1");
  expect(first.capture).toHaveBeenCalledOnce();
  blocked.reject(Error("old tab"));
  await vi.advanceTimersByTimeAsync(66);
  expect(lastExchange().error).toBeNull();
  service.dispose();
});

it("only the daemon's Desktop starts a guest even when a remote Desktop polls first", async () => {
  vi.useFakeTimers();
  const rpc = vi.fn(async (contract: {name: string}) => contract.name === "native.presence"
    ? { workspaceIds: [], requestedWorkspaceIds: ["workspace"] }
    : { accepted: true, controller: null, streaming: false, commands: [] });
  const remote = new NativeDesktopService({ paseo: {
    hosts: { list: async () => ({ self: { serverId: "other" } }) },
  } as any, rpc: rpc as any });
  const local = new NativeDesktopService({ paseo, rpc: rpc as any });
  const mirror = vi.fn();
  remote.start();
  remote.attachPanel({ ...scope, serverId: "other" }, panel, "about:blank", mirror);
  await vi.advanceTimersByTimeAsync(1500);
  expect(guests).toHaveLength(0);
  expect(mirror).toHaveBeenCalledWith(expect.objectContaining({ remote: true }));
  local.start();
  await vi.advanceTimersByTimeAsync(0);
  local.attachPanel(scope, panel, "about:blank", () => {});
  expect(guests).toHaveLength(1);
  expect(guests[0].present).toHaveBeenLastCalledWith(panel.current);
  remote.dispose();
  local.dispose();
});
