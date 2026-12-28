import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { NativeDesktopService } from "./desktop-service";
import { z } from "zod";
import { AppState, ScrollView, Pressable, Text, TextInput, View, type ViewStyle } from "react-native";
import { type PluginWorkspacePanelProps, useRpc, useTabState } from "@getpaseo/plugin/client";
import {
  nativeActionRpc,
  nativeWatchRpc,
  type NativeState,
} from "../../shared/native/contracts";
import { nativeDesktopBrowserApi } from "../workspace/web";

import { BrowserFrameImage } from "../workspace/browser-frame-image";
import { useBrowserFrameBuffer } from "../workspace/use-browser-frame-buffer";
import { containedRect, type BrowserFrame } from "../../shared/workspace/browser";
import type { FrameCandidate } from "../workspace/browser-frame-buffer";
import { ChromeIconButton } from "../workspace/browser-chrome";
import { createStyles } from "../workspace/browser-panel-styles";
import { nativeFrameCandidate } from "./frame-candidate";
import { restorableUrl } from "./restore-url";
import { mirrorTapPoint } from "./mirror-geometry";
import { useMirrorGesture } from "./use-mirror-gesture";

const nativeTabState = z.object({ url: z.string().default("about:blank") });
export function NativeBrowserPanel({
  workspaceId,
  host: { id: serverId },
  theme,
  layout,
  tab,
  service,
}: PluginWorkspacePanelProps & { service?: NativeDesktopService }) {
  const styles = useMemo(() => createStyles(theme, layout.compact), [theme, layout.compact]);
  const foreground = { color: theme.colors.foreground };
  const [active, setActive] = useState(
    AppState.currentState === "active" || AppState.currentState === null,
  );
  const activeRef = useRef(active);
  activeRef.current = active;
  useEffect(() => {
    const subscription = AppState.addEventListener("change", (state) =>
      setActive(state === "active"),
    );
    return () => subscription.remove();
  }, []);
  const clientId = useMemo(
    () => service?.clientId ?? `native-${Date.now()}-${Math.random().toString(36).slice(2)}`,
    [service],
  );
  const desktop = Boolean(nativeDesktopBrowserApi());
  const [remote, setRemote] = useState(false);
  const local = desktop && !remote;
  const host = useRef<View | null>(null);
  const [state, setState] = useState<NativeState | null>(null);
  const stateRef = useRef<NativeState | null>(null);
  const visibleFrameRef = useRef<BrowserFrame | null>(null);
  const frameScope = JSON.stringify([serverId, workspaceId, clientId]);
  const isCurrentFrame = useCallback((candidate: FrameCandidate) =>
    activeRef.current && candidate.viewerToken === frameScope &&
    candidate.frame.sessionId === stateRef.current?.browserId &&
    candidate.frame.navigationGeneration === stateRef.current?.generation,
  [frameScope]);
  const { buffer, frame, receive, settled, reset, discardObsoletePending } = useBrowserFrameBuffer(
    visibleFrameRef, isCurrentFrame,
  );
  const retryFrame = useCallback(() => {}, []);
  const [connectionError, setConnectionError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const error = [...new Set([connectionError, actionError].filter(Boolean))].join("\n");
  const [urlDraft, setUrl] = useState<string | null>(null);
  const [recoveryUrl, setRecoveryUrl] = useState("");
  const [remembered, setRemembered] = useTabState(tab, nativeTabState, { url: "about:blank" });
  const url = urlDraft ?? (state?.url.startsWith("http") ? state.url : recoveryUrl);
  const empty = state?.url === "about:blank";
  const [text, setText] = useState("");
  useEffect(() => {
    const address = restorableUrl(state?.url);
    if (address && address !== remembered.url) setRemembered({ url: address });
  }, [state?.url]);
  const [imageSize, setImageSize] = useState({ width: 0, height: 0 });
  const mirrorRect = frame ? containedRect(imageSize, frame) : null;
  const watch = useRpc(nativeWatchRpc);
  const action = useRpc(nativeActionRpc);

  useEffect(() => {
    stateRef.current = null;
    setState(null);
    setRecoveryUrl("");
    reset();
  }, [frameScope, local, reset]);

  useEffect(() => {
    if (!local) return;
    if (!service) {
      setConnectionError("Reload the plugin to reconnect its native browser service.");
      return;
    }
    const initialUrl = restorableUrl(remembered.url) ?? "about:blank";
    return service.attachPanel({ serverId, workspaceId }, host, initialUrl, (snapshot) => {
      if (snapshot.remote) setRemote(true);
      setState(snapshot.state);
      setConnectionError(snapshot.error);
    });
  }, [local, serverId, workspaceId, service]);
  useEffect(() => {
    if (local) return;
    if (!active) {
      reset();
      return;
    }
    let stopped = false;
    let sequence = 0;
    let timer: ReturnType<typeof setTimeout>;
    const read = async () => {
      try {
        const reply = await watch({ workspaceId, viewerId: clientId, afterSequence: sequence });
        if (stopped) return;
        const previous = stateRef.current;
        // A replacement Desktop may start with one blank tab. Offer the old
        // address for an explicit Go, without replaying navigation or input.
        if (!reply.connected && previous) {
          setRecoveryUrl(restorableUrl(previous.url) ?? "");
        } else if (reply.state && (previous?.url !== reply.state.url ||
          previous.browserId !== reply.state.browserId)) {
          if (previous || reply.state.url !== "about:blank") setRecoveryUrl("");
        }
        if (previous?.browserId !== reply.state?.browserId) {
          sequence = 0;
          reset();
        }
        stateRef.current = reply.state;
        setState(reply.state);
        if (!reply.connected && desktop && await service?.isLocalHost(serverId)) {
          if (stopped) return;
          setConnectionError(null);
          setRemote(false);
          return;
        }
        discardObsoletePending();
        if (reply.frame) {
          sequence = reply.frame.sequence;
          receive(nativeFrameCandidate(reply.frame, frameScope));
        }
        setConnectionError(
          reply.connected
            ? reply.error
            : "Waiting for a connected Paseo Desktop to start this workspace browser.",
        );
      } catch (error) {
        if (!stopped) setConnectionError(String(error));
      }
      if (!stopped) timer = setTimeout(() => void read(), 66);
    };
    void read();
    return () => {
      stopped = true;
      clearTimeout(timer);
    };
  }, [local, desktop, service, serverId, workspaceId, clientId, watch, active, receive, reset, discardObsoletePending, frameScope]);
  const run = async (
    operation:
      | "navigate"
      | "back"
      | "forward"
      | "reload"
      | "input"
      | "tabs.create"
      | "tabs.select"
      | "tabs.close",
    input: Record<string, unknown> = {},
  ) => {
    try {
      setActionError(null);
      const reply = await action({ workspaceId, viewerId: clientId, operation, input });
      if (reply.error) setActionError(reply.error);
      else if (operation === "navigate") setUrl(null);
    } catch (error) {
      setActionError(String(error));
    }
  };
  const mirror = useMirrorGesture(
    imageSize,
    mirrorRect,
    JSON.stringify([frameScope, frame?.sessionId, frame?.navigationGeneration]),
    (point, zoom) => {
      const latest = stateRef.current;
      if (
        !frame || !latest || !mirrorRect ||
        frame !== visibleFrameRef.current ||
        frame.sessionId !== latest.browserId ||
        frame.navigationGeneration !== latest.generation ||
        latest.url === "about:blank"
      ) return;
      const target = mirrorTapPoint(point, imageSize, mirrorRect, zoom, latest);
      if (!target) return;
      void run("input", {
        ...target,
        generation: frame.navigationGeneration,
        browserId: frame.sessionId,
      });
    },
  );
  return (
    <View style={{ flex: 1, backgroundColor: theme.colors.surface0 }}>
      <View style={[styles.chrome, styles.addressRow]}>
        <ChromeIconButton styles={styles} theme={theme} label="Back" icon="ArrowLeft"
          disabled={!state?.canGoBack} onPress={() => void run("back")} />
        <ChromeIconButton styles={styles} theme={theme} label="Forward" icon="ArrowRight"
          disabled={!state?.canGoForward} onPress={() => void run("forward")} />
        <ChromeIconButton styles={styles} theme={theme} label="Reload" icon="RotateCw"
          disabled={!state} onPress={() => void run("reload")} />
        <TextInput
          accessibilityLabel="Native browser address"
          value={url}
          placeholder="Enter website address"
          placeholderTextColor={theme.colors.foregroundMuted}
          onChangeText={setUrl}
          autoCapitalize="none"
          onSubmitEditing={() => void run("navigate", { url })}
          style={{
            ...foreground,
            flex: 1,
            minWidth: 0,
            borderColor: theme.colors.border,
            borderWidth: 1,
            paddingHorizontal: 10,
            height: layout.compact ? 40 : 34,
            borderRadius: 10,
            backgroundColor: theme.colors.surface1,
          }}
        />
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="Open website"
          disabled={!url.trim() || !state}
          style={{ opacity: url.trim() && state ? 1 : 0.5, minHeight: layout.compact ? 40 : 30, minWidth: 36, paddingHorizontal: 10, borderRadius: 8, alignItems: "center", justifyContent: "center", backgroundColor: theme.colors.accent }}
          onPress={() => void run("navigate", { url })}
        >
          <Text style={{ color: theme.colors.accentForeground, fontSize: 13, fontWeight: "600" }}>Go</Text>
        </Pressable>
        {local && (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Open Chrome DevTools"
            accessibilityHint="Inspect the selected browser tab"
            disabled={!state || !service}
            style={{ opacity: state && service ? 1 : 0.5, minHeight: 30, paddingHorizontal: 8, alignItems: "center", justifyContent: "center" }}
            onPress={() => {
              try {
                setActionError(null);
                service!.openDevTools(workspaceId);
              } catch (error) {
                setActionError(String(error));
              }
            }}
          >
            <Text style={foreground}>DevTools</Text>
          </Pressable>
        )}
      </View>
      {state?.tabs && (
        <ScrollView horizontal style={{ maxHeight: 38 }}>
          {state.tabs.map((tab) => (
            <Pressable
              key={tab.browserId}
              disabled={!state}
              onPress={() => void run("tabs.select", { tabId: tab.browserId })}
              style={{
                paddingHorizontal: 12, paddingVertical: 8, borderRadius: 8, margin: 3,
                backgroundColor:
                  tab.browserId === state.browserId ? theme.colors.surface1 : theme.colors.surface0,
              }}
            >
              <Text numberOfLines={1} style={[foreground, { maxWidth: layout.compact ? 140 : 220, fontSize: 13 }]}>
                {tab.title || "New tab"}
              </Text>
            </Pressable>
          ))}
          <Pressable disabled={!state} onPress={() => void run("tabs.create", {})}>
            <Text style={{ ...foreground, padding: 8 }}>+</Text>
          </Pressable>
          <Pressable disabled={!state} onPress={() => void run("tabs.close", {})}>
            <Text style={{ ...foreground, padding: 8 }}>×</Text>
          </Pressable>
        </ScrollView>
      )}
      {error && (
        <Text accessibilityRole="alert" style={{ color: theme.colors.statusDanger, padding: 8 }}>
          {error}
        </Text>
      )}
      {local ? (
        <View ref={host} style={{ flex: 1, minHeight: 100 }} />
      ) : (
        <Pressable
          ref={mirror.view}
          style={[
            { flex: 1, overflow: "hidden" },
            layout.platform === "web" ? ({ touchAction: "none" } as ViewStyle) : null,
          ]}
          onLayout={(event) => setImageSize(event.nativeEvent.layout)}
          {...mirror.touchHandlers}
          onPress={layout.platform === "web" ? mirror.onMousePress : undefined}
        >
          <View
            pointerEvents="none"
            style={{
              position: "absolute", top: 0, right: 0, bottom: 0, left: 0,
              transform: [
                { translateX: mirror.zoom.x },
                { translateY: mirror.zoom.y },
                { scale: mirror.zoom.scale },
              ],
            }}
          >
            {buffer.layers.map((layer) => layer ? (
              <BrowserFrameImage
                key={layer.ticket}
                ticket={layer.ticket}
                source={layer.source}
                visible={buffer.front !== null && buffer.layers[buffer.front]?.ticket === layer.ticket}
                label="Live native browser"
                x={0}
                y={0}
                width={imageSize.width}
                height={imageSize.height}
                cornerRadius={0}
                settled={settled}
                retry={retryFrame}
              />
            ) : null)}
          </View>
          {empty && (
            <View
              pointerEvents="none"
              style={{ position: "absolute", top: 0, bottom: 0, left: 0, right: 0,
                backgroundColor: theme.colors.surface0, alignItems: "center", justifyContent: "center", padding: 16 }}
            >
              <Text style={foreground}>No website open</Text>
              <Text style={{ color: theme.colors.foregroundMuted, marginTop: 8 }}>
                Enter an address and press Go.
              </Text>
            </View>
          )}
          {!frame && !empty && (
            <Text style={{ ...foreground, padding: 16 }}>Waiting for the desktop browser…</Text>
          )}
        </Pressable>
      )}
      {!local && (
        <View style={{ flexDirection: "row", gap: 8, padding: 8 }}>
          <TextInput
            accessibilityLabel="Type in browser"
            placeholder="Type in browser"
            value={text}
            onChangeText={setText}
            style={{
              ...foreground,
              flex: 1,
              borderWidth: 1,
              borderColor: theme.colors.border,
              padding: 8,
            }}
          />
          <Pressable
            onPress={() => {
              void run("input", {
                kind: "type",
                text,
                generation: state?.generation,
                browserId: state?.browserId,
              });
              setText("");
            }}
          >
            <Text style={foreground}>Send</Text>
          </Pressable>
          <Pressable
            onPress={() =>
              void run("input", {
                kind: "key",
                key: "Enter",
                generation: state?.generation,
                browserId: state?.browserId,
              })
            }
          >
            <Text style={foreground}>Enter</Text>
          </Pressable>
        </View>
      )}
      <Text style={{ color: theme.colors.foregroundMuted, padding: 6, fontSize: 11 }}>
        {local
          ? "Native Chromium"
          : `Live desktop broadcast${layout.compact ? "" : " · same browser session"}`}{" "}
        · Shared control · {state?.title || state?.url || "No page"}
        {local && state && !state.cdp ? " · Update Paseo Desktop for full DevTools" : ""}
      </Text>
    </View>
  );
}
