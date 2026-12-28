import type { RpcInput } from "@getpaseo/plugin";
import { desktopTimeoutMs, NATIVE_FRAME_TTL_MS, PANEL_ACTION_TIMEOUT_MS } from "../../shared/native/timeouts";
import { randomUUID, randomBytes } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { nativeActionRpc, NativeCommand, NativeFrame, NativeState } from "../../shared/native/contracts";

type Result = { id: string; result?: unknown; error?: string };
type Pending = {
  command: NativeCommand;
  resolve(value: unknown): void;
  reject(error: Error): void;
  timer: ReturnType<typeof setTimeout>;
  dispatched: boolean;
  browserId?: string;
  timedOut?: boolean;
  owner: string;
  settled: Promise<void>;
};
type Workspace = {
  clientId: string | null;
  seenAt: number;
  state: NativeState | null;
  frame: NativeFrame | null;
  frameReceivedAt: number;
  pending: Map<string, Pending>;
  viewers: Map<string, number>;
  control: { id: string; human: boolean; until: number } | null;
  error: string | null;
};
const OWNER_TTL = 5_000;
const VIEWER_TTL = 2_500;
const CDP_UNBLOCKERS = new Set([
  "Debugger.evaluateOnCallFrame",
  "Debugger.getScriptSource",
  "Runtime.getProperties",
  "Page.handleJavaScriptDialog",
  "Debugger.resume",
  "Debugger.stepInto",
  "Debugger.stepOut",
  "Debugger.stepOver",
  "Debugger.disable",
  "Runtime.terminateExecution",
  "Runtime.runIfWaitingForDebugger",
  "Fetch.continueRequest",
  "Fetch.continueResponse",
  "Fetch.fulfillRequest",
  "Fetch.failRequest",
  "Fetch.continueWithAuth",
  "Fetch.disable",
]);
function canUnblock(command: NativeCommand): boolean {
  return (
    command.operation === "cdp_events" ||
    command.operation === "browser_dialog" ||
    (command.operation === "cdp_send" &&
      typeof command.input.method === "string" &&
      CDP_UNBLOCKERS.has(command.input.method))
  );
}
function changesTab(operation: string) {
  return operation === "tabs.create" || operation === "tabs.select" || operation === "tabs.close";
}

function blocksSelectedTab(pending: Pending, state: NativeState | null) {
  if (!pending.dispatched || pending.command.operation === "tabs.list") return false;
  return !pending.timedOut || !state || !pending.browserId || pending.browserId === state.browserId;
}

function stalledTab(workspace: Workspace) {
  return [...workspace.pending.values()].some((pending) =>
    pending.timedOut && blocksSelectedTab(pending, workspace.state));
}

const UNCONFIRMED_TAB = "A command timed out on this tab and may still finish. Check for a dialog or debugger pause, or switch to another tab. Do not repeat the action automatically.";
const CONTROL_TTL = 30_000;

function commandTimeout(source: "panel" | "mcp", dispatched: boolean, connected: boolean) {
  if (source === "panel") {
    if (dispatched)
      return Error("Desktop did not confirm the action. Check the page before trying again.");
    return Error(connected
      ? "Desktop is busy. The action was not sent."
      : "Desktop is disconnected. The action was not sent.");
  }
  if (dispatched)
    return Error("Native browser execution timed out. This does not mean Desktop disconnected: the page may be paused by a dialog, debugger or request interception. Read events and unblock it; do not retry dispatched mutations automatically.");
  return Error(connected
    ? "Native browser command timed out in the queue. Desktop is connected; another operation may be waiting for a dialog, debugger or intercepted request."
    : "Native browser connection timed out. The plugin is running, but no native browser host connected. A Paseo Desktop window must be running and connected to this host. The daemon alone cannot host a native tab.");
}

export class NativeRelay {
  private workspaces = new Map<string, Workspace>();
  private tickets = new Map<string, { workspaceId: string; agentId: string; cwd?: string }>();
  private server: Server | null = null;
  private url = "";
  private stopped = false;
  constructor(private now = Date.now, private wakeDesktop?: () => Promise<boolean>) {}
  private workspace(id: string) {
    let workspace = this.workspaces.get(id);
    if (!workspace) {
      workspace = {
        clientId: null,
        seenAt: 0,
        state: null,
        frame: null,
        frameReceivedAt: 0,
        pending: new Map(),
        viewers: new Map(),
        control: null,
        error: null,
      };
      this.workspaces.set(id, workspace);
    }
    if (workspace.control && workspace.control.until <= this.now())
      workspace.control = null;
    if (workspace.clientId && workspace.seenAt + OWNER_TTL < this.now()) {
      workspace.clientId = null;
      workspace.state = null;
      workspace.frame = null;
      workspace.control = null;
      workspace.error =
        "Desktop browser disconnected. Waiting for a connected desktop to host it again.";
      for (const pending of workspace.pending.values()) {
        // An explicit opening that never reached Desktop can still start on the
        // replacement host. Already dispatched mutations must never be replayed.
        if (!pending.dispatched && pending.command.operation === "open") continue;
        clearTimeout(pending.timer);
        workspace.pending.delete(pending.command.id);
        pending.reject(
          new Error(
            "Desktop browser disconnected; a dispatched command may have completed. Do not retry mutations automatically.",
          ),
        );
      }
    }
    return workspace;
  }
  presence() {
    const workspaceIds: string[] = [];
    const requestedWorkspaceIds: string[] = [];
    for (const id of this.workspaces.keys()) {
      const workspace = this.workspace(id);
      if (workspace.clientId) workspaceIds.push(id);
      if (
        workspace.pending.size ||
        [...workspace.viewers.values()].some((until) => until > this.now())
      )
        requestedWorkspaceIds.push(id);
    }
    return { workspaceIds, requestedWorkspaceIds };
  }
  /** Release only an idle owner, atomically with command/viewer admission. */
  release(workspaceId: string, clientId: string) {
    const workspace = this.workspaces.get(workspaceId);
    if (!workspace || workspace.clientId !== clientId) return { released: false };
    this.workspace(workspaceId);
    if (workspace.pending.size || workspace.control ||
      [...workspace.viewers.values()].some((until) => until > this.now()))
      return { released: false };
    workspace.clientId = null;
    workspace.state = null;
    workspace.frame = null;
    workspace.viewers.clear();
    workspace.error = null;
    return { released: true };
  }
  exchange(input: {
    clientId: string;
    workspaceId: string;
    state: NativeState | null;
    frame: NativeFrame | null;
    results: Result[];
    error?: string | null;
  }) {
    if (this.stopped) throw Error("Native browser relay stopped");
    const workspace = this.workspace(input.workspaceId);
    if (workspace.clientId && workspace.clientId !== input.clientId)
      return {
        accepted: false,
        commands: [],
        streaming: false,
        controller: workspace.control?.id ?? null,
      };
    workspace.clientId = input.clientId;
    workspace.seenAt = this.now();
    if (
      workspace.state?.browserId !== input.state?.browserId ||
      workspace.state?.generation !== input.state?.generation
    )
      workspace.frame = null;
    workspace.state = input.state;
    workspace.error = input.error ?? null;
    if (workspace.control?.id === input.clientId)
      workspace.control.until = this.now() + CONTROL_TTL;
    if (
      input.frame &&
      input.state &&
      input.frame.browserId === input.state.browserId &&
      input.frame.generation === input.state.generation &&
      input.frame.sequence > (workspace.frame?.sequence ?? 0)
    ) {
      workspace.frame = input.frame;
      workspace.frameReceivedAt = this.now();
    }
    for (const result of input.results) {
      const pending = workspace.pending.get(result.id);
      if (!pending?.dispatched) continue;
      clearTimeout(pending.timer);
      workspace.pending.delete(result.id);
      if (result.error) pending.reject(Error(result.error));
      else pending.resolve(result.result);
    }
    const commands: NativeCommand[] = [];
    const tabs = input.state?.tabs;
    if (tabs) {
      for (const [id, pending] of workspace.pending) {
        if (pending.timedOut && pending.browserId && !tabs.some((tab) => tab.browserId === pending.browserId)) {
          workspace.pending.delete(id);
          pending.reject(Error("Tab closed before Desktop confirmed the command."));
        }
      }
    }
    // Tab management runs in the host, even when the guest never reaches
    // dom-ready. Keep an unconfirmed mutation fenced to its original tab.
    const blockers = [...workspace.pending.values()].filter((p) => blocksSelectedTab(p, input.state));
    const skipped: Pending[] = [];
    for (const next of workspace.pending.values()) {
      if (next.dispatched) continue;
      const operation = next.command.operation;
      if (changesTab(operation)) {
        if (blockers.some((p) => !p.timedOut)) continue;
        // A recovery switch must never redirect queued input to a different tab.
        for (const stale of skipped) {
          clearTimeout(stale.timer);
          workspace.pending.delete(stale.command.id);
          stale.reject(Error("Switching tabs. The queued action was not sent."));
        }
      } else if (operation !== "tabs.list") {
        // An unready guest reports registration failures. Capture errors on a ready tab are nonfatal.
        if (!input.state && input.error) {
          clearTimeout(next.timer);
          workspace.pending.delete(next.command.id);
          next.reject(Error(input.error));
          continue;
        }
        if (!input.state || (blockers.length && !canUnblock(next.command))) {
          skipped.push(next);
          continue;
        }
      }
      next.dispatched = true;
      next.browserId = input.state?.browserId;
      commands.push(next.command);
      break;
    }
    for (const [id, until] of workspace.viewers)
      if (until < this.now()) workspace.viewers.delete(id);
    return {
      accepted: true,
      commands,
      streaming: workspace.viewers.size > 0,
      controller: workspace.control?.id ?? null,
    };
  }
  watch(workspaceId: string, viewerId: string, afterSequence: number) {
    const workspace = this.workspace(workspaceId);
    workspace.viewers.set(viewerId, this.now() + VIEWER_TTL);
    if (workspace.control?.id === viewerId) workspace.control.until = this.now() + CONTROL_TTL;
    return {
      state: workspace.state,
      frame:
        workspace.frame &&
        workspace.frame.sequence > afterSequence &&
        workspace.frameReceivedAt + NATIVE_FRAME_TTL_MS > this.now()
          ? workspace.frame
          : null,
      connected: Boolean(workspace.clientId),
      controller: workspace.control?.id ?? null,
      error: stalledTab(workspace) ? UNCONFIRMED_TAB : workspace.error,
    };
  }
  async control(workspaceId: string, id: string, human: boolean, action: "acquire" | "release") {
    if (this.stopped) throw Error("Native browser relay stopped");
    const workspace = this.workspace(workspaceId);
    // Compatibility for older tool clients; participation never locks out another viewer.
    if (action === "acquire") workspace.control = { id, human, until: this.now() + CONTROL_TTL };
    else if (workspace.control?.id === id) workspace.control = null;
    return { controller: workspace.control?.id ?? null };
  }

  async action({ workspaceId, viewerId, operation, input }: RpcInput<typeof nativeActionRpc>) {
    try {
      const result = await this.command(workspaceId, viewerId, operation, input, "panel");
      return { result: result ?? null };
    } catch (error) {
      return { result: null, error: error instanceof Error ? error.message : String(error) };
    }
  }

  async command(
    workspaceId: string,
    id: string,
    operation: string,
    input: Record<string, unknown> = {},
    source: "panel" | "mcp" = "mcp",
  ) {
    if (this.stopped) throw Error("Native browser relay stopped");
    const workspace = this.workspace(workspaceId);
    if (operation === "status") {
      const error = stalledTab(workspace) ? UNCONFIRMED_TAB :
        workspace.clientId && !workspace.state
          ? workspace.error ?? "Desktop is connected but the tab is not ready. Check shared_browser_tabs."
          : null;
      return {
        state: workspace.state,
        connected: Boolean(workspace.clientId),
        controller: workspace.control?.id ?? null,
        ...(error ? { error } : {}),
      };
    }
    if (operation === "cursor" && input.browserId === undefined && input.generation === undefined) {
      const page = workspace.state;
      if (!page) throw Error("No native page is ready. Open a page with native_browser_open first.");
      input = { ...input, browserId: page.browserId, generation: page.generation };
    }
    if (workspace.pending.size >= 32) throw Error("Native browser queue is full");
    return new Promise<unknown>((resolve, reject) => {
      const completion = Promise.withResolvers<void>();
      let wakeTimer: ReturnType<typeof setTimeout> | null = null;
      const clearWakeTimer = () => { if (wakeTimer) clearTimeout(wakeTimer); };
      const accept = (value: unknown) => {
        clearWakeTimer();
        completion.resolve();
        resolve(value);
      };
      const refuse = (error: Error) => {
        clearWakeTimer();
        completion.resolve();
        reject(error);
      };
      const command = { id: randomUUID(), operation, input };
      const timer = setTimeout(() => {
        const pending = workspace.pending.get(command.id);
        if (!pending) return;
        const browserConnected = workspace.clientId && workspace.seenAt + OWNER_TTL >= this.now();
        const error = commandTimeout(source, pending.dispatched, Boolean(browserConnected));
        if (pending.dispatched && operation !== "tabs.list") {
          // The caller's timeout does not end execution on Desktop.
          pending.timedOut = true;
          reject(error);
        } else {
          workspace.pending.delete(command.id);
          refuse(error);
        }
      }, source === "panel" ? PANEL_ACTION_TIMEOUT_MS : desktopTimeoutMs(operation));
      workspace.pending.set(command.id, {
        command,
        resolve: accept,
        reject: refuse,
        timer,
        dispatched: false,
        owner: id,
        settled: completion.promise,
      });
      if (operation === "open" && this.wakeDesktop) {
        // First give a connected Desktop's normal cold-start poll time to respond.
        // Status checks, viewer polls and dispatched operations never launch a GUI.
        const wakeIfNeeded = () => {
          const pending = workspace.pending.get(command.id);
          if (this.stopped || !pending || pending.dispatched) return;
          const hasDesktop = [...this.workspaces.values()].some(
            (owner) => owner.clientId && owner.seenAt + OWNER_TTL >= this.now(),
          );
          if (hasDesktop) {
            // A closing window's final heartbeat can remain fresh for a few seconds.
            wakeTimer = setTimeout(wakeIfNeeded, 1_000);
            return;
          }
          void this.wakeDesktop!().catch((error: unknown) => {
            if (workspace.pending.get(command.id) !== pending || pending.dispatched) return;
            workspace.pending.delete(command.id);
            clearTimeout(pending.timer);
            pending.reject(Error(`Could not reopen the local Paseo Desktop: ${String(error)}`));
          });
        };
        wakeTimer = setTimeout(wakeIfNeeded, 2_000);
      }
    });
  }
  async listen() {
    this.server = createServer(async (req, res) => {
      try {
        const ticket = req.headers.authorization?.replace(/^Bearer /, "");
        const binding = ticket ? this.tickets.get(ticket) : null;
        if (!binding) {
          res.writeHead(401).end();
          return;
        }
        if (req.method !== "POST" || req.url !== "/call") {
          res.writeHead(404).end();
          return;
        }
        let body = "";
        for await (const chunk of req) {
          body += chunk;
          if (Buffer.byteLength(body) > 1_500_000) throw Error("Request too large");
        }
        const parsed = JSON.parse(body);
        if (typeof parsed.operation !== "string") throw Error("Invalid operation");
        const result =
          parsed.operation === "acquire-control"
            ? await this.control(binding.workspaceId, binding.agentId, false, "acquire")
            : parsed.operation === "release-control"
            ? await this.control(binding.workspaceId, binding.agentId, false, "release")
            : await this.command(binding.workspaceId, binding.agentId, parsed.operation, {
                ...(parsed.input ?? {}),
                ...(parsed.operation === "automation" ? { cwd: binding.cwd } : {}),
              });
        res.setHeader("Content-Type", "application/json");
        res.end(JSON.stringify({ result }));
      } catch (error) {
        res.writeHead(400, { "Content-Type": "application/json" }).end(
          JSON.stringify({
            error: error instanceof Error ? error.message : String(error),
          }),
        );
      }
    });
    await new Promise<void>((resolve) => this.server!.listen(0, "127.0.0.1", resolve));
    const address = this.server.address();
    if (!address || typeof address === "string") throw Error("Native relay failed");
    this.url = `http://127.0.0.1:${address.port}/call`;
  }
  ticket(workspaceId: string, agentId: string, cwd?: string) {
    for (const [token, binding] of this.tickets)
      if (binding.agentId === agentId) this.tickets.delete(token);
    const token = randomBytes(32).toString("base64url");
    this.tickets.set(token, { workspaceId, agentId, cwd });
    return { url: this.url, token };
  }
  async close() {
    this.stopped = true;
    for (const workspace of this.workspaces.values())
      for (const pending of workspace.pending.values()) {
        clearTimeout(pending.timer);
        pending.reject(Error("Native relay stopped"));
      }
    this.workspaces.clear();
    this.tickets.clear();
    this.server?.closeAllConnections();
    await new Promise<void>((resolve) =>
      this.server ? this.server.close(() => resolve()) : resolve(),
    );
  }
}
