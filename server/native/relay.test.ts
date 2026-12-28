import { mcpTimeoutMs, PANEL_ACTION_TIMEOUT_MS } from "../../shared/native/timeouts";
import { nativeActionRpc } from "../../shared/native/contracts";
import { afterEach, expect, it, vi } from "vitest";
import { NativeRelay } from "./relay";
const relays: NativeRelay[] = [];
afterEach(async () => {
  await Promise.all(relays.splice(0).map((relay) => relay.close()));
  vi.useRealTimers();
});
const state = {
  browserId: "native-one",
  url: "https://example.test/",
  title: "Shared native page",
  width: 1280,
  height: 800,
  generation: 1,
  canGoBack: false,
  canGoForward: false,
  cdp: true,
};
const desktop = "desktop-owner-123456";
const phone = "phone-viewer-123456";
function fixture(now?: () => number) {
  const relay = new NativeRelay(now);
  relays.push(relay);
  return relay;
}
function exchange(
  relay: NativeRelay,
  results: Array<{ id: string; result?: unknown; error?: string }> = [],
) {
  return relay.exchange({
    clientId: desktop,
    workspaceId: "workspace",
    state,
    frame: null,
    results,
  });
}
it("broadcasts the exact registered native guest and requests capture only while a viewer is watching", () => {
  const relay = fixture(() => 1000);
  expect(exchange(relay).streaming).toBe(false);
  expect(relay.watch("workspace", phone, 0).state).toEqual(state);
  const frame = {
    sequence: 1,
    capturedAt: 1000,
    data: "data:image/jpeg;base64,/9j/",
    width: 1280,
    height: 800,
    generation: 1,
    browserId: "native-one",
  };
  expect(
    relay.exchange({ clientId: desktop, workspaceId: "workspace", state, frame, results: [] })
      .streaming,
  ).toBe(true);
  expect(relay.watch("workspace", phone, 0).frame).toEqual(frame);
  expect(relay.watch("workspace", phone, 1).frame).toBeNull();
  const other = relay.exchange({
    clientId: "other-desktop-123456",
    workspaceId: "workspace",
    state: { ...state, browserId: "independent" },
    frame: null,
    results: [],
  });
  expect(other.accepted).toBe(false);
  expect(relay.watch("workspace", phone, 0).state?.browserId).toBe("native-one");
});
it("orders agent and human commands without acquiring or transferring control", async () => {
  const relay = fixture();
  exchange(relay);
  const first = relay.command("workspace", "agent", "evaluate", { expression: "1" });
  const human = relay.command("workspace", phone, "navigate", { url: "https://example.test" });
  const last = relay.command("workspace", "agent", "evaluate", { expression: "2" });
  const command = exchange(relay).commands[0];
  expect(command.input).toEqual({ expression: "1" });
  expect(exchange(relay).commands).toEqual([]);
  const second = exchange(relay, [{ id: command.id, result: 1 }]).commands[0];
  expect(await first).toBe(1);
  expect(second.operation).toBe("navigate");
  const third = exchange(relay, [{ id: second.id, result: {} }]).commands[0];
  await human;
  expect(third.input).toEqual({ expression: "2" });
  exchange(relay, [{ id: third.id, result: 2 }]);
  expect(await last).toBe(2);
});
it("binds a short cursor call to the page selected when the command is queued", async () => {
  const relay = fixture();
  await expect(relay.command("workspace", "agent", "cursor", { x: 10, y: 20 }))
    .rejects.toThrow("No native page is ready");
  exchange(relay);
  const cursor = relay.command("workspace", "agent", "cursor", { ref: "@e1", action: "click" });
  const command = relay.exchange({
    clientId: desktop, workspaceId: "workspace", state: { ...state, generation: 2 },
    frame: null, results: [],
  }).commands[0];
  expect(command.input).toEqual({
    ref: "@e1", action: "click", browserId: state.browserId, generation: state.generation,
  });
  exchange(relay, [{ id: command.id, result: {} }]);
  await cursor;
});
it("invalidates a lost desktop and never replays a published mutation on another desktop", async () => {
  let now = 1000;
  const relay = fixture(() => now);
  exchange(relay);
  await relay.control("workspace", "agent", false, "acquire");
  const result = relay.command("workspace", "agent", "evaluate", {}).then(
    () => null,
    (error) => error.message,
  );
  expect(exchange(relay).commands).toHaveLength(1);
  now += 5001;
  expect(relay.watch("workspace", phone, 0).connected).toBe(false);
  expect(await result).toMatch(/may have completed/);
  expect(exchange(relay).commands).toEqual([]);
});

it("reopens a local Desktop only for an explicit undispatched site opening", async () => {
  vi.useFakeTimers();
  const wake=vi.fn().mockResolvedValue(true);
  const relay=new NativeRelay(Date.now,wake);relays.push(relay);
  await relay.command("workspace","agent","status");
  await vi.advanceTimersByTimeAsync(3000);
  expect(wake).not.toHaveBeenCalled();
  const opening=relay.command("workspace","agent","open",{url:"https://example.test/"});
  await vi.advanceTimersByTimeAsync(1999);expect(wake).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);expect(wake).toHaveBeenCalledOnce();
  const command=exchange(relay).commands[0];
  expect(command.operation).toBe("open");
  expect(exchange(relay).commands).toEqual([]);
  exchange(relay,[{id:command.id,result:{opened:true}}]);await opening;
});

it("does not launch a GUI for mobile presence or while a connected Desktop cold-starts a tab", async () => {
  vi.useFakeTimers();
  const wake=vi.fn().mockResolvedValue(true);
  const relay=new NativeRelay(()=>1000,wake);relays.push(relay);
  relay.watch("workspace",phone,0);relay.presence();
  await vi.advanceTimersByTimeAsync(3000);expect(wake).not.toHaveBeenCalled();
  exchange(relay);
  const opening=relay.command("workspace","agent","open",{url:"https://example.test/"});
  await vi.advanceTimersByTimeAsync(2500);expect(wake).not.toHaveBeenCalled();
  const command=exchange(relay).commands[0];
  exchange(relay,[{id:command.id,result:{opened:true}}]);await opening;
  await vi.advanceTimersByTimeAsync(4000);expect(wake).not.toHaveBeenCalled();
});

it("waits for a closed Desktop's last heartbeat to expire before reopening it", async () => {
  vi.useFakeTimers();
  const wake=vi.fn().mockResolvedValue(true);
  const relay=new NativeRelay(Date.now,wake);relays.push(relay);
  exchange(relay);
  const opening=relay.command("workspace","agent","open",{url:"https://example.test/"});
  await vi.advanceTimersByTimeAsync(5000);expect(wake).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1000);expect(wake).toHaveBeenCalledOnce();
  const command=exchange(relay).commands[0];
  expect(command.operation).toBe("open");
  expect(exchange(relay).commands).toEqual([]);
  exchange(relay,[{id:command.id,result:{opened:true}}]);
  expect(await opening).toEqual({opened:true});
});
it("scopes HTTP credentials to their agent and workspace and refuses unauthenticated requests", async () => {
  const relay = fixture();
  await relay.listen();
  exchange(relay);
  const ticket = relay.ticket("workspace", "agent");
  expect((await fetch(ticket.url, { method: "POST", body: "{}" })).status).toBe(401);
  const reply = await fetch(ticket.url, {
    method: "POST",
    headers: { Authorization: `Bearer ${ticket.token}` },
    body: JSON.stringify({ operation: "status" }),
  });
  expect(await reply.json()).toEqual({ result: { state, connected: true, controller: null } });
  const other = relay.ticket("other-workspace", "other-agent");
  const result = await fetch(other.url, {
    method: "POST",
    headers: { Authorization: `Bearer ${other.token}` },
    body: JSON.stringify({ operation: "status" }),
  });
  expect(await result.json()).toEqual({
    result: { state: null, connected: false, controller: null },
  });
});

it("waits for the native guest to be ready before dispatching the first navigation", async () => {
  const relay = fixture();
  const pending = relay.command("workspace", "agent", "open", { url: "https://example.test/" });
  expect(
    relay.exchange({
      clientId: desktop,
      workspaceId: "workspace",
      state: null,
      frame: null,
      results: [],
    }).commands,
  ).toEqual([]);
  const command = exchange(relay).commands[0];
  expect(command.operation).toBe("open");
  exchange(relay, [{ id: command.id, result: { opened: true } }]);
  expect(await pending).toEqual({ opened: true });
});

it("reports rejected registration to queued commands and status while keeping tab recovery available", async () => {
  const relay = fixture();
  const error = "Invalid attached browser registration";
  const opening = relay.command("workspace", "agent", "open", { url: state.url });
  const tabs = relay.command("workspace", "agent", "tabs.list");
  const reply = relay.exchange({
    clientId: desktop, workspaceId: "workspace", state: null, frame: null, results: [], error,
  });
  expect(reply.commands.map(command => command.operation)).toEqual(["tabs.list"]);
  await expect(opening).rejects.toThrow(error);
  expect(await relay.command("workspace", "agent", "status")).toMatchObject({
    connected: true, state: null, error,
  });
  expect(relay.watch("workspace", phone, 0).error).toBe(error);
  expect(exchange(relay, [{ id: reply.commands[0].id, result: { tabs: [] } }]).commands).toEqual([]);
  await tabs;
  expect(await relay.command("workspace", "agent", "status")).not.toHaveProperty("error");
});

it("still sends commands to a registered tab when frame capture fails", async () => {
  const relay = fixture();
  const opening = relay.command("workspace", "agent", "open", { url: state.url });
  const reply = relay.exchange({
    clientId: desktop, workspaceId: "workspace", state, frame: null, results: [], error: "Capture failed",
  });
  expect(reply.commands[0].operation).toBe("open");
  exchange(relay, [{ id: reply.commands[0].id, result: state }]);
  expect(await opening).toEqual(state);
});

it("lets agents inspect and leave a tab which never became ready", async () => {
  const relay = fixture();
  const waiting = (results: Array<{ id: string; result: unknown }> = []) => relay.exchange({
    clientId: desktop, workspaceId: "workspace", state: null, frame: null, results,
  });
  waiting();
  expect(await relay.command("workspace", "agent", "status")).toMatchObject({
    connected: true, state: null, error: expect.stringMatching(/not ready/),
  });
  const stale = relay.command("workspace", "agent", "open", { url: state.url })
    .catch((error: Error) => error.message);
  const tabs = relay.command("workspace", "agent", "tabs.list");
  const list = waiting().commands[0];
  expect(list.operation).toBe("tabs.list");
  const select = relay.command("workspace", "agent", "tabs.select", { tabId: state.browserId });
  const recover = waiting([{ id: list.id, result: { tabs: [] } }]).commands[0];
  expect(await tabs).toEqual({ tabs: [] });
  expect(recover.operation).toBe("tabs.select");
  expect(await stale).toMatch(/not sent/);
  expect(exchange(relay, [{ id: recover.id, result: {} }]).commands).toEqual([]);
  await select;
});

it("waits for an active command, then lets a user close the stalled tab and release the workspace", async () => {
  vi.useFakeTimers();
  const relay = fixture(() => 1000);
  exchange(relay);
  const opening = relay.command("workspace", "agent", "open", { url: state.url })
    .catch((error: Error) => error.message);
  const original = exchange(relay).commands[0];
  await vi.advanceTimersByTimeAsync(30_000);
  const close = relay.action({ workspaceId: "workspace", viewerId: phone, operation: "tabs.close", input: {} });
  expect(exchange(relay).commands).toEqual([]);
  await vi.advanceTimersByTimeAsync(5_000);
  expect(await opening).toContain("timed out");
  const closing = exchange(relay).commands[0];
  expect(closing.operation).toBe("tabs.close");
  const replacement = { ...state, browserId: "other" };
  relay.exchange({
    clientId: desktop, workspaceId: "workspace", state: { ...replacement, tabs: [replacement] },
    frame: null, results: [{ id: closing.id, result: { closed: true } }],
  });
  expect(await close).toEqual({ result: { closed: true } });
  expect(relay.release("workspace", desktop)).toEqual({ released: true });
  expect(exchange(relay, [{ id: original.id, result: { opened: true } }]).commands).toEqual([]);
});

it("keeps an unconfirmed command on its own tab and never retargets skipped work", async () => {
  vi.useFakeTimers();
  const relay = fixture(() => 1000);
  exchange(relay);
  const scroll = relay.command("workspace", "agent", "automation", { name: "scroll" })
    .catch((error: Error) => error.message);
  const blocked = exchange(relay).commands[0];
  const tabs = relay.command("workspace", phone, "tabs.list");
  const list = exchange(relay).commands[0];
  expect(list.operation).toBe("tabs.list");
  exchange(relay, [{ id: list.id, result: { tabs: [state] } }]);
  await tabs;
  await vi.advanceTimersByTimeAsync(35_000);
  expect(await scroll).toContain("timed out");
  expect(await relay.command("workspace", "agent", "status")).toMatchObject({
    connected: true, error: expect.stringMatching(/timed out/),
  });
  const old = relay.command("workspace", "agent", "evaluate", { expression: "old()" })
    .catch((error: Error) => error.message);
  const open = relay.command("workspace", phone, "tabs.create", {});
  const create = exchange(relay).commands[0];
  expect(create.operation).toBe("tabs.create");
  expect(await old).toMatch(/not sent/);
  const second = { ...state, browserId: "second" };
  const onSecond = (results: Array<{ id: string; result: unknown }> = []) => relay.exchange({
    clientId: desktop, workspaceId: "workspace", state: second, frame: null, results,
  });
  onSecond([{ id: create.id, result: { tabId: second.browserId } }]);
  await open;
  const fresh = relay.command("workspace", "agent", "evaluate", { expression: "fresh()" });
  const next = onSecond().commands[0];
  expect(next.input).toEqual({ expression: "fresh()" });
  onSecond([{ id: next.id, result: 42 }]);
  expect(await fresh).toBe(42);
  const returning = relay.command("workspace", "agent", "tabs.select", { tabId: state.browserId });
  const select = onSecond().commands[0];
  exchange(relay, [{ id: select.id, result: {} }]);
  await returning;
  const pending = relay.command("workspace", "agent", "reload");
  expect(exchange(relay).commands).toEqual([]);
  const reload = exchange(relay, [{ id: blocked.id, result: {} }]).commands[0];
  expect(reload.operation).toBe("reload");
  exchange(relay, [{ id: reload.id, result: {} }]);
  await pending;
});

it('uses host receipt time for remote desktop frames instead of assuming synchronized machine clocks',()=>{
 const relay=fixture(()=>1_000_000);exchange(relay);
 const frame={sequence:1,capturedAt:100,data:'data:image/jpeg;base64,/9j/',width:1280,height:800,generation:1,browserId:'native-one'};
 relay.exchange({clientId:desktop,workspaceId:'workspace',state,frame,results:[]});
 expect(relay.watch('workspace',phone,0).frame).toEqual(frame);
});

it('does not renew frame freshness from desktop heartbeats or rejected frame replays', () => {
  let now = 10_000;
  const relay = fixture(() => now);
  const frame = { sequence: 1, capturedAt: now, data: 'data:image/jpeg;base64,/9j/', width: 1280, height: 800, generation: 1, browserId: 'native-one' };
  relay.exchange({ clientId: desktop, workspaceId: 'workspace', state, frame, results: [] });
  now += 1600;
  exchange(relay);
  expect(relay.watch('workspace', phone, 0).frame).toBeNull();
  relay.exchange({ clientId: desktop, workspaceId: 'workspace', state, frame, results: [] });
  expect(relay.watch('workspace', phone, 0).frame).toBeNull();
  relay.exchange({ clientId: desktop, workspaceId: 'workspace', state, frame: { ...frame, sequence: 2 }, results: [] });
  expect(relay.watch('workspace', phone, 0).frame?.sequence).toBe(2);
});


it('announces mobile viewer demand before a desktop browser exists', () => {
  let now = 10_000;
  const relay = fixture(() => now);
  relay.watch('phone-only-workspace', phone, 0);
  expect(relay.presence()).toEqual({ workspaceIds: [], requestedWorkspaceIds: ['phone-only-workspace'] });
  now += 3000;
  expect(relay.presence().requestedWorkspaceIds).toEqual([]);
});

it("allows event reads and dialog replies while an earlier command waits, retaining ordinary action ordering", async () => {
  const relay = fixture();
  exchange(relay);
  await relay.control("workspace", "agent", false, "acquire");
  const evaluating = relay.command("workspace", "agent", "cdp_send", { method: "Runtime.evaluate" });
  const evaluation = exchange(relay).commands[0];
  const navigating = relay.command("workspace", "agent", "navigate", {});
  const reading = relay.command("workspace", "agent", "cdp_events", {});
  const events = exchange(relay).commands[0];
  expect(events.operation).toBe("cdp_events");
  exchange(relay, [{ id: events.id, result: { events: [] } }]);
  await reading;
  const inspecting = relay.command("workspace", "agent", "cdp_send", { method: "Debugger.evaluateOnCallFrame", params: { callFrameId: "frame", expression: "local" } });
  const inspection = exchange(relay).commands[0];
  expect(inspection.input.method).toBe("Debugger.evaluateOnCallFrame");
  exchange(relay, [{ id: inspection.id, result: { result: { value: 42 } } }]);
  expect(await inspecting).toEqual({ result: { value: 42 } });
  const replying = relay.command("workspace", "agent", "browser_dialog", { accept: false });
  const reply = exchange(relay).commands[0];
  expect(reply.operation).toBe("browser_dialog");
  exchange(relay, [{ id: reply.id, result: {} }]);
  await replying;
  const next = exchange(relay, [{ id: evaluation.id, result: {} }]).commands[0];
  await evaluating;
  expect(next.operation).toBe("navigate");
  exchange(relay, [{ id: next.id, result: {} }]);
  await navigating;
});

it("keeps commands ordered while legacy control calls remain compatible", async () => {
  const relay = fixture();
  exchange(relay);
  await relay.control("workspace", "agent", false, "acquire");
  const evaluating = relay.command("workspace", "agent", "cdp_send", { method: "Runtime.evaluate" });
  const evaluation = exchange(relay).commands[0];
  const inspecting = relay.command("workspace", "agent", "cdp_send", { method: "Debugger.evaluateOnCallFrame" });
  const inspection = exchange(relay).commands[0];
  expect(inspection.input.method).toBe("Debugger.evaluateOnCallFrame");
  const takeover = relay.control("workspace", phone, true, "acquire");
  exchange(relay, [{ id: evaluation.id, result: 42 }]);
  await evaluating;
  await Promise.resolve();
  expect(relay.watch("workspace", phone, 0).controller).toBe(phone);
  expect(exchange(relay).commands).toEqual([]);
  exchange(relay, [{ id: inspection.id, result: {} }]);
  await inspecting;
  expect(await takeover).toEqual({ controller: phone });
});

it("keeps the relay and MCP transport open for a full minute of WebMCP execution", async () => {
  vi.useFakeTimers();
  const relay = fixture(() => 1000);
  exchange(relay);
  const result = relay.command("workspace", "agent", "execute_webmcp_tool", {})
    .catch((error: Error) => error.message);
  const command = exchange(relay).commands[0];
  await vi.advanceTimersByTimeAsync(60_000);
  exchange(relay, [{ id: command.id, result: "done" }]);
  expect(await result).toBe("done");
  expect(mcpTimeoutMs("execute_webmcp_tool")).toBe(70_000);
  expect(mcpTimeoutMs("navigate")).toBe(40_000);
});

it("expires queued panel input before the daemon RPC deadline without expiring the agent command", async () => {
  vi.useFakeTimers();
  const relay = fixture(() => 1000);
  exchange(relay);
  const agent = relay.command("workspace", "agent", "evaluate");
  const command = exchange(relay).commands[0];
  const action = relay.action({
    workspaceId: "workspace", viewerId: phone, operation: "input", input: { kind: "key", key: "Enter" },
  });
  expect(PANEL_ACTION_TIMEOUT_MS).toBeLessThan(30_000);
  await vi.advanceTimersByTimeAsync(PANEL_ACTION_TIMEOUT_MS);
  expect(nativeActionRpc.output.parse(await action).error).toMatch(/busy.*not sent/);
  const reply = exchange(relay, [{ id: command.id, result: 42 }]);
  expect(reply.commands).toEqual([]);
  expect(await agent).toBe(42);
});

it("reports unconfirmed panel actions and waits for late completion without replaying them", async () => {
  vi.useFakeTimers();
  const relay = fixture(() => 1000);
  exchange(relay);
  const action = relay.action({
    workspaceId: "workspace", viewerId: phone, operation: "navigate", input: { url: state.url },
  });
  const command = exchange(relay).commands[0];
  await vi.advanceTimersByTimeAsync(PANEL_ACTION_TIMEOUT_MS);
  expect((await action).error).toContain("did not confirm");
  const next = relay.action({ workspaceId: "workspace", viewerId: phone, operation: "reload", input: {} });
  expect(exchange(relay).commands).toEqual([]);
  const reply = exchange(relay, [{ id: command.id, result: state }]);
  expect(reply.commands.map((item) => item.operation)).toEqual(["reload"]);
  exchange(relay, [{ id: reply.commands[0].id, result: state }]);
  expect(await next).toEqual({ result: state });
});

it("keeps timed-out execution tracked while participants continue to share control", async () => {
  vi.useFakeTimers();
  const relay = fixture(() => 1000);
  exchange(relay);
  await relay.control("workspace", "agent", false, "acquire");
  const result = relay.command("workspace", "agent", "cdp_send", { method: "Runtime.evaluate" })
    .catch((error: Error) => error.message);
  const command = exchange(relay).commands[0];
  let tookControl = false;
  const takeover = relay.control("workspace", phone, true, "acquire").then((result) => {
    tookControl = true;
    return result;
  });
  await vi.advanceTimersByTimeAsync(35_000);
  expect(await result).toContain("timed out");
  expect(tookControl).toBe(true);
  expect(relay.watch("workspace", phone, 0).controller).toBe(phone);
  expect(exchange(relay).commands).toEqual([]);
  exchange(relay, [{ id: command.id, result: { finished: true } }]);
  expect(await takeover).toEqual({ controller: phone });
});

it("removes an undispatched timeout without blocking human control", async () => {
  vi.useFakeTimers();
  const relay = fixture(() => 1000);
  exchange(relay);
  await relay.control("workspace", "agent", false, "acquire");
  const result = relay.command("workspace", "agent", "navigate", { url: "https://example.test" })
    .catch((error: Error) => error.message);
  await vi.advanceTimersByTimeAsync(35_000);
  expect(await result).toContain("timed out");
  expect(await relay.control("workspace", phone, true, "acquire")).toEqual({ controller: phone });
  expect(exchange(relay).commands).toEqual([]);
});

it.each([
  ["browser_dialog", { accept: false }],
  ["cdp_send", { method: "Debugger.resume" }],
])("dispatches %s from a participant while paused execution blocks ordinary queued work", async (operation, input) => {
  vi.useFakeTimers();
  let now = 1000;
  const relay = fixture(() => now);
  exchange(relay);
  await relay.control("workspace", "agent", false, "acquire");
  const evaluating = relay.command("workspace", "agent", "cdp_send", { method: "Runtime.evaluate" })
    .catch((error: Error) => error.message);
  const evaluation = exchange(relay).commands[0];
  const takeover = relay.control("workspace", phone, true, "acquire");
  for (let heartbeat = 0; heartbeat < 9; heartbeat++) {
    now += 4000;
    await vi.advanceTimersByTimeAsync(4000);
    expect(exchange(relay).commands).toEqual([]);
  }
  expect(await evaluating).toContain("timed out");
  const navigating = relay.command("workspace", "agent", "navigate", {})
    .catch((error: Error) => error.message);
  const replying = relay.command("workspace", "agent", operation, input);
  const reply = exchange(relay).commands[0];
  expect(reply.operation).toBe(operation);
  expect(reply.input).toEqual(input);
  exchange(relay, [{ id: evaluation.id, result: {} }]);
  await Promise.resolve();
  expect(relay.watch("workspace", phone, 0).controller).toBeNull();
  const next = exchange(relay, [{ id: reply.id, result: {} }]).commands[0];
  await replying;
  expect(await takeover).toEqual({ controller: phone });
  expect(next.operation).toBe("navigate");
  exchange(relay, [{ id: next.id, result: {} }]);
  expect(await navigating).toEqual({});
});
