import type { PluginClientContext } from "@getpaseo/plugin/client";
import { restorableUrl } from "./restore-url";
import {
  nativeControlRpc,
  nativeExchangeRpc,
  nativePresenceRpc,
  nativeReleaseRpc,
  type NativeState,
  type NativeCommand,
  type NativeFrame,
} from "../../shared/native/contracts";
import {
  mountNativeGuest,
  isLocalNativeBrowserHost,
  type NativeBrowserScope,
  nativeDesktopBrowserApi,
  createNativeBrowserId,
  type NativeGuestController,
} from "../workspace/web";
type Snapshot = {
  state: NativeState | null;
  controller: string | null;
  error: string | null;
  remote: boolean;
};
type Listener = (snapshot: Snapshot) => void;
type PanelRef = { readonly current: unknown };
const REMOTE_SNAPSHOT: Snapshot = { state: null, controller: null, error: null, remote: true };
type Desktop = {
  guest: NativeGuestController;
  guests: Map<string, NativeGuestController>;
  anchor: unknown;
  panels: Map<Listener, PanelRef | null>;
  snapshot: Snapshot;
  timer: ReturnType<typeof setTimeout> | null;
  stopped: boolean;
};
function listTabs(desktop: Desktop, selected: NativeState | null) {
  return [...desktop.guests].map(([browserId, guest]) => {
    const state = guest === desktop.guest ? selected : guest.state();
    return { browserId, url: state?.url ?? "about:blank", title: state?.title ?? "New tab" };
  });
}

function selectedTab(desktop: Desktop) {
  return [...desktop.guests].find(([, guest]) => guest === desktop.guest)!;
}

function sameState(a: NativeState | null, b: NativeState | null) {
  if (!a || !b) return a === b;
  return a.browserId === b.browserId && a.generation === b.generation &&
    a.title === b.title && a.url === b.url && a.width === b.width && a.height === b.height &&
    a.canGoBack === b.canGoBack && a.canGoForward === b.canGoForward && a.cdp === b.cdp &&
    a.tabs?.length === b.tabs?.length && (a.tabs ?? []).every((tab, index) => {
      const other = b.tabs?.[index];
      return other?.browserId === tab.browserId && other.title === tab.title && other.url === tab.url;
    });
}

// Paseo can keep several panels for one workspace mounted when switching chats.
// Resolve their current DOM refs again when visibility changes without a React remount.
function presentVisiblePanel(desktop: Desktop) {
  let anchor = null;
  for (const ref of desktop.panels.values()) {
    const node = ref?.current as {
      getBoundingClientRect(): { width: number; height: number };
      checkVisibility?(options: { checkVisibilityCSS: boolean; checkOpacity: boolean }): boolean;
    } | null;
    if (!node) continue;
    const bounds = node.getBoundingClientRect();
    if (bounds.width <= 0 || bounds.height <= 0 ||
      node.checkVisibility?.({ checkVisibilityCSS: true, checkOpacity: true }) === false) continue;
    anchor = node;
    if (anchor === desktop.anchor) break;
  }
  if (desktop.anchor !== anchor) {
    desktop.anchor = anchor;
    desktop.guest.present(anchor);
  }
}
const IDLE_WORKSPACE_MS = 60_000;
const MAX_SAVED_WORKSPACES = 128;
type SavedWorkspace = { tabs: Array<{ id: string; url: string }>; selected: string };
/** Park briefly between panels, then release idle Chromium guests and retain only URLs. */
export class NativeDesktopService {
  readonly clientId = `desktop-${Date.now()}-${Math.random().toString(36).slice(2)}`;
  private workspaces = new Map<string, Desktop>();
  private savedWorkspaces = new Map<string, SavedWorkspace>();
  private stopped = false;
  private presenceTimer: ReturnType<typeof setTimeout> | null = null;

  // All Desktop windows see the same relay. Only the daemon's own Desktop
  // may open a guest, otherwise the first poll can select another machine's
  // profile, filesystem and localhost. Share the status probe across panels.
  private readonly hostChecks = new Map<string, Promise<boolean>>();
  isLocalHost(serverId: string) {
    let check = this.hostChecks.get(serverId);
    if (!check) {
      check = isLocalNativeBrowserHost(serverId).catch((error) => {
        this.hostChecks.delete(serverId);
        throw error;
      });
      this.hostChecks.set(serverId, check);
    }
    return check;
  }

  constructor(private client: Pick<PluginClientContext, "rpc" | "paseo">) {}
  /** Host remote requests even when this workspace has never been shown on desktop. */
  start() {
    if (this.stopped || this.presenceTimer || !nativeDesktopBrowserApi()) return;
    let serverId: string | undefined;
    const poll = async () => {
      try {
        const presence = await this.client.rpc(nativePresenceRpc, {});
        if (this.stopped) return;
        for (const workspaceId of presence.requestedWorkspaceIds) {
          if (this.workspaces.has(workspaceId) || presence.workspaceIds.includes(workspaceId)) continue;
          serverId ??= (await this.client.paseo.hosts.list()).self.serverId;
          if (!(await this.isLocalHost(serverId)) || this.stopped) return;
          if (this.workspaces.has(workspaceId)) continue;
          const detach = this.attach({ serverId, workspaceId }, null, "about:blank", () => {});
          detach();
        }
      } catch (error) {
        if (!this.stopped) console.error("Native browser startup failed", error);
      }
      if (!this.stopped) this.presenceTimer = setTimeout(() => void poll(), 1000);
    };
    this.presenceTimer = setTimeout(() => void poll(), 0);
  }
  openDevTools(workspaceId: string) {
    const desktop = this.workspaces.get(workspaceId);
    if (!desktop || desktop.stopped) throw Error("Native browser is not ready");
    desktop.guest.openDevTools();
  }
  attachPanel(scope: NativeBrowserScope, panel: PanelRef, initialUrl: string, listener: Listener) {
    const { workspaceId } = scope;
    if (this.stopped) return () => {};
    if (this.workspaces.has(workspaceId)) return this.attach(scope, panel, initialUrl, listener);
    let cancelled = false;
    let detach: (() => void) | undefined;
    void (async () => {
      const local = await this.isLocalHost(scope.serverId);
      if (cancelled || this.stopped) return;
      if (!local) {
        listener({ ...REMOTE_SNAPSHOT });
        return;
      }
      const presence = await this.client.rpc(nativePresenceRpc, {}).catch(() => null);
      if (cancelled || this.stopped) return;
      // This avoids opening a second WebView in the common case. The exchange
      // still decides ownership if two desktops open the workspace concurrently.
      if (presence?.workspaceIds.includes(workspaceId) && !this.workspaces.has(workspaceId)) {
        listener({ ...REMOTE_SNAPSHOT });
        return;
      }
      detach = this.attach(scope, panel, initialUrl, listener);
    })().catch((error) => {
      if (!cancelled && !this.stopped)
        listener({ state: null, controller: null, error: String(error), remote: false });
    });
    return () => { cancelled = true; detach?.(); };
  }
  private createGuest(
    scope: NativeBrowserScope,
    node: unknown,
    url: string,
    onError: (message: string) => void,
    id = createNativeBrowserId(),
  ) {
    const guest = mountNativeGuest(node, scope, id, onError, url);
    if (!guest) throw Error("Native Chromium requires the Paseo desktop application");
    return { id, guest };
  }
  private async execute(scope: NativeBrowserScope, desktop: Desktop, command: NativeCommand) {
    if (command.operation === "tabs.list") {
      return { tabs: listTabs(desktop, desktop.guest.state()), selected: selectedTab(desktop)[0] };
    }
    if (command.operation === "tabs.create") {
      if (desktop.guests.size >= 8) throw Error("Native browser tab limit reached");
      const created = this.createGuest(
        scope,
        desktop.anchor,
        String(command.input.url ?? "about:blank"),
        (message) => {
          desktop.snapshot.error = message;
        },
      );
      desktop.guest.present(null);
      desktop.guests.set(created.id, created.guest);
      desktop.guest = created.guest;
      return { tabId: created.id };
    }
    if (command.operation === "tabs.select") {
      const guest = desktop.guests.get(String(command.input.tabId));
      if (!guest) throw Error("Native tab is unavailable");
      desktop.guest.present(null);
      desktop.guest = guest;
      guest.present(desktop.anchor);
      return { tabId: command.input.tabId };
    }
    if (command.operation === "tabs.close") {
      const current = selectedTab(desktop);
      if (desktop.guests.size === 1) {
        const created = this.createGuest(scope, desktop.anchor, "about:blank", (message) => {
          desktop.snapshot.error = message;
        });
        desktop.guests.set(created.id, created.guest);
      }
      desktop.guests.delete(current[0]);
      current[1].dispose();
      desktop.guest = desktop.guests.values().next().value!;
      desktop.guest.present(desktop.anchor);
      return { closed: true };
    }
    const target = desktop.guest;
    if (command.operation === "automation" && command.input.name === "upload" &&
      await isLocalNativeBrowserHost(scope.serverId)) {
      const workspace = await this.client.paseo.workspaces.ref(scope.workspaceId).refresh();
      if (desktop.stopped || desktop.guest !== target) throw Error("Tab changed before the upload started");
      return target.execute(command, workspace?.workspaceDirectory ?? null);
    }
    return target.execute(command);
  }
  attach(scope: NativeBrowserScope, panel: PanelRef | null, initialUrl: string, listener: Listener) {
    const { workspaceId } = scope;
    if (this.stopped) return () => {};
    let desktop = this.workspaces.get(workspaceId);
    if (!desktop) {
      const panels = new Map<Listener, PanelRef | null>();
      const snapshot: Snapshot = { state: null, controller: null, error: null, remote: false };
      let published: Snapshot | undefined;
      const publish = () => {
        // The host displays the WebView directly. A new mirror frame alone
        // doesn't require rendering the host's React controls again.
        if (published && published.controller === snapshot.controller &&
          published.error === snapshot.error && published.remote === snapshot.remote &&
          sameState(published.state, snapshot.state)) return;
        published = { ...snapshot };
        for (const listener of panels.keys()) listener({ ...snapshot });
      };
      const onError = (error: string) => {
        snapshot.error = error;
        publish();
      };
      const saved = this.savedWorkspaces.get(workspaceId);
      const restored = new Map<string, NativeGuestController>();
      try {
        for (const tab of saved?.tabs ?? []) {
          const created = this.createGuest(scope, null, tab.url, onError, tab.id);
          restored.set(created.id, created.guest);
        }
        if (!restored.size) {
          const created = this.createGuest(scope, null, initialUrl, onError);
          restored.set(created.id, created.guest);
        }
      } catch (error) {
        for (const guest of restored.values()) guest.dispose();
        throw error;
      }
      this.savedWorkspaces.delete(workspaceId);
      desktop = {
        guest: (saved && restored.get(saved.selected)) || restored.values().next().value!,
        guests: restored,
        anchor: undefined,
        panels,
        snapshot,
        timer: null,
        stopped: false,
      };
      this.workspaces.set(workspaceId, desktop);
      const owned = desktop;
      let sequence = 0;
      let streaming = false;
      let results: Array<{ id: string; result?: unknown; error?: string }> = [];
      const capturing = new WeakSet<NativeGuestController>();
      let capturedFrame: NativeFrame | null = null;
      let captureError: string | null = null;
      let waitingSince: number | null = null;
      let lastActiveAt = Date.now();
      // A closed WebView may never settle an outstanding command.
      const executing = new WeakMap<NativeGuestController, number>();
      const pump = async () => {
        if (owned.stopped) return;
        try {
          presentVisiblePanel(owned);
          const guest = owned.guest;
          guest.inputEnabled(true);
          const previous = snapshot.state;
          snapshot.state = guest.state();
          if (!streaming || previous?.browserId !== snapshot.state?.browserId ||
            previous?.generation !== snapshot.state?.generation) {
            capturedFrame = null;
            captureError = null;
            waitingSince = null;
          }
          if (snapshot.state) snapshot.state.tabs = listTabs(owned, snapshot.state);
          const frame = capturedFrame;
          capturedFrame = null;
          if (owned.stopped) return;
          const completed = results;
          results = [];
          let reply;
          try {
            reply = await this.client.rpc(nativeExchangeRpc, {
              clientId: this.clientId,
              workspaceId,
              state: snapshot.state,
              frame,
              results: completed,
              error: captureError,
            });
          } catch (error) {
            results = [...completed, ...results];
            throw error;
          }
          if (owned.stopped) return;
          if (!reply.accepted) {
            owned.stopped = true;
            for (const tab of owned.guests.values()) tab.dispose();
            this.workspaces.delete(workspaceId);
            Object.assign(snapshot, REMOTE_SNAPSHOT);
            publish();
            owned.panels.clear();
            return;
          }
          snapshot.controller = reply.controller;
          snapshot.error = captureError;
          streaming = reply.streaming;
          const busy = owned.panels.size || streaming || reply.controller || reply.commands.length ||
            completed.length || [...owned.guests.values()].some((tab) => executing.has(tab));
          if (busy) lastActiveAt = Date.now();
          else if (Date.now() - lastActiveAt >= IDLE_WORKSPACE_MS) {
            const { released } = await this.client.rpc(nativeReleaseRpc, {
              workspaceId, clientId: this.clientId,
            });
            if (owned.stopped) return;
            if (released && !owned.panels.size) {
              const tabs = [...owned.guests].map(([id, guest]) => ({
                id, url: restorableUrl(guest.state()?.url) ?? "about:blank",
              }));
              const [selected] = selectedTab(owned);
              if (this.savedWorkspaces.size >= MAX_SAVED_WORKSPACES)
                this.savedWorkspaces.delete(this.savedWorkspaces.keys().next().value!);
              this.savedWorkspaces.set(workspaceId, { tabs, selected });
              owned.stopped = true;
              capturedFrame = null;
              for (const guest of owned.guests.values()) guest.dispose();
              owned.guests.clear();
              owned.anchor = null;
              this.workspaces.delete(workspaceId);
              return;
            }
          }
          publish();
          for (const command of reply.commands) {
            const target = owned.guest;
            executing.set(target, (executing.get(target) ?? 0) + 1);
            void this.execute(scope, owned, command).then(
              (result) => { if (!owned.stopped) results.push({ id: command.id, result }); },
              (error) => { if (!owned.stopped) results.push({ id: command.id, error: String(error) }); },
            ).finally(() => {
              const remaining = executing.get(target)! - 1;
              if (remaining) executing.set(target, remaining);
              else executing.delete(target);
            });
          }
          // A parked guest can wait indefinitely for paint. Keep heartbeats,
          // commands and captures of other tabs independent of that wait.
          if (streaming && snapshot.state && snapshot.state.url !== "about:blank" && guest === owned.guest) {
            waitingSince ??= Date.now();
            if (!captureError && Date.now() - waitingSince >= 6000)
              captureError = "Desktop is connected but has not sent a frame. Retrying capture…";
            if (!capturing.has(guest)) {
              const generation = snapshot.state.generation;
              const current = () => !owned.stopped && owned.guest === guest &&
                snapshot.state?.generation === generation;
              capturing.add(guest);
              void guest.capture(++sequence).then(
                (frame) => {
                  if (!frame || !current()) return;
                  capturedFrame = frame;
                  captureError = null;
                  waitingSince = Date.now();
                },
                (error) => { if (current()) captureError = String(error).slice(0, 2048); },
              ).finally(() => capturing.delete(guest));
            }
          }
        } catch (error) {
          if (!owned.stopped) {
            snapshot.error = String(error);
            publish();
          }
        }
        if (!owned.stopped)
          owned.timer = setTimeout(
            () => void pump(),
            streaming ? 66 : owned.panels.size ? 150 : 1500,
          );
      };
      void pump();
    }
    const owned = desktop;
    owned.panels.set(listener, panel);
    presentVisiblePanel(owned);
    listener({ ...owned.snapshot });
    return () => {
      owned.panels.delete(listener);
      if (owned.stopped) return;
      presentVisiblePanel(owned);
      if (owned.panels.size) return;
      if (owned.snapshot.controller === this.clientId)
        void this.client
          .rpc(nativeControlRpc, { workspaceId, viewerId: this.clientId, action: "release" })
          .catch(() => {});
    };
  }
  dispose() {
    this.stopped = true;
    if (this.presenceTimer) clearTimeout(this.presenceTimer);
    for (const desktop of this.workspaces.values()) {
      desktop.stopped = true;
      if (desktop.timer) clearTimeout(desktop.timer);
      for (const guest of desktop.guests.values()) guest.dispose();
      desktop.panels.clear();
    }
    this.workspaces.clear();
    this.savedWorkspaces.clear();
  }
}
