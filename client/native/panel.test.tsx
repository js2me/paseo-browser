import { afterEach, beforeEach, expect, it, vi } from "vitest";

const fixture = vi.hoisted(() => ({
  slots: [] as any[], index: 0, effects: [] as (() => void)[],
  controller: null as string | null,
  watch: vi.fn(), control: vi.fn(), action: vi.fn(), remember: vi.fn(),
  reset: vi.fn(), receive: vi.fn(), discard: vi.fn(),
}));
vi.mock("react", async (original) => {
  const actual = await original<typeof import("react")>();
  const changed = (a: unknown[] | undefined, b: unknown[]) =>
    !a || a.length !== b.length || a.some((value, i) => !Object.is(value, b[i]));
  const memo = (fn: () => unknown, deps: unknown[]) => {
    const i = fixture.index++;
    if (!fixture.slots[i] || changed(fixture.slots[i].deps, deps))
      fixture.slots[i] = { value: fn(), deps };
    return fixture.slots[i].value;
  };
  return { ...actual,
    useMemo: memo, useCallback: (fn: unknown, deps: unknown[]) => memo(() => fn, deps),
    useRef: (initial: unknown) => {
      const i = fixture.index++;
      fixture.slots[i] ??= { current: initial };
      return fixture.slots[i];
    },
    useState: (initial: unknown) => {
      const i = fixture.index++;
      if (!fixture.slots[i]) fixture.slots[i] = { value: typeof initial === "function" ? initial() : initial };
      return [fixture.slots[i].value, (value: unknown) => {
        fixture.slots[i].value = typeof value === "function" ? value(fixture.slots[i].value) : value;
      }];
    },
    useEffect: (effect: () => void, deps: unknown[]) => {
      const i = fixture.index++;
      if (!fixture.slots[i] || changed(fixture.slots[i].deps, deps)) {
        fixture.slots[i] = { deps };
        fixture.effects.push(effect);
      }
    },
  };
});
vi.mock("react-native", () => ({
  AppState: { currentState: "active", addEventListener: () => ({ remove() {} }) },
  StyleSheet: { create: (styles: unknown) => styles },
  View: "View", Text: "Text", Pressable: "Pressable", TextInput: "TextInput", ScrollView: "ScrollView",
}));
vi.mock("@getpaseo/plugin/client", () => ({
  useTabState: () => [{ url: "about:blank" }, fixture.remember],
  useRpc: (contract: {name: string}) => ({
    "native.watch": fixture.watch, "native.control": fixture.control, "native.action": fixture.action,
  })[contract.name],
}));
vi.mock("../workspace/web", () => ({ nativeDesktopBrowserApi: () => null, nativeTouchPoint: () => null }));
vi.mock("../workspace/browser-frame-image", () => ({ BrowserFrameImage: () => null }));
vi.mock("../workspace/use-browser-frame-buffer", () => ({
  useBrowserFrameBuffer: () => ({
    buffer: {layers:[],front:null}, frame:null, receive:fixture.receive, reset:fixture.reset,
    settled:() => {}, discardObsoletePending:fixture.discard,
  }),
}));
import { NativeBrowserPanel } from "./panel";

let tree: any;
const props = { host: { id: "host" }, workspaceId:"workspace", tab:{}, theme:{colors:{}}, layout:{compact:true} } as any;
function render(panelProps = props) {
  fixture.index = 0; fixture.effects = [];
  tree = NativeBrowserPanel(panelProps);
  for (const effect of fixture.effects) effect();
}
function nodes(node: any): any[] {
  if (Array.isArray(node)) return node.flatMap(nodes);
  return node?.props ? [node, ...nodes(node.props.children)] : [];
}
const find = (test: (props: any) => boolean) => nodes(tree).find(node => test(node.props))?.props;
const address = () => find(p => p.accessibilityLabel === "Native browser address");
const go = () => find(p => p.accessibilityLabel === "Open website");
const alert = () => find(p => p.accessibilityRole === "alert")?.children;
async function tick(ms = 0) {
  await vi.advanceTimersByTimeAsync(ms);
  render();
}
beforeEach(async () => {
  vi.useFakeTimers(); vi.clearAllMocks(); fixture.slots = []; fixture.controller = null;
  fixture.watch.mockImplementation(async () => ({
    connected:true, controller:fixture.controller, frame:null, error:null,
    state:{ browserId:"browser",url:"about:blank",title:"about:blank",generation:1 },
  }));
  fixture.control.mockImplementation(async ({viewerId,action}) => {
    fixture.controller = action === "acquire" ? viewerId : null;
    return {controller:fixture.controller};
  });
  fixture.action.mockResolvedValue({});
  render(); await tick();
});
afterEach(() => vi.useRealTimers());

it("shows an empty tab and waits for an address without a control handoff", () => {
  expect(address().value).toBe("");
  expect(address().placeholder).toBe("Enter website address");
  expect(go().disabled).toBe(true);
  expect(find(p => p.children === "No website open")).toBeDefined();
  expect(find(p => p.children === "Take control")).toBeUndefined();
});

function watchOnce(url: string | null, browserId = "original") {
  fixture.watch.mockResolvedValueOnce({
    connected: url !== null, frame: null, error: null,
    state: url ? { browserId, url, title: "", generation: 1 } : null,
  });
  return tick(66);
}

it("offers the lost page on a replacement host without replaying navigation", async () => {
  const url = "https://example.test/account#photos";
  await watchOnce(url);
  await watchOnce(null);
  expect(address().value).toBe(url);
  expect(go().disabled).toBe(true);
  await watchOnce("about:blank", "replacement");
  expect(address().value).toBe(url);
  expect(go().disabled).toBe(false);
  expect(fixture.action).not.toHaveBeenCalled();
  go().onPress();
  await tick();
  expect(fixture.action).toHaveBeenCalledWith(expect.objectContaining({ operation: "navigate", input: { url } }));
  await watchOnce("https://example.test/home", "replacement");
  expect(address().value).toBe("https://example.test/home");
  await watchOnce("about:blank", "new-tab");
  expect(address().value).toBe("");
});

it("clears the previous host's frame and address while waiting for the new host", async () => {
  await watchOnce("https://example.test/");
  const other = { ...props, host: { id: "other" } };
  fixture.watch.mockImplementationOnce(() => new Promise(() => {}));
  fixture.reset.mockClear();
  render(other);
  render(other);
  expect(fixture.reset).toHaveBeenCalledOnce();
  expect(address().value).toBe("");
  expect(go().disabled).toBe(true);
});

it("keeps a typed draft through disconnection and ignores recovery on a new tab", async () => {
  await watchOnce("https://example.test/");
  await watchOnce(null);
  await watchOnce("about:blank", "replacement");
  await watchOnce("about:blank", "new-tab");
  expect(address().value).toBe("");
  await watchOnce("https://example.test/", "new-tab");
  address().onChangeText("my draft");
  await watchOnce(null);
  await watchOnce("about:blank", "replacement-2");
  expect(address().value).toBe("my draft");
  expect(fixture.action).not.toHaveBeenCalled();
});

it.each(["?code=example&state=opaque", "#access_token=example"])(
  "does not remember or restore an authorization result (%s)", async (suffix) => {
    await watchOnce("https://example.test/return" + suffix);
    await watchOnce(null);
    await watchOnce("about:blank", "replacement");
    expect(address().value).toBe("");
    expect(fixture.remember).not.toHaveBeenCalled();
    expect(fixture.action).not.toHaveBeenCalled();
  },
);

it("submits navigation while another participant is active", async () => {
  fixture.controller = "agent";
  await tick(200);
  address().onChangeText("https://example.com"); render();
  address().onSubmitEditing(); await tick();
  expect(fixture.action).toHaveBeenCalledWith(expect.objectContaining({ operation: "navigate", input: { url: "https://example.com" } }));
  expect(fixture.control).not.toHaveBeenCalled();
});

it("enables Go directly and keeps navigation errors visible during healthy polling", async () => {
  expect(go().disabled).toBe(true);
  address().onChangeText("https://example.com"); render();
  expect(go().disabled).toBe(false);
  fixture.action.mockRejectedValueOnce(new Error("Navigation failed"));
  go().onPress(); await tick();
  expect(alert()).toContain("Navigation failed");
  await tick(200);
  expect(alert()).toContain("Navigation failed");
  expect(fixture.action).toHaveBeenCalledTimes(1);
});

it("shows a registration failure alongside a navigation error without repeating it", async () => {
  const error = "Invalid attached browser registration";
  fixture.watch.mockResolvedValue({ connected: true, state: null, frame: null, error });
  await tick(66);
  expect(alert()).toBe(error);
  fixture.action.mockResolvedValueOnce({ result: null, error: "Navigation failed" });
  address().onSubmitEditing();
  await tick(66);
  expect(alert()).toBe(error + "\nNavigation failed");
  fixture.action.mockResolvedValueOnce({ result: null, error });
  address().onSubmitEditing();
  await tick(66);
  expect(alert()).toBe(error);
});

it("keeps the requested address and displays a relay timeout without resending navigation", async () => {
  const url = "https://example.test/#photos";
  address().onChangeText(url); render();
  fixture.action.mockResolvedValueOnce({ result: null, error: "Desktop is busy. The action was not sent." });
  go().onPress(); await tick(500);
  expect(address().value).toBe(url);
  expect(alert()).toBe("Desktop is busy. The action was not sent.");
  expect(fixture.action).toHaveBeenCalledOnce();
});
