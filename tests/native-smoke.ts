import assert from "node:assert/strict";
import { createServer } from "node:http";
import { existsSync } from "node:fs";
import { mkdtemp, writeFile, rm, readFile, mkdir } from "node:fs/promises";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { spawn } from "node:child_process";
import { build } from "esbuild";
import puppeteer from "puppeteer-core";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { NativeRelay } from "../server/native/relay";
import { createPrivateVirtualDisplay } from "../server/workspace/virtual-display";

const binary = process.env.PASEO_ELECTRON_BINARY;
if (!binary) throw Error("Set PASEO_ELECTRON_BINARY to an Electron executable");
const checkout = resolve(process.env.PASEO_CHECKOUT ?? "../paseo");
const directory = await mkdtemp(join(tmpdir(), "paseo-native-smoke-"));
const relay = new NativeRelay();
await relay.listen();
const output = await build({
  entryPoints: ["tests/native/panel.jsx"],
  bundle: true,
  write: false,
  format: "iife",
  platform: "browser",
  jsx: "automatic",
  define: { "process.env.NODE_ENV": '"production"', global: "globalThis" },
  alias: {
    "react-native": "react-native-web",
    "@getpaseo/plugin/client": resolve("tests/ui/host-hooks.jsx"),
    "@getpaseo/plugin/client/ui": resolve("tests/ui/host-ui.jsx"),
  },
});
const errors: string[] = [];
let hideRequested = false;
let mirrorRequested = false;
let stallRequested = false;
let popupClosed = false;
let hostReceivedClick = false;
let desktopMirror: { decoded: boolean; hasGuest: boolean; hasDevTools: boolean; hasBridge: boolean } | undefined;
let mobileInputs = 0;
const rpc: any = {
  "native.presence": () => relay.presence(),
  "native.exchange": (input: any) => relay.exchange(input),
  "native.watch": (input: any) =>
    relay.watch(input.workspaceId, input.viewerId, input.afterSequence),
  "native.control": (input: any) =>
    relay.control(input.workspaceId, input.viewerId, true, input.action),
  "native.action": async (input: any) => {
    if (input.operation === "input") mobileInputs++;
    return relay.action(input);
  },
};
const http = createServer(async (req, res) => {
  try {
    if (req.url === "/desktop-test-command") {
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ hide: hideRequested, mirror: mirrorRequested, stall: stallRequested }));
      hideRequested = false;
      mirrorRequested = false;
      stallRequested = false;
      return;
    }
    if (req.url === "/desktop-mirror-result" && req.method === "POST") {
      let body = "";
      for await (const chunk of req) body += chunk;
      desktopMirror = JSON.parse(body);
      res.end();
      return;
    }
    if (req.url === "/popup-closed" || req.url === "/host-clicked") {
      if (req.url === "/popup-closed") popupClosed = true;
      else hostReceivedClick = true;
      res.end();
      return;
    }
    if (req.url === "/login") {
      res.end(`<!doctype html><title>Sign in</title>
        <button style="width:160px;height:64px" id="login">Sign in</button>
        <script>
          let popup;
          login.onclick = () => {
            popup = window.open("http://localhost:" + location.port + "/provider", "sign-in", "popup,width=480,height=560")
          }
          window.addEventListener("message", e => {
            if (e.source === popup && e.origin === location.origin && e.data === "success")
              location.replace("/signed-in")
          })
        </script>`);
      return;
    }
    if (req.url === "/provider") {
      res.end(`<!doctype html><title>Provider</title>
        <script>setTimeout(() => location.replace("${url}/return"), 200)</script>`);
      return;
    }
    if (req.url === "/return") {
      res.end(`<!doctype html><script>opener.postMessage("success", location.origin); window.close()</script>`);
      return;
    }
    if (req.url === "/signed-in") {
      res.end(`<!doctype html><title>Signed in</title>
        <button style="width:160px;height:64px" onclick="this.textContent='Clicked'">Continue</button>`);
      return;
    }
    if (req.url === "/app.js") {
      res.setHeader("Content-Type", "application/javascript");
      res.end(output.outputFiles[0].contents);
      return;
    }
    if (req.url === "/rpc") {
      let body = "";
      for await (const chunk of req) body += chunk;
      const { name, input } = JSON.parse(body);
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify(await rpc[name](input)));
      return;
    }
    if (req.url === "/fixture") {
      res.end(
        '<!doctype html><title>Native session</title><h1>Real native Chromium</h1><button onclick="this.textContent=\'Native click\'">Click me</button><output></output><script>function tick(t){if(location.hash==="#photos"){document.body.style.background="#1857da";return}document.querySelector("output").textContent=Math.floor(t);requestAnimationFrame(tick)}requestAnimationFrame(tick)</script>',
      );
      return;
    }
    res.end(
      '<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><style>html,body,#root{margin:0;width:100%;height:100%;display:flex;flex-direction:column}</style><div id="root"></div><script src="/app.js"></script>',
    );
  } catch (error) {
    errors.push(String(error));
    res
      .writeHead(400, { "Content-Type": "application/json" })
      .end(JSON.stringify({ error: String(error) }));
  }
});
await new Promise<void>((resolve) => http.listen(0, "127.0.0.1", resolve));
const address = http.address();
assert.ok(address && typeof address === "object");
const url = `http://127.0.0.1:${address.port}`;
await writeFile(
  join(directory, "preload.cjs"),
  `const {contextBridge,ipcRenderer}=require('electron');
  let stalled=false;
  ipcRenderer.on('stall-frame-reads',()=>{stalled=true});
  // The app normally acknowledges the Desktop pointer focus guard.
  let composing=false;
  window.addEventListener('compositionstart',()=>{composing=true},true);
  window.addEventListener('compositionend',()=>{composing=false},true);
  ipcRenderer.on('paseo:event:browser-focus-guard',(_, {token,active})=>{
    if(active)ipcRenderer.send('paseo:browser:focus-guard-ready',{token,composing});
  });
  contextBridge.exposeInMainWorld('paseoDesktop',{invoke:async()=>({serverId:'test'}),browser:{
    profilePartition:'persist:paseo-browser',
    registerAttachedBrowser:input=>ipcRenderer.invoke('register',input),
    unregisterWorkspaceBrowser:id=>ipcRenderer.invoke('unregister',id),
    captureNativeFrame:input=>stalled?new Promise(()=>{}):ipcRenderer.invoke('paseo:browser:native-frame',input),
    sendNativeCommand:input=>ipcRenderer.invoke('paseo:browser:native-command',input),
    readNativeEvents:input=>ipcRenderer.invoke('paseo:browser:native-events',input),
    executeAutomationCommand:(input,context)=>ipcRenderer.invoke('paseo:browser:execute-automation-command',input,context)
  }});`,
);
const features = join(checkout, "packages/desktop/src/features");
const registration = join(features, "browser-automation/register.ts");
const main = `import {app,BrowserWindow,ipcMain,session,webContents} from 'electron';
import {registerBrowserAutomationIpc} from ${JSON.stringify(existsSync(registration) ? registration : join(features, "browser-automation/ipc.ts"))};
import {decideBrowserWindowOpenRequest} from ${JSON.stringify(join(features, "browser-webviews/window-open.ts"))};
import {registerAttachedPaseoBrowser,unregisterPaseoBrowserFromHost} from ${JSON.stringify(join(checkout, "packages/desktop/src/features/browser-webviews/index.ts"))};
app.setPath('userData',${JSON.stringify(join(directory, "profile"))});app.on('window-all-closed',()=>app.quit());
app.whenReady().then(async()=>{registerBrowserAutomationIpc();
ipcMain.handle('register',(event,input)=>{const ok=registerAttachedPaseoBrowser({...input,sender:event.sender,profileSession:session.fromPartition('persist:paseo-browser'),sessionFromPartition:partition=>session.fromPartition(partition),findWebContents:id=>webContents.fromId(id)});if(!ok)throw Error('Guest registration failed');});
ipcMain.handle('unregister',(event,id)=>unregisterPaseoBrowserFromHost(event.sender.id,id));
const newWindow=()=>new BrowserWindow({show:true,width:1280,height:900,webPreferences:{webviewTag:true,preload:${JSON.stringify(join(directory, "preload.cjs"))},sandbox:true,contextIsolation:true,nodeIntegration:false,backgroundThrottling:false}});
const window=newWindow();
window.webContents.on('did-attach-webview',(_,guest)=>{
  guest.setWindowOpenHandler(details=>{
    const decision=decideBrowserWindowOpenRequest({...details,hasPostBody:!!details.postBody});
    if(decision.kind!=='popup')return {action:'deny'};
    return {action:'allow',overrideBrowserWindowOptions:{
      parent:window,webPreferences:{session:guest.session,sandbox:true,contextIsolation:true,nodeIntegration:false,webviewTag:false}
    }};
  });
  guest.on('did-create-window',popup=>popup.once('closed',async()=>{
    await fetch(${JSON.stringify(url + "/popup-closed")});
    const host=window.webContents;
    const point=await host.executeJavaScript(\`new Promise(resolve=>requestAnimationFrame(()=>{
      const field=document.querySelector('[aria-label="Native browser address"]');
      field.addEventListener('click',()=>fetch('/host-clicked'),{once:true});
      const box=field.getBoundingClientRect();
      resolve({x:Math.round(box.left+15),y:Math.round(box.top+10)});
    }))\`);
    for(const type of ['mouseMove','mouseDown','mouseUp'])
      host.sendInputEvent({...point,type,button:'left',clickCount:1});
  }));
});
window.webContents.on('console-message',(...args)=>console.log('RENDERER',...args.slice(1)));window.webContents.on('did-fail-load',(...args)=>console.log('LOAD FAILED',...args.slice(1)));setTimeout(async()=>console.log('STATE',await window.webContents.executeJavaScript('JSON.stringify({text:document.body.innerText,html:document.body.innerHTML.slice(0,1500),host:!!globalThis.paseoDesktop})')),2000);
await window.loadURL(${JSON.stringify(url)});
setInterval(async()=>{
  const result=await(await fetch(${JSON.stringify(url + "/desktop-test-command")})).json();
  if(result.hide){await window.webContents.executeJavaScript('globalThis.nativeTestHide()');window.hide();}
  if(result.stall)window.webContents.send('stall-frame-reads');
  if(result.mirror){
    const mirror=newWindow();
    await mirror.loadURL(${JSON.stringify(url)});
    try {
      let snapshot;
      for(let i=0;i<100;i++){
        snapshot=await mirror.webContents.executeJavaScript(\`({
          decoded: [...document.images].some(image => image.alt === 'Live native browser' && image.naturalWidth > 0),
          hasGuest: !!document.querySelector('webview'),
          hasDevTools: !!document.querySelector('[aria-label="Open Chrome DevTools"]'),
          hasBridge: !!globalThis.paseoDesktop?.browser,
        })\`);
        if(snapshot.decoded)break;
        await new Promise(resolve=>setTimeout(resolve,100));
      }
      await fetch(${JSON.stringify(url + "/desktop-mirror-result")},{method:'POST',body:JSON.stringify(snapshot)});
    } finally { mirror.close(); }
  }
},100);});
`;
await build({
  stdin: { contents: main, resolveDir: process.cwd(), sourcefile: "native-main.ts" },
  nodePaths: [resolve("node_modules")],
  bundle: true,
  platform: "node",
  format: "esm",
  external: ["electron"],
  alias: {
    "@getpaseo/protocol/browser-native": join(checkout, "packages/protocol/src/browser-native.ts"),
    "@getpaseo/protocol/browser-automation/rpc-schemas": join(checkout, "packages/protocol/src/browser-automation/rpc-schemas.ts"),
  },
  outfile: join(directory, "main.mjs"),
});
const display = await createPrivateVirtualDisplay();
assert.ok(display, "Native test needs Xvfb");
const env: NodeJS.ProcessEnv = { ...process.env, ...display.launchEnvironment };
delete env.ELECTRON_RUN_AS_NODE;
const child = spawn(
  binary,
  [join(directory, "main.mjs"), "--no-sandbox", "--disable-gpu", "--ozone-platform=x11"],
  { env, stdio: ["ignore", "pipe", "pipe"] },
);
let log = "";
child.on("error", (error) => {
  log += "SPAWN ERROR " + String(error);
});
child.on("exit", (code, signal) => {
  log += "EXIT " + code + " " + signal;
});
child.stdout.on("data", (data) => (log += String(data)));
child.stderr.on("data", (data) => (log += String(data)));
let mobile: Awaited<ReturnType<typeof puppeteer.launch>> | undefined;
let mcp: Client | undefined;
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
try {
  for (let i = 0; i < 400 && !relay.watch("native-test", "test-native-monitor", 0).state; i++) {
    if (child.exitCode !== null) throw Error(log);
    await pause(100);
  }
  assert.ok(relay.watch("native-test", "test-native-monitor", 0).state, log);
  const ticket = relay.ticket("native-test", "agent");
  mcp = new Client({ name: "native-smoke", version: "1" });
  await mcp.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: [resolve("node_modules/tsx/dist/cli.mjs"), resolve("server/native/mcp-entry.ts")],
      env: { PASEO_BROWSER_NATIVE_URL: ticket.url, PASEO_BROWSER_NATIVE_TOKEN: ticket.token },
      stderr: "inherit",
    }),
  );
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const result: any = await mcp!.callTool({ name, arguments: args });
    assert.ok(!result.isError, JSON.stringify(result));
    return JSON.parse(result.content[0].text);
  };
  await call("native_browser_open", { url: `${url}/login` });
  const loginTab = relay.watch("native-test", "test-native-monitor", 0).state;
  assert.ok(loginTab);
  await call("native_browser_cursor", { x: 40, y: 30, action: "click" });
  for (let attempt = 0; attempt < 100; attempt++) {
    const { state, frame } = relay.watch("native-test", "test-native-monitor", 0);
    if (popupClosed && hostReceivedClick && state?.title === "Signed in" && frame) break;
    await pause(100);
  }
  assert.ok(popupClosed, "The sign-in popup closed itself");
  assert.ok(hostReceivedClick, "The host painted and received a click after popup dismissal");
  const signedIn = relay.watch("native-test", "test-native-monitor", 0);
  assert.equal(signedIn.state?.url, url + "/signed-in");
  assert.equal(signedIn.state.title, "Signed in");
  assert.equal(signedIn.frame?.browserId, loginTab.browserId);
  assert.equal(signedIn.frame.generation, signedIn.state.generation);
  assert.ok(signedIn.frame.generation > loginTab.generation);
  await call("native_browser_cursor", { x: 40, y: 30, action: "click" });
  assert.equal(await call("evaluate_script", {
    function: '() => document.querySelector("button").textContent',
  }), "Clicked");
  await call("native_browser_open", { url: `${url}/fixture` });
  for (let i = 0; i < 40; i++) {
    if (relay.watch("native-test", "test-native-monitor", 0).state?.canGoBack) break;
    await pause(50);
  }
  assert.equal(relay.watch("native-test", "test-native-monitor", 0).state?.canGoBack, true);
  await call("evaluate_script", { function: `() => {
    (document.modelContext ?? navigator.modelContext).registerTool({
      name: "native_echo", description: "Echo", execute: async () => ({message: "native WebMCP works"})
    });
  }` });
  const registry = await call("list_webmcp_tools");
  const echo = registry.tools.find((tool: { name: string }) => tool.name === "native_echo");
  assert.ok(echo?.frameId, JSON.stringify(registry));
  const invoked = await call("execute_webmcp_tool", {toolName: echo.name, frameId: echo.frameId, input: "{}"});
  assert.match(JSON.stringify(invoked.output), /native WebMCP works/);
  await call("native_browser_cursor", { x: 40, y: 50 });
  assert.equal(await call("evaluate_script", { function: '() => Boolean(window.__paseoAgentCursor?.isConnected)' }), true);
  await call("evaluate_script", { function: `() => {
    const marker = window.__paseoAgentCursor;
    marker.getBoundingClientRect();
    window.cursorMovement = new Promise(resolve => {
      marker.addEventListener("transitionrun", () => {
        const start = marker.getBoundingClientRect();
        marker.addEventListener("transitionend", () => {
          const end = marker.getBoundingClientRect();
          resolve({ fromX: start.x, toX: end.x, toY: end.y });
        }, { once: true });
      }, { once: true });
      setTimeout(() => resolve(null), 2000);
    });
  }` });
  await call("native_browser_cursor", { x: 240, y: 150 });
  const movement = await call("evaluate_script", { function: "() => window.cursorMovement" });
  assert.ok(movement && movement.fromX >= 40 && movement.fromX < 240,
    "Cursor travels between coordinates in a Chromium transition");
  assert.equal(movement.toX, 240);
  assert.equal(movement.toY, 150);
  const inspection = await call("browser_inspect", { selector: "h1", properties: ["display", "font-size"] });
  assert.match(inspection.html, /Real native Chromium/);
  assert.equal(inspection.computedStyle.display, "block");
  const { root: domRoot } = await call("browser_dom", { action: { kind: "document" } });
  const { nodeId: headingNode } = await call("browser_dom", { action: { kind: "query", nodeId: domRoot.nodeId, selector: "h1" } });
  const styles = await call("browser_css", { action: { kind: "matched", nodeId: headingNode } });
  assert.ok(Array.isArray(styles.matchedCSSRules));
  await call("browser_cookies", {
    action: "set",
    cookies: [{ name: "native_session", value: "same-profile", url, httpOnly: true }],
  });
  const cookies = await call("browser_cookies", { action: "get" });
  assert.equal(
    cookies.cookies.find((cookie: any) => cookie.name === "native_session").httpOnly,
    true,
  );
  assert.equal(
    await call("evaluate_script", { function: '() => document.querySelector("h1").textContent' }),
    "Real native Chromium",
  );
  assert.ok(
    !(await call("evaluate_script", { function: "() => document.cookie" })).includes(
      "native_session",
    ),
  );
  const snapshot = await call("native_browser_automation", { name: "snapshot" });
  assert.match(JSON.stringify(snapshot), /Real native Chromium/);
  const ref = /button "Click me" \[ref=([^\]]+)\]/.exec(snapshot.snapshot)?.[1];
  assert.ok(ref, "Native snapshot exposes the button ref");
  const hover = await call("native_browser_cursor", { ref });
  assert.equal(hover.command, "hover");
  const click = await call("native_browser_cursor", { ref, action: "click" });
  const cursor = await call("evaluate_script", {
    function: `() => {
      const marker = window.__paseoAgentCursor;
      if (marker?.isConnected) {
        const target = new DOMMatrix(marker.style.transform);
        return { x: target.m41, y: target.m42 };
      }
    }`,
  });
  assert.ok(cursor && Math.abs(cursor.x - click.x) < 0.01 && Math.abs(cursor.y - click.y) < 0.01,
    "A native click places the cursor at the clicked coordinates");
  assert.equal(await call("evaluate_script", {
    function: '() => document.querySelector("button").textContent',
  }), "Native click");
  await call("evaluate_script", {
    function: '() => { document.querySelector("button").textContent = "Click me"; }',
  });
  const screenshot: any = await mcp.callTool({
    name: "native_browser_automation",
    arguments: { name: "screenshot", args: {} },
  });
  assert.ok(!screenshot.isError, JSON.stringify(screenshot));
  assert.equal(screenshot.content[0].type, "image");
  await call("cdp_send", { method: "Runtime.enable" });
  await call("cdp_send", { method: "Page.enable" });
  const waitForEvent = async (method: string) => {
    for (let attempt = 0; attempt < 40; attempt++) {
      const result = await call("cdp_events", { method });
      if (result.events.length) return result.events[0];
      await pause(100);
    }
    throw Error(`Missing native event ${method}`);
  };
  const prompted = call("cdp_send", { method: "Runtime.evaluate", params: { expression: "confirm('Native DevTools confirm')", returnByValue: true } });
  await waitForEvent("Page.javascriptDialogOpening");
  await call("browser_dialog", { accept: true, promptText: "native reply" });
  assert.equal((await prompted).result.value, true);
  await call("cdp_send", { method: "Debugger.enable" });
  const paused = call("cdp_send", { method: "Runtime.evaluate", params: { expression: "(() => { const local = 42; debugger; return local; })()", returnByValue: true } });
  const pausedEvent = await waitForEvent("Debugger.paused");
  const pausedTabs = await call("shared_browser_tabs");
  assert.equal(pausedTabs.selected, loginTab.browserId, "Tab management is available while the page is paused");
  const pausedFrame = pausedEvent.params.callFrames[0];
  const localValue = await call("cdp_send", { method: "Debugger.evaluateOnCallFrame", params: { callFrameId: pausedFrame.callFrameId, expression: "local", returnByValue: true } });
  assert.equal(localValue.result.value, 42);
  const scope = pausedFrame.scopeChain.find((item: any) => item.type === "local");
  const locals = await call("cdp_send", { method: "Runtime.getProperties", params: { objectId: scope.object.objectId } });
  assert.ok(locals.result.some((item: any) => item.name === "local" && item.value.value === 42));
  await call("cdp_send", { method: "Debugger.resume" });
  assert.equal((await paused).result.value, 42);
  await call("cdp_send", { method: "Debugger.disable" });
  const scopedCookies=await call("cdp_send",{method:"Storage.getCookies"});assert.ok(scopedCookies.cookies.some((cookie:any)=>cookie.name==='native_session'));
  const outside:any=await mcp.callTool({name:"cdp_send",arguments:{method:"Network.getAllCookies",params:{browserContextId:"other-context"}}});assert.equal(outside.isError,true);
  const targets = await call("cdp_send", { method: "Target.getTargets" });
  assert.equal(targets.targetInfos.length, 1);
  assert.ok(targets.targetInfos[0].url.startsWith(url));
  const firstTabs = await call("shared_browser_tabs");
  assert.equal(firstTabs.tabs.length, 1);
  await call("shared_browser_tab_open", { url: url + "/fixture" });
  assert.equal((await call("shared_browser_tabs")).tabs.length, 2);
  await call("shared_browser_tab_close");
  assert.equal((await call("shared_browser_tabs")).tabs.length, 1);
  const hostBrowserId = relay.watch("native-test", "test-native-monitor", 0).state?.browserId;
  assert.ok(hostBrowserId);
  mirrorRequested = true;
  for (let i = 0; i < 120 && !desktopMirror; i++) await pause(100);
  assert.deepEqual(desktopMirror, { decoded: true, hasGuest: false, hasDevTools: false, hasBridge: true });
  assert.equal(relay.watch("native-test", "test-native-monitor", 0).state?.browserId, hostBrowserId);
  const button = await call("evaluate_script", {
    function:
      '() => {const r=document.querySelector("button").getBoundingClientRect();return {x:r.x+r.width/2,y:r.y+r.height/2}}',
  });
  mobile = await puppeteer.launch({ executablePath: "/usr/bin/google-chrome", headless: true });
  const page = await mobile.newPage();
  await page.setViewport({ width: 390, height: 844, hasTouch: true });
  await page.goto(url);
  await page.waitForSelector('[aria-label="Live native browser"]', { timeout: 15_000 });
  await page.waitForFunction("Array.from(document.images).some(image=>image.naturalWidth>0)");
  hideRequested = true;
  await pause(500);
  const start = Date.now();
  const sequences = new Set<number>();const paintedFrames=new Set<string>();
  while (Date.now() - start < 3_000) {
    const frame = relay.watch("native-test", "test-native-monitor", 0).frame;
    if (frame){sequences.add(frame.sequence);paintedFrames.add(frame.data);}
    await pause(30);
  }
  assert.ok(paintedFrames.size>=15,`Native frames repeated stale pixels: ${paintedFrames.size}`);
  assert.ok(sequences.size >= 15, `Expected fresh MJPEG frames, got ${sequences.size}. ${log}`);
  const alongside: any = await mcp.callTool({
    name: "evaluate_script", arguments: { function: '() => document.title' },
  });
  assert.ok(!alongside.isError, 'Agent remains available while the mobile viewer interacts');
  await mkdir("artifacts", { recursive: true });
  await page.screenshot({ path: resolve("artifacts/native-mobile.png") });
  const mirror = await page.$('[aria-label="Live native browser"]');
  assert.ok(mirror);
  const bounds = await mirror.boundingBox();
  assert.ok(bounds);
  const current = relay.watch("native-test", "test-native-monitor", 0);
  assert.ok(current.frame && current.state);
  const { frame: displayed, state: desktopState } = current;
  function buttonPoint(rect: typeof bounds) {
    assert.ok(rect);
    const scale = Math.min(rect.width / displayed.width, rect.height / displayed.height);
    const width = displayed.width * scale;
    const height = displayed.height * scale;
    return {
      x: rect.x + (rect.width - width) / 2 + button.x / desktopState.width * width,
      y: rect.y + (rect.height - height) / 2 + button.y / desktopState.height * height,
    };
  }
  await page.touchscreen.tap(bounds.x + bounds.width / 2, bounds.y + 4);
  const touch = await page.createCDPSession();
  const center = { x: bounds.x + bounds.width / 2, y: bounds.y + bounds.height / 2 };
  const pair = (radius: number) => [
    { x: center.x - radius, y: center.y, id: 1 },
    { x: center.x + radius, y: center.y, id: 2 },
  ];
  async function pinch(from: number, to: number) {
    await touch.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: pair(from) });
    await touch.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: pair(to) });
    await touch.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
  }
  await pinch(40, 80);
  await page.waitForFunction((width) =>
    Array.from((globalThis as any).document.querySelectorAll('[aria-label="Live native browser"]'))
      .some((image: any) => image.getBoundingClientRect().width > width * 1.8), {}, bounds.width);
  assert.equal(mobileInputs, 0, "Letterbox taps and pinches do not send page clicks");
  const visible = await page.$('[aria-label="Live native browser"]');
  const zoomed = buttonPoint(await visible!.boundingBox());
  // The fixture's button is near the top left. Pan it back into the clipped window.
  if (zoomed.x < bounds.x || zoomed.y < bounds.y) {
    const dx = Math.max(0, bounds.x + 25 - zoomed.x);
    const dy = Math.max(0, bounds.y + 25 - zoomed.y);
    await touch.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ ...center, id: 1 }] });
    await touch.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x: center.x + dx, y: center.y + dy, id: 1 }] });
    await touch.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
  }
  const zoomedImage = await page.$('[aria-label="Live native browser"]');
  const tap = buttonPoint(await zoomedImage!.boundingBox());
  await page.touchscreen.tap(tap.x, tap.y);
  await pause(500);

  assert.equal(
    await call("evaluate_script", {
      function: '() => document.querySelector("button").textContent',
    }),
    "Native click",
  );
  assert.equal(mobileInputs, 1, "Only the tap on zoomed content reaches Chromium");
  await pinch(80, 40);
  await page.waitForFunction((width) =>
    Array.from((globalThis as any).document.querySelectorAll('[aria-label="Live native browser"]'))
      .some((image: any) => Math.abs(image.getBoundingClientRect().width - width) < 1), {}, bounds.width);
  assert.equal(mobileInputs, 1, "Pinching back to fit does not send a page click");
  // React Native Web keeps a transparent <img> in each of two layers.
  // Only the parent of the committed front image is visible.
  const frontImage = `Array.from(document.images).find(image =>
    image.alt === 'Live native browser' && image.naturalWidth &&
    getComputedStyle(image.parentElement).opacity === '1')`;
  const white = await page.evaluate(`(() => {
    const image = ${frontImage};
    const canvas = document.createElement('canvas');
    canvas.width = image.naturalWidth;
    canvas.height = image.naturalHeight;
    const context = canvas.getContext('2d');
    context.drawImage(image, 0, 0);
    const bytes = context.getImageData(0, 0, canvas.width, canvas.height).data;
    let count = 0;
    for (let i = 0; i < bytes.length; i += 4)
      if (bytes[i] > 230 && bytes[i+1] > 230 && bytes[i+2] > 230) count++;
    return count / (bytes.length / 4);
  })()`);
  assert.ok(Number(white)>0.5,`Parked native page lost its painted content: white fraction=${white}`);
  // A stalled bridge must not hold the mirror on the previous page after
  // same-document navigation. Check the decoded mobile image, not just the URL.
  stallRequested = true;
  for (let i = 0; i < 40 && stallRequested; i++) await pause(50);
  assert.equal(stallRequested, false);
  const photos = url + "/fixture#photos";
  const addressBar = await page.waitForSelector('[aria-label="Native browser address"]');
  assert.ok(addressBar);
  await addressBar.click({ clickCount: 3 });
  await page.keyboard.type(photos);
  await page.keyboard.press("Enter");
  await page.waitForFunction(`(() => {
    const image = ${frontImage};
    if (!image) return false;
    const context = document.createElement('canvas').getContext('2d');
    context.drawImage(image, 0, 0, 1, 1);
    const [r,g,b] = context.getImageData(0, 0, 1, 1).data;
    return r < 90 && g < 150 && b > 160;
  })()`, { timeout: 16_000 });
  const recovered = relay.watch("native-test", "test-native-monitor", 0);
  assert.equal(recovered.state?.browserId, desktopState.browserId);
  assert.equal(recovered.state?.url, photos);
  assert.ok(recovered.state.generation > desktopState.generation);
  assert.equal(recovered.error, null);
  assert.deepEqual(errors, []);
  console.log(
    `PASS: native Electron WebView, sign-in popup and host input, native snapshots/screenshots/tabs, DOM/CSS, CDP/HttpOnly cookies, dialog replies and debugger resume, parked-pane mobile mirror, touch and stalled capture recovery;  ${sequences.size} fresh frames/3s; human and agent input share the same session.`,
  );
} catch (error) {
  console.error(log.slice(-10_000));
  throw error;
} finally {
  await mcp?.close();
  await mobile?.close();
  child.kill("SIGTERM");
  await new Promise<void>((resolve) => {
    if (child.exitCode !== null) resolve();
    else child.once("exit", () => resolve());
  });
  await display.stop();
  http.closeAllConnections();
  await new Promise<void>((resolve) => http.close(() => resolve()));
  await relay.close();
  await rm(directory, { recursive: true, force: true });
}
