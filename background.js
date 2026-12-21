importScripts("content/identity-runtime.js");
const NATIVE_HOST = "com.peekpin.bridge";
const EXTENSION_VERSION = "0.1.5";
const WEBSITE_URL = "https://peekpin.com";
const POPUP_PATH = "popup/popup.html";
// 后台例行重连的最短间隔：主应用没在运行时，宿主会马上退出，不能每次切窗口都试。
const PASSIVE_RETRY_MS = 30000;
// 宿主持久离线（已停止定时重连）后，切回窗口时的最低试探间隔。
const PASSIVE_OFFLINE_RETRY_MS = 5 * 60 * 1000;
// 点过「前往官网下载」后，切回浏览器时最多自动试探的次数与有效期，避免未安装时重新陷入无限轮询。
const AWAITING_INSTALL_MAX_RETRIES = 3;
const AWAITING_INSTALL_TTL_MS = 10 * 60 * 1000;
// 主应用要求开始选区时，等这个账号配置的窗口拿到焦点最多等多久（刚被切到前台时焦点可能还没到）。
const FOCUS_WAIT_MS = 800;
// 额外采集 Cookie 的相关接口域名数上限。
const MAX_RELATED_ORIGINS = 12;
// 重新同步登录时从页面读 Web Storage 的总大小上限（和 picker.js 钉住时一致）。
const MAX_STORAGE_BYTES = 256 * 1024;
// 用户亲手钉过的网站（origin → 最近一次钉住的时间）。主应用要求重新同步登录时只认这些网站，
// 其余一律拒绝：拿到本机通信桥的进程不能借扩展读走任意网站的登录态。存在 local 里，浏览器重启后旧卡片还能同步。
const SESSION_ORIGINS_KEY = "sessionOrigins";
const MAX_SESSION_ORIGINS = 500;
// 钉住时登记过的源标签页：主应用只能对这些标签页做拆窗、核对源页面。
const PIN_SOURCE_TABS_KEY = "pinSourceTabs";
const MAX_PIN_SOURCE_TABS = 200;
const MIRROR_ID_PATTERN = /^[A-Za-z0-9-]{1,64}$/;
// 在 hello 里告诉主应用本扩展支持哪些能力（和 PinBridge 的 BridgeCapability 一致）；主应用只对声明过的能力发新指令。
const CAPABILITIES = ["detachTab.confirm", "detachTab.verifySource", "detachTab.recheckSource", "collectSession.sourceTab",
  "openWebLink", "focusSourceTab"];

// 连接断开（主应用退出或重启）后定时重连：前 RECONNECT_FAST_ATTEMPTS 次每半分钟一次，
// 之后每 5 分钟一次，累计达到 RECONNECT_MAX_ATTEMPTS 后停止轮询，避免长期后台唤醒；
// 宿主未安装或被拒绝时直接停止定时重连。
const RECONNECT_ALARM = "peekpin-reconnect";
const RECONNECT_FAST_ATTEMPTS = 6;
const RECONNECT_MAX_ATTEMPTS = 12;
// 连接保持这么久没断就算连上了（主应用没在运行时宿主会马上退出）。
const CONNECTED_AFTER_MS = 5000;
// 被动检查（launchApp: false，如弹窗状态查询）时等待宿主快速退出的窗口。
const HOST_PROBE_MS = 250;
// 主动拉起（launchApp: true）时必须长于 PinNativeHost 的 3 秒等 socket 上限，
// 避免「已装未运行但启动失败」时假阳性；主应用收到 hello 后会立即回一帧 ping 提前结束等待。
const HOST_LAUNCH_PROBE_MS = 3500;

let nativePort = null;
let portReady = null;
let nativePortState = null;
let lastPassiveAttempt = 0;

/// 后台主动发起的异步任务不能留下未处理的 Promise 拒绝（Service Worker 关闭时调用 Chrome API 会 reject，
/// Chrome 会把未捕获拒绝记为扩展错误）。
function quiet(promise) {
  Promise.resolve(promise).catch((err) => {
    try { console.debug("[PeekPin] background task ignored:", err?.message || err); } catch {}
  });
}

function runResponder(task, sendResponse) {
  Promise.resolve().then(task).catch((err) => {
    try { sendResponse({ ok: false, error: String(err?.message || err) }); } catch {}
  });
}

chrome.runtime.onInstalled?.addListener(() => { quiet(pruneExpiredMirrorDescriptors()); });
chrome.runtime.onStartup?.addListener(() => { quiet(pruneExpiredMirrorDescriptors()); });

self.addEventListener("unhandledrejection", (event) => {
  try { console.debug("[PeekPin] unhandled rejection:", event.reason?.message || event.reason); } catch {}
  event.preventDefault();
});

function classifyDisconnectError(message) {
  const text = String(message || "");
  if (/not found/i.test(text) || /failed to start/i.test(text)) return "missing";
  if (/forbidden/i.test(text)) return "forbidden";
  return "offline";
}

function isPersistentHostMissing(state) {
  return state === "missing" || state === "forbidden";
}

// 首次安装时 onInstalled、hello 和选区提交会同时来要 profileID；
// 共用同一个进行中的 Promise，否则每路各生成一个 UUID，主应用会以 profile mismatch 拒绝钉网页。
let profileIDPromise = null;

function ensureProfileID() {
  if (!profileIDPromise) {
    profileIDPromise = (async () => {
      const stored = await chrome.storage.local.get("profileID");
      if (stored.profileID) return stored.profileID;
      const profileID = crypto.randomUUID();
      await chrome.storage.local.set({ profileID });
      return profileID;
    })();
    // 读写存储失败时不缓存失败结果，下次调用重试。
    profileIDPromise.catch(() => { profileIDPromise = null; });
  }
  return profileIDPromise;
}

/// 建立（或复用）到宿主的连接，返回 { port, state } 以便调用方只操作自己的端口状态。
function acquirePort(launchApp) {
  if (nativePort && portReady && nativePortState) {
    const state = nativePortState;
    return (async () => ({ port: await portReady, state }))();
  }
  const port = chrome.runtime.connectNative(NATIVE_HOST);
  let resolveDisconnect;
  let resolveConfirmed;
  const disconnectPromise = new Promise((resolve) => { resolveDisconnect = resolve; });
  const confirmedPromise = new Promise((resolve) => { resolveConfirmed = resolve; });
  const state = {
    port,
    confirmed: false,
    disconnected: false,
    handledDisconnect: false,
    disconnectHandledPromise: null,
    disconnectState: "offline",
    disconnectPromise,
    confirmedPromise,
    markConfirmed() {
      if (this.confirmed || this.disconnected) return;
      this.confirmed = true;
      resolveConfirmed(true);
    },
    markDisconnected(reason) {
      if (this.disconnected) return;
      this.disconnected = true;
      this.disconnectState = reason;
      resolveDisconnect(reason);
    }
  };
  const onPortFailed = (reason) => {
    state.markDisconnected(reason);
    if (nativePort === port) {
      nativePort = null;
      portReady = null;
      nativePortState = null;
    }
    if (!state.handledDisconnect) {
      state.handledDisconnect = true;
      state.disconnectHandledPromise = handleHostDisconnected(reason).catch((err) => {
        try { console.debug("[PeekPin] disconnect handler ignored:", err?.message || err); } catch {}
      });
    }
  };
  state.onPortFailed = onPortFailed;
  nativePort = port;
  nativePortState = state;
  port.onMessage.addListener((message) => {
    const wasConfirmed = state.confirmed;
    state.markConfirmed();
    if (!wasConfirmed && nativePort === port) quiet(markConnected());
    quiet(handleNativeMessage(message));
  });
  port.onDisconnect.addListener(() => {
    const err = chrome.runtime.lastError;
    const reason = classifyDisconnectError(err?.message);
    onPortFailed(reason);
    if (err) {
      console.warn("[PeekPin] native port disconnected:", err.message);
    }
  });
  setTimeout(() => {
    if (!state.confirmed && nativePort === port) {
      state.markConfirmed();
      quiet(markConnected());
    }
  }, CONNECTED_AFTER_MS);
  portReady = (async () => {
    try {
      const profileID = await ensureProfileID();
      port.postMessage({
        type: "hello", extensionVersion: EXTENSION_VERSION, profileID, launchApp: Boolean(launchApp), capabilities: CAPABILITIES
      });
    } catch (err) {
      onPortFailed(classifyDisconnectError(err?.message));
      throw err;
    }
    return port;
  })();
  return (async () => ({ port: await portReady, state }))();
}

/// 建立（或复用）到宿主的连接。`launchApp` 为 true 时，主应用没在运行会被拉起；
/// 后台例行重连传 false，用户退出主应用后不会被扩展又拉起来。
function ensurePort(launchApp) {
  return (async () => (await acquirePort(launchApp)).port)();
}

/// 确认刚建好的端口没有被 Chrome 断开；收到主应用回包时提前结束等待。
async function verifyPortAlive(state, probeMs = HOST_PROBE_MS) {
  if (!state || state.disconnected) {
    if (state?.disconnectHandledPromise) await state.disconnectHandledPromise;
    return { ok: false, hostState: state?.disconnectState || "offline" };
  }
  if (state.confirmed) {
    return { ok: true, hostState: "connected" };
  }
  let timer = null;
  const waitDisconnect = async () => {
    const reason = await state.disconnectPromise;
    if (state.disconnectHandledPromise) await state.disconnectHandledPromise;
    return { ok: false, hostState: reason };
  };
  const waitConfirmed = async () => {
    await state.confirmedPromise;
    return { ok: true, hostState: "connected" };
  };
  const waitTimeout = () => new Promise((resolve) => {
    timer = setTimeout(() => {
      resolve(state.disconnected
        ? { ok: false, hostState: state.disconnectState }
        : { ok: true, hostState: "connected" });
    }, probeMs);
  });
  const result = await Promise.race([waitDisconnect(), waitConfirmed(), waitTimeout()]);
  if (timer !== null) clearTimeout(timer);
  return result;
}

async function ensurePortVerified(launchApp, probeMs = launchApp ? HOST_LAUNCH_PROBE_MS : HOST_PROBE_MS) {
  let state = null;
  try {
    const acquired = acquirePort(launchApp);
    state = nativePortState;
    const resolved = await acquired;
    state = resolved.state;
  } catch (err) {
    if (state?.disconnectHandledPromise) await state.disconnectHandledPromise;
    const reason = state?.disconnectState || classifyDisconnectError(err?.message);
    if (!state?.handledDisconnect) {
      await handleHostDisconnected(reason, { schedule: false });
    }
    return { ok: false, hostState: reason };
  }
  const result = await verifyPortAlive(state, probeMs);
  if (result.ok && launchApp) {
    await markConnected();
  }
  return result;
}

async function postToNativeDetailed(message, { launchApp = false } = {}) {
  let state = null;
  try {
    const acquired = acquirePort(launchApp);
    state = nativePortState;
    const resolved = await acquired;
    state = resolved.state;
    resolved.port.postMessage(message);
    return { ok: true, state };
  } catch (err) {
    console.warn("[PeekPin] failed to post native message:", err);
    const reason = state?.disconnectState || classifyDisconnectError(err?.message);
    if (state?.onPortFailed) {
      state.onPortFailed(reason);
      if (state.disconnectHandledPromise) await state.disconnectHandledPromise;
    }
    return { ok: false, state, reason };
  }
}

async function postToNative(message, { launchApp = false } = {}) {
  return (await postToNativeDetailed(message, { launchApp })).ok;
}

async function postIfConnected(message) {
  if (!nativePort) return false;
  return postToNative(message);
}

/// 后台自己发起的连接（不拉起主应用）。宿主不在或不认这个扩展时连接会立刻断开，
/// 失败只记一笔：onDisconnect 已经排好了下次重连（或停止轮询）。
function connectInBackground() {
  try {
    const ready = ensurePort(false);
    void (async () => {
      try {
        await ready;
      } catch (err) {
        console.warn("[PeekPin] background connect failed:", err);
      }
    })();
  } catch (err) {
    console.warn("[PeekPin] background connect failed:", err);
    quiet(handleHostDisconnected(classifyDisconnectError(err?.message)));
  }
}

async function passiveConnect({ fromFocus = false, force = false } = {}) {
  if (nativePort) return;
  const now = Date.now();
  const {
    hostState = "unknown",
    reconnectAttempts = 0,
    awaitingInstallRetries = 0,
    awaitingInstallUntil = 0
  } = await chrome.storage.session.get(["hostState", "reconnectAttempts", "awaitingInstallRetries", "awaitingInstallUntil"]);
  if (nativePort) return;

  if (!force) {
    if (isPersistentHostMissing(hostState)) {
      // 宿主未安装或被拒绝时不再后台轮询；点过「前往官网下载」后仅在有限次数和有效期内于切回窗口时试探。
      if (!fromFocus || awaitingInstallRetries <= 0) return;
      if (now >= awaitingInstallUntil) {
        await chrome.storage.session.set({ awaitingInstallRetries: 0, awaitingInstallUntil: 0 });
        return;
      }
      if (now - lastPassiveAttempt < PASSIVE_RETRY_MS) return;
      await chrome.storage.session.set({ awaitingInstallRetries: awaitingInstallRetries - 1 });
    } else if (reconnectAttempts >= RECONNECT_MAX_ATTEMPTS) {
      // 宿主持久离线并停止定时重连后，不再在每次切标签页时唤醒，仅在窗口重获焦点且超过冷却后试探。
      if (!fromFocus) return;
      if (now - lastPassiveAttempt < PASSIVE_OFFLINE_RETRY_MS) return;
    } else if (now - lastPassiveAttempt < PASSIVE_RETRY_MS) {
      return;
    }
  }
  lastPassiveAttempt = now;
  connectInBackground();
}

async function scheduleReconnect(reason = "offline") {
  if (!chrome.alarms) return;
  if (isPersistentHostMissing(reason)) {
    await chrome.alarms.clear(RECONNECT_ALARM);
    return;
  }
  const { reconnectAttempts = 0 } = await chrome.storage.session.get("reconnectAttempts");
  const nextAttempts = reconnectAttempts + 1;
  await chrome.storage.session.set({ reconnectAttempts: nextAttempts });
  if (nativePort) return;
  if (reconnectAttempts >= RECONNECT_MAX_ATTEMPTS) {
    await chrome.alarms.clear(RECONNECT_ALARM);
    return;
  }
  const delayInMinutes = reconnectAttempts < RECONNECT_FAST_ATTEMPTS ? 0.5 : 5;
  await chrome.alarms.create(RECONNECT_ALARM, { delayInMinutes });
}

async function markConnected() {
  await chrome.storage.session.set({
    hostState: "connected",
    reconnectAttempts: 0,
    awaitingInstallRetries: 0,
    awaitingInstallUntil: 0
  });
  if (chrome.alarms) await chrome.alarms.clear(RECONNECT_ALARM);
  await syncActionPopup("connected");
}

async function handleHostDisconnected(reason = "offline", { schedule = true } = {}) {
  const nextState = reason || "offline";
  await chrome.storage.session.set({ hostState: nextState });
  await syncActionPopup(nextState);
  if (schedule) {
    await scheduleReconnect(nextState);
  } else if (isPersistentHostMissing(nextState) && chrome.alarms) {
    await chrome.alarms.clear(RECONNECT_ALARM);
  }
  quiet(pauseMirrorsForHost());
  // 选区中途宿主断线时立刻结束选区并弹出页内引导，避免框选结束后悄无声息消失。
  const ended = await withPickState(() => endPickIf(() => true));
  if (ended) {
    try {
      await chrome.tabs.sendMessage(ended.tabID, { type: "PIN_CANCEL_PICK", pickID: ended.pickID });
    } catch {
      // 内容脚本未注入或标签页已关闭
    }
    await showInPageNotice(ended.tabID, nextState);
  }
}

chrome.alarms?.onAlarm.addListener((alarm) => {
  if (alarm.name !== RECONNECT_ALARM || nativePort) return;
  lastPassiveAttempt = Date.now();
  connectInBackground();
});

async function handleNativeMessage(message) {
  if (!message || typeof message !== "object") return;
  switch (message.type) {
    case "ping":
      quiet(postToNative({ type: "pong" }));
      break;
    case "startPick": {
      const attempt = beginPickAttempt();
      // 同一个浏览器里每个账号配置各有一份扩展，都会收到；只有窗口在前台的那个接手。
      if (await waitForFocus(FOCUS_WAIT_MS) && isAttemptActive(attempt)) {
        await startPickInFocusedTab({ attempt });
      }
      break;
    }
    case "cancelPick":
      await cancelCurrentPick();
      break;
    case "detachTab":
      if (typeof message.tabID === "number") {
        await detachTabToWindow(message);
      }
      break;
    case "confirmDetachSource":
      if (typeof message.tabID === "number" && typeof message.requestID === "string") {
        const inspection = (await isPinSourceTab(message.tabID))
          ? await inspectDetachSource(message).catch(() => ({ reason: "sourceUnverified" }))
          : { reason: "sourceUnverified" };
        await postToNative({ type: "detachSourceResult", requestID: message.requestID, ok: !inspection.reason });
      }
      break;
    case "mirrorResend":
      if (typeof message.mirrorID === "string") {
        await forwardMirrorCommand(message.mirrorID, "PIN_MIRROR_RESEND");
      }
      break;
    case "mirrorStop":
      if (typeof message.mirrorID === "string") {
        const final = message.final === true;
        await forwardMirrorCommand(message.mirrorID, "PIN_MIRROR_STOP", { final });
      }
      break;
    case "mirrorInput":
      if (typeof message.mirrorID === "string" && typeof message.mid === "number" && message.input && typeof message.input === "object") {
        await forwardMirrorCommand(message.mirrorID, "PIN_MIRROR_INPUT", { mid: message.mid, input: message.input });
      }
      break;
    case "mirrorClick":
      if (typeof message.mirrorID === "string" && typeof message.mid === "number") {
        await forwardMirrorCommand(message.mirrorID, "PIN_MIRROR_INPUT", { mid: message.mid, input: { kind: "click" } });
      }
      break;
    case "openWebLink":
      if (typeof message.url === "string" && isWebURL(message.url)) {
        await openWebLinkInSourceBrowser(message);
      }
      break;
    case "focusSourceTab":
      if (typeof message.sourceTabID === "number") {
        await focusSourceTab(message.sourceTabID, typeof message.mirrorID === "string" ? message.mirrorID : null);
      }
      break;
    case "collectSession":
      if (typeof message.requestID === "string" && isWebURL(message.url)) {
        const sourceTabID = typeof message.sourceTabID === "number" ? message.sourceTabID : null;
        const session = (await isSessionOriginAuthorized(message.url)) ? await collectSessionFor(message.url, sourceTabID) : null;
        void postToNative({ type: "sessionSnapshot", requestID: message.requestID, session });
      }
      break;
  }
}

/// 卡片要求重新同步登录：按网址取 Cookie；Web Storage 只能从打开着的同源标签页里读，没有就不带。
/// 同一浏览器里每个账号配置各有一份扩展，主应用只把请求发给钉住时的那个，所以这里不用再判断账号。
/// sessionStorage 是每个标签页各一份（同站点的两个标签页可以登着不同账号），只从钉住时的标签页 `sourceTabID` 读，
/// 而且它还停在同一个源上；那个标签页没了就不带，免得把卡片切到别的标签页的账号。localStorage 同源共用，任一同源标签页都行。
async function collectSessionFor(url, sourceTabID) {
  try {
    const cookies = await collectCookies(cookieSourceURLs(url, url, []));
    const origin = originOf(url);
    const sourceTab = await sameOriginTab(sourceTabID, origin);
    const storageTab = sourceTab || (await anySameOriginTab(origin));
    const storage = storageTab ? await readWebStorage(storageTab.id, origin) : null;
    return {
      cookies,
      localStorage: storage?.localStorage || {},
      sessionStorage: (sourceTab && storage?.sessionStorage) || {}
    };
  } catch (err) {
    console.warn("[PeekPin] collectSession failed:", err);
    return null;
  }
}

function originOf(url) {
  try {
    const u = new URL(url);
    return u.protocol === "https:" || u.protocol === "http:" ? u.origin : null;
  } catch {
    return null;
  }
}

/// 用户钉住了 `url` 所在的网站：记下来，之后主应用要求重新同步这个网站的登录时才放行。
async function authorizeSessionOrigin(url) {
  const origin = originOf(url);
  if (!origin) return;
  const { [SESSION_ORIGINS_KEY]: stored } = await chrome.storage.local.get(SESSION_ORIGINS_KEY);
  const origins = stored && typeof stored === "object" ? { ...stored } : {};
  origins[origin] = Date.now();
  const entries = Object.entries(origins).sort((a, b) => b[1] - a[1]).slice(0, MAX_SESSION_ORIGINS);
  await chrome.storage.local.set({ [SESSION_ORIGINS_KEY]: Object.fromEntries(entries) });
}

async function isSessionOriginAuthorized(url) {
  const origin = originOf(url);
  if (!origin) return false;
  const { [SESSION_ORIGINS_KEY]: stored } = await chrome.storage.local.get(SESSION_ORIGINS_KEY);
  return Boolean(stored && typeof stored === "object" && Object.prototype.hasOwnProperty.call(stored, origin));
}

async function rememberPinSourceTab(tabID) {
  if (typeof tabID !== "number") return;
  const { [PIN_SOURCE_TABS_KEY]: stored } = await chrome.storage.session.get(PIN_SOURCE_TABS_KEY);
  const tabs = Array.isArray(stored) ? stored.filter((id) => id !== tabID) : [];
  tabs.push(tabID);
  await chrome.storage.session.set({ [PIN_SOURCE_TABS_KEY]: tabs.slice(-MAX_PIN_SOURCE_TABS) });
}

async function forgetPinSourceTab(tabID) {
  const { [PIN_SOURCE_TABS_KEY]: stored } = await chrome.storage.session.get(PIN_SOURCE_TABS_KEY);
  if (Array.isArray(stored) && stored.includes(tabID)) {
    await chrome.storage.session.set({ [PIN_SOURCE_TABS_KEY]: stored.filter((id) => id !== tabID) });
  }
}

async function isPinSourceTab(tabID) {
  const { [PIN_SOURCE_TABS_KEY]: stored } = await chrome.storage.session.get(PIN_SOURCE_TABS_KEY);
  return Array.isArray(stored) && stored.includes(tabID);
}

/// 编号为 `tabID` 的标签页，还停在 `origin` 上时才返回。无痕标签页不算：它的登录态不能同步进普通卡片。
async function sameOriginTab(tabID, origin) {
  if (typeof tabID !== "number") return null;
  try {
    const tab = await chrome.tabs.get(tabID);
    return !tab.incognito && originOf(tab.url) === origin ? tab : null;
  } catch {
    return null;
  }
}

async function anySameOriginTab(origin) {
  const tabs = await chrome.tabs.query({ windowType: "normal" });
  return tabs.find((t) => typeof t.id === "number" && !t.incognito && originOf(t.url) === origin) || null;
}

/// 在页面里读 Web Storage。页面此刻不在 `expectedOrigin` 上就不读：tabs.get 查到的地址和真正注入时的页面之间，标签页可能刚跳到别的网站。
/// 两种存储合计最多 `maxBytes`，超出的条目不带。
async function readWebStorage(tabId, expectedOrigin) {
  try {
    const [result] = await chrome.scripting.executeScript({
      target: { tabId, frameIds: [0] },
      func: (origin, maxBytes) => {
        if (location.origin !== origin) return null;
        // 在页面里执行，只能自带：按 UTF-8 字节数计（同 utf8Length）。
        const utf8Length = (text) => {
          let bytes = 0;
          for (let i = 0; i < text.length; i += 1) {
            const code = text.charCodeAt(i);
            if (code < 0x80) bytes += 1;
            else if (code < 0x800) bytes += 2;
            else if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length) { bytes += 4; i += 1; }
            else bytes += 3;
          }
          return bytes;
        };
        let total = 0;
        const snapshot = (storage) => {
          const out = {};
          try {
            for (let i = 0; i < storage.length; i += 1) {
              const key = storage.key(i);
              const value = key == null ? null : storage.getItem(key);
              if (value == null) continue;
              const size = utf8Length(key) + utf8Length(value);
              if (total + size > maxBytes) continue;
              out[key] = value;
              total += size;
            }
          } catch {
            // 受限页面不让读存储
          }
          return out;
        };
        return { localStorage: snapshot(localStorage), sessionStorage: snapshot(sessionStorage) };
      },
      args: [expectedOrigin, MAX_STORAGE_BYTES]
    });
    return result?.result || null;
  } catch (err) {
    console.warn("[PeekPin] read storage failed:", err);
    return null;
  }
}

async function thisProfileHasFocus() {
  try {
    const win = await chrome.windows.getLastFocused({ windowTypes: ["normal"] });
    return Boolean(win && win.focused);
  } catch {
    return false;
  }
}

async function waitForFocus(timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (true) {
    if (await thisProfileHasFocus()) return true;
    if (Date.now() >= deadline) return false;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

function isWebURL(url) {
  return typeof url === "string" && (url.startsWith("http://") || url.startsWith("https://"));
}

function isInjectableURL(url) {
  if (!isWebURL(url)) return false;
  try {
    const { hostname, pathname } = new URL(url);
    if (hostname === "chromewebstore.google.com") return false;
    if (hostname === "chrome.google.com" && pathname.startsWith("/webstore")) return false;
    return true;
  } catch {
    return false;
  }
}

/// 同步工具栏弹窗：未连上宿主时所有页面点击图标都弹引导弹窗；
/// 已连上时普通网页保持无弹窗（一键直达选区），chrome:// 等受限页弹说明弹窗。
async function syncActionPopup(hostState, tabsToSync = null) {
  if (!chrome.action?.setPopup) return;
  const disconnected = hostState === "missing" || hostState === "forbidden" || hostState === "offline";
  const globalPopup = disconnected ? POPUP_PATH : "";
  try {
    await chrome.action.setPopup({ popup: globalPopup });
  } catch {
    // 忽略测试环境或不支持时的错误
  }
  let tabs = tabsToSync;
  if (!tabs) {
    try {
      tabs = await chrome.tabs.query({});
    } catch {
      tabs = [];
    }
  }
  await Promise.allSettled(
    tabs
      .filter((tab) => typeof tab?.id === "number")
      .map((tab) => chrome.action.setPopup({
        tabId: tab.id,
        popup: disconnected || !isInjectableURL(tab.url) ? POPUP_PATH : ""
      }))
  );
}

async function syncSingleTabPopup(tabId, knownTab = null) {
  if (!chrome.action?.setPopup || typeof tabId !== "number") return;
  const { hostState = "unknown" } = await chrome.storage.session.get("hostState");
  const disconnected = hostState === "missing" || hostState === "forbidden" || hostState === "offline";
  let tab = knownTab;
  if (!tab && !disconnected) {
    try {
      tab = await chrome.tabs.get(tabId);
    } catch {
      return;
    }
  }
  const tabPopup = disconnected || !isInjectableURL(tab?.url) ? POPUP_PATH : "";
  try {
    await chrome.action.setPopup({ tabId, popup: tabPopup });
  } catch {
    // 忽略已关闭的标签页
  }
}

async function openPopupOrFlashBadge(tabId) {
  if (chrome.action?.openPopup) {
    try {
      await chrome.action.openPopup();
      return;
    } catch {
      // 无用户手势或不支持时退回角标提示
    }
  }
  await flashErrorBadge(tabId);
}

async function showInPageNotice(tabId, reason) {
  if (typeof tabId !== "number") return false;
  try {
    const tab = await chrome.tabs.get(tabId);
    if (!isInjectableURL(tab.url)) {
      await syncSingleTabPopup(tabId, tab);
      await openPopupOrFlashBadge(tabId);
      return false;
    }
    await chrome.scripting.executeScript({
      target: { tabId },
      files: ["content/notice.js"]
    });
    await chrome.tabs.sendMessage(tabId, { type: "PIN_SHOW_NOTICE", reason });
    return true;
  } catch (err) {
    console.warn("[PeekPin] unable to show in-page notice:", err);
    await openPopupOrFlashBadge(tabId);
    return false;
  }
}

async function openDownloadPage() {
  await chrome.storage.session.set({
    awaitingInstallRetries: AWAITING_INSTALL_MAX_RETRIES,
    awaitingInstallUntil: Date.now() + AWAITING_INSTALL_TTL_MS
  });
  if (chrome.tabs?.create) {
    await chrome.tabs.create({ url: WEBSITE_URL });
  }
}

/// 用户眼前的那个标签页（拿到焦点的窗口里的当前标签页）。不去别的窗口里找：
/// 前台是设置页这类选不了的页面时，在后台窗口里开始选区用户看不到。
async function focusedTab() {
  const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  return tab && typeof tab.id === "number" ? tab : null;
}

async function flashErrorBadge(tabId) {
  try {
    await chrome.action.setBadgeBackgroundColor({ tabId, color: "#D93829" });
    await chrome.action.setBadgeText({ tabId, text: "!" });
    setTimeout(() => {
      void chrome.action.setBadgeText({ tabId, text: "" });
    }, 2000);
  } catch {
    // 忽略关闭的标签页
  }
}

// 选区记录：正在哪个标签页选区（pickingTabID），是哪一次（pickID）。存在 session 存储里，Service Worker 被回收重启后还能找到。
// 读改写都经 withPickState 排队：开始选区要注入、打开好几步，期间刷新、切标签页、页面自己取消的处理会在 await 之间交错，
// 不排队的话会拿着过期的记录写回去（取消处理读到空，之后旧编号又被写回）。
let pickQueue = Promise.resolve();
// 在途开始请求的代次：从收到 startPick（等焦点 / 找当前标签页 / 注入脚本）就开始追踪，
// 取消、切标签页、导航或新请求到来时使旧请求失效，迟到的异步返回不再写记录也不再发 PIN_TOGGLE_PICK。
let pickAttemptSeq = 0;
let activePickAttempt = null;

function beginPickAttempt(tabID = null) {
  if (activePickAttempt) activePickAttempt.cancelReason = "superseded";
  const attempt = {
    seq: ++pickAttemptSeq,
    tabID: typeof tabID === "number" ? tabID : null,
    invalidatedTabs: new Set(),
    cancelReason: null
  };
  activePickAttempt = attempt;
  return attempt;
}

function isAttemptActive(attempt, tabID = null) {
  if (!activePickAttempt || activePickAttempt.seq !== attempt.seq) return false;
  const resolvedTabID = typeof tabID === "number" ? tabID : attempt.tabID;
  if (typeof resolvedTabID === "number" && attempt.invalidatedTabs.has(resolvedTabID)) return false;
  return true;
}

function bindAttemptTab(attempt, tabID) {
  if (activePickAttempt && activePickAttempt.seq === attempt.seq) {
    attempt.tabID = tabID;
  }
}

function clearAttempt(attempt) {
  if (activePickAttempt && activePickAttempt.seq === attempt.seq) {
    activePickAttempt = null;
  }
}

function invalidateAllPickAttempts(reason) {
  if (activePickAttempt) activePickAttempt.cancelReason = reason;
  pickAttemptSeq += 1;
  activePickAttempt = null;
}

function invalidatePickAttemptForTab(tabID) {
  if (!activePickAttempt) return;
  if (activePickAttempt.tabID === tabID) {
    invalidateAllPickAttempts("tabEvent");
  } else if (activePickAttempt.tabID === null) {
    activePickAttempt.invalidatedTabs.add(tabID);
  }
}

function invalidatePickAttemptExceptTab(tabID) {
  if (!activePickAttempt) return;
  if (activePickAttempt.tabID === null || activePickAttempt.tabID !== tabID) {
    invalidateAllPickAttempts("tabEvent");
  }
}

function withPickState(fn) {
  const run = pickQueue.then(fn, fn);
  pickQueue = run.catch(() => {});
  return run;
}

async function currentPick() {
  const { pickingTabID, pickID } = await chrome.storage.session.get(["pickingTabID", "pickID"]);
  return typeof pickingTabID === "number" ? { tabID: pickingTabID, pickID: pickID ?? null } : null;
}

/// 当前选区符合 `matches` 就结束它，返回结束的那条；没有选区或不符合返回 null。只在 withPickState 里调用。
async function endPickIf(matches) {
  const pick = await currentPick();
  if (!pick || !matches(pick)) return null;
  await chrome.storage.session.remove(["pickingTabID", "pickID"]);
  showPickingIcon(pick.tabID, false);
  return pick;
}

const IDLE_ICON = { 16: "icons/icon-16.png", 32: "icons/icon-32.png" };
const PICKING_ICON = { 16: "icons/icon-picking-16.png", 32: "icons/icon-picking-32.png" };

/// 选区中把那个标签页的工具栏图标换成实心版（和菜单栏图标一样），结束后换回。标签页已关闭时忽略。
function showPickingIcon(tabId, picking) {
  chrome.action.setIcon({ tabId, path: picking ? PICKING_ICON : IDLE_ICON }).catch(() => {});
}

async function startPickInTab(tab, { launchApp = false, attempt = beginPickAttempt(tab?.id) } = {}) {
  if (!isAttemptActive(attempt, tab?.id)) {
    if (attempt.cancelReason === "tabEvent" || (tab && attempt.invalidatedTabs.has(tab.id))) {
      void postIfConnected({ type: "pickCancelled" });
    }
    return false;
  }
  if (!tab || typeof tab.id !== "number") {
    clearAttempt(attempt);
    void postIfConnected({ type: "pickCancelled" });
    return false;
  }
  if (!isInjectableURL(tab.url)) {
    clearAttempt(attempt);
    void postIfConnected({ type: "pickCancelled" });
    await syncSingleTabPopup(tab.id, tab);
    await openPopupOrFlashBadge(tab.id);
    return false;
  }
  bindAttemptTab(attempt, tab.id);
  if (launchApp) {
    // 用户主动发起选区前先确认宿主确实可达，避免未装桌面端或 App 拉起失败时「假成功」。
    const probe = await ensurePortVerified(true, HOST_LAUNCH_PROBE_MS);
    if (!isAttemptActive(attempt, tab.id)) return false;
    if (!probe.ok) {
      clearAttempt(attempt);
      await showInPageNotice(tab.id, probe.hostState);
      return false;
    }
  }
  // 先登记再注入：注入期间页面刷新、用户切走，都能找到这次选区并撤销，主应用收得到取消。
  const pickID = crypto.randomUUID();
  const registered = await withPickState(async () => {
    if (!isAttemptActive(attempt, tab.id)) return false;
    await chrome.storage.session.set({ pickingTabID: tab.id, pickID });
    showPickingIcon(tab.id, true);
    return true;
  });
  if (!registered) {
    if (attempt.cancelReason === "tabEvent" || attempt.invalidatedTabs.has(tab.id)) {
      void postIfConnected({ type: "pickCancelled" });
    }
    return false;
  }
  try {
    if (!launchApp) {
      await ensurePort(false);
    }
    if (!isAttemptActive(attempt, tab.id)) {
      await withPickState(() => endPickIf((pick) => pick.pickID === pickID));
      return false;
    }
    await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      files: ["content/identity-runtime.js", "content/mirror-runtime.js", "content/mirror.js", "content/picker.js"]
    });
    // 打开选区也排进队列：注入期间这次选区已被撤销，就不再在那个标签页里打开。
    let started = false;
    await withPickState(async () => {
      if (!isAttemptActive(attempt, tab.id)) {
        await endPickIf((pick) => pick.pickID === pickID);
        return;
      }
      if ((await currentPick())?.pickID !== pickID) return;
      clearAttempt(attempt);
      await chrome.tabs.sendMessage(tab.id, { type: "PIN_TOGGLE_PICK", tabID: tab.id, pickID });
      started = true;
    });
    return started;
  } catch (err) {
    console.warn("[PeekPin] unable to inject picker:", err);
    // 只撤销这一次登记的；已被刷新、切标签页撤销过的，主应用已经收到过取消。
    const ended = await withPickState(() => endPickIf((pick) => pick.pickID === pickID));
    if (ended) void postIfConnected({ type: "pickCancelled" });
    await flashErrorBadge(tab.id);
    return false;
  } finally {
    clearAttempt(attempt);
  }
}

async function startPickInFocusedTab(options = {}) {
  const attempt = options.attempt ?? beginPickAttempt();
  const tab = await focusedTab();
  if (!isAttemptActive(attempt, tab?.id)) {
    if (attempt.cancelReason === "tabEvent" || (tab && attempt.invalidatedTabs.has(tab.id))) {
      void postIfConnected({ type: "pickCancelled" });
    }
    return false;
  }
  if (!tab || !isInjectableURL(tab.url)) {
    clearAttempt(attempt);
    void postIfConnected({ type: "pickCancelled" });
    if (tab) {
      await syncSingleTabPopup(tab.id, tab);
      await openPopupOrFlashBadge(tab.id);
    }
    return false;
  }
  return startPickInTab(tab, { ...options, attempt });
}

/// 取消正在进行的选区：选区开在哪个标签页就发给哪个（用户可能已经切到别的窗口）。
async function cancelCurrentPick() {
  invalidateAllPickAttempts("host");
  await withPickState(async () => {
    const ended = await endPickIf(() => true);
    const tabID = ended ? ended.tabID : (await focusedTab())?.id;
    if (typeof tabID !== "number") return;
    try {
      await chrome.tabs.sendMessage(tabID, ended ? { type: "PIN_CANCEL_PICK", pickID: ended.pickID } : { type: "PIN_CANCEL_PICK" });
    } catch {
      // 内容脚本未注入时无需处理
    }
  });
}

/// 镜像会话在哪个标签页里。存在 session 存储里：Service Worker 被回收重启后还能找到。
/// 每个会话单独一个键：几个镜像同时登记时不会互相覆盖（读整张表改了再写回会丢掉别人刚写的）。
const MIRROR_KEY_PREFIX = "mirrorTab:";
const MIRROR_DESCRIPTOR_PREFIX = "mirrorDesc:";
const MIRROR_NOTIFIED_PREFIX = "mirrorNav:";
const MIRROR_DESCRIPTOR_TTL_MS = 30 * 24 * 60 * 60 * 1000;
let mirrorEventQueue = Promise.resolve();
const mirrorKey = (mirrorID) => MIRROR_KEY_PREFIX + mirrorID;
function enqueueMirrorSerial(task) {
  const run = mirrorEventQueue.then(task);
  mirrorEventQueue = run.catch(() => {});
  return run;
}
const mirrorDescKey = (mirrorID) => MIRROR_DESCRIPTOR_PREFIX + mirrorID;

async function mirrorTab(mirrorID) {
  const key = mirrorKey(mirrorID);
  const stored = await chrome.storage.session.get(key);
  return typeof stored[key] === "number" ? stored[key] : null;
}

async function rememberMirrorTab(mirrorID, tabID) {
  await chrome.storage.session.set({ [mirrorKey(mirrorID)]: tabID });
}

async function forgetMirrorTabs(mirrorIDs, { dropDescriptors = false } = {}) {
  if (mirrorIDs.length === 0) return;
  await chrome.storage.session.remove(mirrorIDs.flatMap((id) => [mirrorKey(id), MIRROR_NOTIFIED_PREFIX + id]));
  if (dropDescriptors) {
    const descKeys = mirrorIDs.map(mirrorDescKey);
    await chrome.storage.local.remove(descKeys);
    await chrome.storage.session.remove(descKeys);
  }
}

async function markMirrorNavigatedNotified(mirrorID) {
  await chrome.storage.session.set({ [MIRROR_NOTIFIED_PREFIX + mirrorID]: Date.now() });
}

async function wasMirrorNavigatedNotified(mirrorID) {
  const key = MIRROR_NOTIFIED_PREFIX + mirrorID;
  const stored = await chrome.storage.session.get(key);
  return Boolean(stored[key]);
}

async function clearMirrorNavigatedNotified(mirrorID) {
  await chrome.storage.session.remove(MIRROR_NOTIFIED_PREFIX + mirrorID);
}

/// 普通会话的描述符存到 local（扩展更新/浏览器重启后仍能按内容身份把镜像重新挂回原标签页）；
/// 无痕窗口只存 session，不落盘。
async function rememberMirrorDescriptor(mirrorID, descriptor) {
  const incognito = Boolean(descriptor.incognito);
  const value = {
    url: descriptor.url || null,
    permalink: descriptor.permalink || null,
    selector: descriptor.selector || null,
    identity: descriptor.identity || null,
    fallback: descriptor.fallback || null,
    incognito,
    sourceTabID: typeof descriptor.sourceTabID === "number" ? descriptor.sourceTabID : null,
    savedAt: Date.now()
  };
  const storage = incognito ? chrome.storage.session : chrome.storage.local;
  await storage.set({ [mirrorDescKey(mirrorID)]: value });
}

async function mirrorDescriptor(mirrorID) {
  const key = mirrorDescKey(mirrorID);
  try {
    const stored = await chrome.storage.session.get(key);
    if (stored[key] && typeof stored[key] === "object") return stored[key];
  } catch {}
  const stored = await chrome.storage.local.get(key);
  const value = stored[key];
  return value && typeof value === "object" ? value : null;
}

function matchesMirrorTab(tab, descriptor) {
  if (!tab || !descriptor?.url || Boolean(tab.incognito) !== Boolean(descriptor.incognito)) return false;
  const matches = url => samePageKey(url, descriptor.url) || Boolean(descriptor.permalink && samePageKey(url, descriptor.permalink));
  return matches(tab.url) && (!tab.pendingUrl || matches(tab.pendingUrl));
}

async function pruneExpiredMirrorDescriptors() {
  try {
    const all = await chrome.storage.local.get(null);
    const now = Date.now();
    const expired = Object.entries(all)
      .filter(([key, value]) => key.startsWith(MIRROR_DESCRIPTOR_PREFIX)
        && (!value || typeof value !== "object" || (typeof value.savedAt === "number" && now - value.savedAt > MIRROR_DESCRIPTOR_TTL_MS)))
      .map(([key]) => key);
    if (expired.length > 0) await chrome.storage.local.remove(expired);
  } catch {}
}

const samePageKey = globalThis.__pinIdentity.samePage;

/// 在标签页里重新注入镜像脚本，并按描述符（身份/选择器）重新启动会话；revive 成功时脚本会自己发快照。
async function reviveMirrorInTab(tabID, mirrorID, descriptor) {
  if (typeof mirrorID !== "string" || !descriptor) return null;
  let tab = null;
  try { tab = await chrome.tabs.get(tabID); } catch { tab = null; }
  if (!tab) return null;
  if (descriptor.incognito !== undefined && Boolean(tab.incognito) !== Boolean(descriptor.incognito)) return null;
  try {
    await chrome.scripting.executeScript({
      target: { tabId: tabID },
      files: ["content/identity-runtime.js", "content/mirror-runtime.js", "content/mirror.js"]
    });
  } catch {
    return null;
  }
  try {
    const reply = await chrome.tabs.sendMessage(tabID, { type: "PIN_MIRROR_REVIVE", mirrorID, descriptor });
    return reply && reply.ok ? reply : null;
  } catch {
    return null;
  }
}

async function mirrorsInTab(tabID) {
  const all = await chrome.storage.session.get(null);
  return Object.keys(all)
    .filter((key) => key.startsWith(MIRROR_KEY_PREFIX) && all[key] === tabID)
    .map((key) => key.slice(MIRROR_KEY_PREFIX.length));
}

function postMirrorDetached(mirrorID, reason) {
  void postIfConnected({ type: "mirrorEvent", mirror: { kind: "detached", mirrorID, seq: 0, reason, sentAt: Date.now() } });
}

/// 把主应用的重发、点击、停止指令交给镜像所在标签页里的内容脚本。
/// 会话已经不在了（浏览器重启过、页面里的会话没了、标签页没了）就告诉主应用镜像已失效。
async function forwardMirrorCommand(mirrorID, type, extra = {}) {
  const tabID = await mirrorTab(mirrorID);
  let delivered = false;
  let reply = null;
  const sendCommand = async (targetTabID) => {
    try {
      return await chrome.tabs.sendMessage(targetTabID, { ...extra, type, mirrorID });
    } catch {
      return null;
    }
  };
  if (tabID !== null) {
    reply = await sendCommand(tabID);
    delivered = Boolean(reply && reply.ok);
  }
  // 停止只是让页面里的会话停下来（见 mirror.js 的 pauseSession），路由留着：卡片从独立登录切回共享登录时，
  // 重发还要送到这个标签页。标签页关了或换页时路由随 detachMirrorsInTab 一起清掉。
  if (type === "PIN_MIRROR_STOP") {
    if (extra.final === true) {
      await forgetMirrorTabs([mirrorID], { dropDescriptors: true });
    }
    return;
  }
  // 扩展更新/浏览器重启后内容脚本没了，或路由丢了：按内容描述符在对应标签页重新注入并恢复镜像。
  let revived = false;
  if (!delivered) {
    const descriptor = await mirrorDescriptor(mirrorID);
    if (descriptor && descriptor.url) {
      let targetTabID = tabID;
      if (targetTabID === null) {
        try {
          const tabs = await chrome.tabs.query({});
          const matching = tabs.filter((tab) => matchesMirrorTab(tab, descriptor));
          targetTabID = (matching.find((tab) => tab.id === descriptor.sourceTabID) || matching[0])?.id ?? null;
        } catch {
          targetTabID = null;
        }
      }
      if (targetTabID !== null) {
        let tab = null;
        try { tab = await chrome.tabs.get(targetTabID); } catch { tab = null; }
        if (matchesMirrorTab(tab, descriptor)) {
          await rememberMirrorTab(mirrorID, targetTabID);
          const reviveReply = await reviveMirrorInTab(targetTabID, mirrorID, descriptor);
          if (reviveReply) {
            revived = true;
            await clearMirrorNavigatedNotified(mirrorID);
            if (type === "PIN_MIRROR_RESEND") {
              delivered = true;
              reply = reviveReply;
            } else {
              reply = await sendCommand(targetTabID);
              delivered = Boolean(reply && reply.ok);
            }
          }
        }
      }
    }
  }
  if (!delivered) {
    if (revived) {
      await forgetMirrorTabs([mirrorID]);
    }
    // 页面还在加载/路由先留着：等 complete 时的 verifyMirrorsInTab 再试一次复活。
    postMirrorDetached(mirrorID, "sessionGone");
    return;
  }
  clearMirrorNavigatedNotified(mirrorID);
  // 重发落到休眠会话上：告诉主应用当前处于休眠，直接显示已有快照，别干等 3 秒超时。
  if (reply && reply.dormant) {
    void postIfConnected({ type: "mirrorEvent", mirror: { kind: "dormant", mirrorID, seq: 0, reason: "lost", sentAt: Date.now() } });
  }
}

/// 在源浏览器里打开卡片里的链接：同窗口、源标签页旁边；默认前台聚焦，⌘-点击为后台。
async function openWebLinkInSourceBrowser(message) {
  const active = message.background !== true;
  const sourceTabID = typeof message.sourceTabID === "number" ? message.sourceTabID : null;
  let sourceTab = null;
  if (sourceTabID !== null) {
    try { sourceTab = await chrome.tabs.get(sourceTabID); } catch { sourceTab = null; }
  }
  const props = { url: message.url, active };
  if (message.incognito === true && sourceTab && !sourceTab.incognito) sourceTab = null;
  if (sourceTab) {
    if (typeof sourceTab.windowId === "number") props.windowId = sourceTab.windowId;
    if (typeof sourceTab.index === "number") props.index = sourceTab.index + 1;
    if (typeof sourceTab.id === "number") props.openerTabId = sourceTab.id;
  } else if (message.incognito === true) {
    // 无痕源标签页已不在：只能落到已有无痕窗口，绝不新开普通窗口污染历史。
    let incognitoWindowID = null;
    try {
      if (chrome.windows && typeof chrome.windows.getAll === "function") {
        const wins = await chrome.windows.getAll({ populate: false, windowTypes: ["normal"] });
        incognitoWindowID = wins.find((w) => w.incognito)?.id ?? null;
      }
    } catch {
      incognitoWindowID = null;
    }
    if (typeof incognitoWindowID !== "number") return;
    props.windowId = incognitoWindowID;
  }
  try {
    const created = await chrome.tabs.create(props);
    if (active && created && typeof created.windowId === "number" && chrome.windows && typeof chrome.windows.update === "function") {
      await chrome.windows.update(created.windowId, { focused: true });
    }
  } catch (err) {
    console.warn("[PeekPin] openWebLink failed:", err);
  }
}

/// 把源标签页切回前台，并让页面把目标滚回视野并高亮，对应休眠状态条里的「定位源页」。
async function focusSourceTab(tabID, mirrorID = null) {
  try {
    // 标签页编号在重启后可能被复用，路由也会在用户离开原页后暂留。
    if (!mirrorID) return;
    const descriptor = await mirrorDescriptor(mirrorID);
    const routed = await mirrorTab(mirrorID);
    if (routed === null && descriptor?.sourceTabID != null && descriptor.sourceTabID !== tabID) return;
    tabID = routed ?? tabID;
    const tab = await chrome.tabs.get(tabID);
    if (!matchesMirrorTab(tab, descriptor)) return;
    if (typeof chrome.tabs.update === "function") await chrome.tabs.update(tabID, { active: true });
    if (tab && typeof tab.windowId === "number" && chrome.windows && typeof chrome.windows.update === "function") {
      await chrome.windows.update(tab.windowId, { focused: true });
    }
    try {
      await chrome.tabs.sendMessage(tabID, { type: "PIN_LOCATE_TARGET", mirrorID });
    } catch {
      // 页面里没有内容脚本（换页后尚未复活）时只切前台。
    }
  } catch (err) {
    console.warn("[PeekPin] focusSourceTab failed:", err);
  }
}

/// 主应用断开：让页面里的镜像会话暂停观察器与扫描，保留路由和会话，重连后的重发会重新激活。
async function pauseMirrorsForHost() {
  try {
    if (nativePort && nativePortState?.confirmed) return;
    const all = await chrome.storage.session.get(null);
    const tabIDs = new Set(Object.entries(all)
      .filter(([key]) => key.startsWith(MIRROR_KEY_PREFIX) && typeof all[key] === "number")
      .map(([, value]) => value));
    for (const tabID of tabIDs) {
      if (nativePort && nativePortState?.confirmed) return;
      try { await chrome.tabs.sendMessage(tabID, { type: "PIN_MIRROR_HOST_PAUSED" }); } catch {}
    }
  } catch {}
}

async function inspectDetachSource({ type, tabID, sourceDocumentID, sourcePageURL, mirrorID, selector }) {
  const [top] = await chrome.scripting.executeScript({
    target: { tabId: tabID, frameIds: [0] },
    args: [typeof selector === "string" ? selector : null],
    func: (selector) => {
      let rect = null;
      try {
        rect = selector ? document.querySelector(selector)?.getBoundingClientRect() : null;
      } catch {
        // 选择器在这个页面上不合法
      }
      const anchorViewportRect = rect?.width && rect?.height
        ? { left: rect.left / innerWidth, top: rect.top / innerHeight, width: rect.width / innerWidth, height: rect.height / innerHeight }
        : null;
      return { url: location.href, anchorViewportRect };
    }
  });
  if (sourceDocumentID && top?.documentId !== sourceDocumentID) return { reason: "sourceChanged" };
  if (sourcePageURL && top?.result?.url !== sourcePageURL) return { reason: "sourceChanged" };
  if (!sourceDocumentID || (type === "confirmDetachSource" && !sourcePageURL)) {
    if (!mirrorID || await mirrorTab(mirrorID) !== tabID) return { reason: "sourceUnverified" };
    const target = top?.documentId ? { documentId: top.documentId } : { frameId: 0 };
    const session = await chrome.tabs.sendMessage(tabID, { type: "PIN_MIRROR_HAS_SESSION", mirrorID }, target);
    if (!session?.ok || !session.originURL || session.originURL !== top?.result?.url) return { reason: "sourceUnverified" };
  }
  return { anchorViewportRect: top?.result?.anchorViewportRect || undefined };
}

async function detachTabToWindow(message) {
  const { tabID, requestID } = message;
  const reply = (fields) => postToNative({ type: "detachResult", requestID, tabID, ...fields });
  try {
    // 只拆用户钉过元素的那个标签页：先核对归属，再往页面里注入脚本。
    if (!(await isPinSourceTab(tabID))) return await reply({ ok: false, reason: "sourceUnverified" });
    const before = await inspectDetachSource(message);
    if (before.reason) return await reply({ ok: false, reason: before.reason });
    const created = await chrome.windows.create({ tabId: tabID, focused: false });
    const pageZoom = await chrome.tabs.getZoom(tabID);
    // 移动标签页也会让出执行权，期间用户可能导航；只把仍属于原文档的窗口交回应用。
    const after = await inspectDetachSource(message);
    if (after.reason) return await reply({ ok: false, reason: after.reason });
    const { left, top, width, height } = created;
    const window = [left, top, width, height].every(Number.isFinite) ? { left, top, width, height } : undefined;
    await reply({ ok: Boolean(window), window, pageZoom, anchorViewportRect: after.anchorViewportRect });
  } catch (err) {
    console.warn("[PeekPin] detachTab failed:", err);
    await reply({ ok: false });
  }
}

// 国家顶级域下常见的二级公共后缀（example.co.uk、example.com.cn 的站点是最后三段）。
const CC_SECOND_LEVEL = new Set([
  "co", "com", "net", "org", "gov", "edu", "ac", "ne", "or", "go", "gob", "gouv", "mil", "nic",
  "me", "ltd", "plc", "sch", "nhs", "police", "nom", "info", "biz", "name", "int", "res", "web", "per", "firm", "gen"
]);
// 多租户托管平台的公共后缀：每个子域是不同的人（alice.github.io 和 bob.github.io 不是同一个站点）。
// 不是完整的公共后缀表，只列常见的；列不全时按普通域名算，最多多带同一平台下别的子域的 Cookie。
const MULTI_TENANT_SUFFIXES = [
  "github.io", "githubusercontent.com", "gitlab.io", "bitbucket.io", "github.dev", "app.github.dev",
  "vercel.app", "now.sh", "netlify.app", "netlify.com", "pages.dev", "workers.dev", "trycloudflare.com",
  "herokuapp.com", "herokussl.com", "appspot.com", "web.app", "firebaseapp.com", "cloudfunctions.net", "run.app",
  "azurewebsites.net", "azurestaticapps.net", "cloudapp.net", "cloudapp.azure.com", "blob.core.windows.net",
  "amazonaws.com", "s3.amazonaws.com", "elasticbeanstalk.com", "cloudfront.net", "awsapprunner.com", "amplifyapp.com",
  "onrender.com", "fly.dev", "railway.app", "up.railway.app", "deno.dev", "glitch.me", "repl.co", "replit.app", "replit.dev",
  "surge.sh", "ngrok.io", "ngrok-free.app", "ngrok.app", "loca.lt", "codesandbox.io", "csb.app", "stackblitz.io",
  "webcontainer.io", "gitpod.io", "blogspot.com", "wordpress.com", "wpcomstaging.com", "tumblr.com", "myshopify.com",
  "notion.site", "webflow.io", "framer.app", "framer.website", "carrd.co", "neocities.org", "readthedocs.io",
  "translate.goog", "duckdns.org", "dyndns.org", "no-ip.org", "qcloudapp.com", "myqcloud.com", "aliyuncs.com"
];

/// 粗略的「同一站点」：比较主机名最后两段（`co.uk` 这类两级后缀、多租户平台后缀多留一段）。
function siteOf(hostname) {
  const host = hostname.toLowerCase().replace(/\.$/, "");
  // IP 地址没有「站点」，只认完全相同的地址（否则 10.0.1.5 和 192.168.1.5 都会变成 "1.5"）。
  if (host.includes(":") || /^\d+(\.\d+){3}$/.test(host)) return host;
  const labels = host.split(".").filter(Boolean);
  let suffixLabels = 1;
  for (const suffix of MULTI_TENANT_SUFFIXES) {
    if (host === suffix || host.endsWith("." + suffix)) suffixLabels = Math.max(suffixLabels, suffix.split(".").length);
  }
  if (suffixLabels === 1 && labels.length >= 3) {
    const secondLevel = labels[labels.length - 2];
    const tld = labels[labels.length - 1];
    if (tld.length === 2 && CC_SECOND_LEVEL.has(secondLevel)) suffixLabels = 2;
  }
  // 主机名本身就是公共后缀（例如 github.io）：只认它自己。
  if (labels.length <= suffixLabels) return host;
  return labels.slice(-(suffixLabels + 1)).join(".");
}

/// 要带去卡片的 Cookie 来源：标签页真实地址、选区给的地址，以及页面调用过的同站点接口域名（例如 api.example.com）。
/// 额外的地址必须和标签页协议相同：http 页面不能借 https 子域带走 Secure Cookie。
function cookieSourceURLs(tabURL, payloadURL, relatedOrigins) {
  const urls = [];
  let site = null;
  let protocol = null;
  try {
    const tab = new URL(tabURL);
    if (tab.protocol !== "https:" && tab.protocol !== "http:") return urls;
    site = siteOf(tab.hostname);
    protocol = tab.protocol;
    urls.push(tab.href);
  } catch {
    return urls;
  }
  const sameSite = (value) => {
    try {
      const u = new URL(value);
      return u.protocol === protocol && siteOf(u.hostname) === site;
    } catch {
      return false;
    }
  };
  if (isWebURL(payloadURL) && sameSite(payloadURL)) urls.push(payloadURL);
  for (const origin of (Array.isArray(relatedOrigins) ? relatedOrigins : []).slice(0, MAX_RELATED_ORIGINS)) {
    if (sameSite(origin)) urls.push(origin + "/");
  }
  return Array.from(new Set(urls));
}

// 按 UTF-8 字节数算（发给本机应用的消息是 UTF-8），中文和 emoji 一个字符占 3–4 字节。
function utf8Length(text) {
  let bytes = 0;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code < 0x80) bytes += 1;
    else if (code < 0x800) bytes += 2;
    else if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length) { bytes += 4; i += 1; }
    else bytes += 3;
  }
  return bytes;
}

/// 页面交来的 Web Storage 快照：只留字符串键值，合计不超过 `MAX_STORAGE_BYTES` 字节。
function plainStringMap(value) {
  const out = {};
  if (!value || typeof value !== "object" || Array.isArray(value)) return out;
  let total = 0;
  for (const [key, val] of Object.entries(value)) {
    if (typeof val !== "string") continue;
    total += utf8Length(key) + utf8Length(val);
    if (total > MAX_STORAGE_BYTES) break;
    out[key] = val;
  }
  return out;
}

async function collectCookies(urls, storeId) {
  const seen = new Map();
  for (const url of urls) {
    try {
      const query = storeId ? { url, storeId } : { url };
      for (const c of await chrome.cookies.getAll(query)) {
        const key = `${c.name}|${c.domain}|${c.path}`;
        if (seen.has(key)) continue;
        seen.set(key, {
          name: c.name,
          value: c.value,
          domain: c.domain,
          path: c.path || "/",
          expiresAt: typeof c.expirationDate === "number" ? c.expirationDate : null,
          isSecure: Boolean(c.secure),
          isHTTPOnly: Boolean(c.httpOnly),
          sameSite: c.sameSite || null
        });
      }
    } catch (err) {
      console.warn("[PeekPin] cookies.getAll failed:", url, err);
    }
  }
  return Array.from(seen.values());
}

chrome.action.onClicked.addListener((tab) => {
  quiet(startPickInTab(tab, { launchApp: true }));
});

chrome.commands.onCommand.addListener((command) => {
  if (command === "toggle-pick") {
    quiet(startPickInFocusedTab({ launchApp: true }));
  }
});

chrome.runtime.onInstalled.addListener(() => {
  quiet(ensureProfileID());
  quiet(passiveConnect({ force: true }));
});

chrome.runtime.onStartup.addListener(() => {
  quiet(passiveConnect({ force: true }));
});

chrome.windows.onFocusChanged.addListener((windowId) => {
  if (windowId !== chrome.windows.WINDOW_ID_NONE) {
    quiet(passiveConnect({ fromFocus: true }));
  }
});

chrome.tabs.onActivated.addListener((info) => {
  quiet(passiveConnect());
  quiet(syncSingleTabPopup(info.tabId));
  invalidatePickAttemptExceptTab(info.tabId);
  quiet(withPickState(async () => {
    const ended = await endPickIf((pick) => pick.tabID !== info.tabId);
    if (!ended) return;
    try {
      await chrome.tabs.sendMessage(ended.tabID, { type: "PIN_CANCEL_PICK", pickID: ended.pickID });
    } catch {
      // 原标签页可能已关闭、跳转，或选区脚本还没注入完
    }
    void postIfConnected({ type: "pickCancelled" });
  }));
});

chrome.tabs.onRemoved.addListener((tabId) => {
  invalidatePickAttemptForTab(tabId);
  quiet(withPickState(async () => {
    if (await endPickIf((pick) => pick.tabID === tabId)) void postIfConnected({ type: "pickCancelled" });
  }));
  quiet(detachMirrorsInTab(tabId, "tabClosed", { dropDescriptors: true }));
  quiet(forgetPinSourceTab(tabId));
});

// 整页刷新、跳到别的网址时内容脚本跟着页面销毁，来不及自己说一声；单页应用的站内跳转不触发 loading，由内容脚本自己处理。
// 不在 loading 时立刻拆镜像：SPA 也可能上报 loading，等 complete 后逐个核对页面里还有没有镜像会话才算真的换页。
chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  if (changeInfo.url || changeInfo.status === "complete") {
    quiet(syncSingleTabPopup(tabId, tab));
  }
  if (changeInfo.status === "loading") {
    invalidatePickAttemptForTab(tabId);
    quiet(endPickInNavigatedTab(tabId));
    return;
  }
  if (changeInfo.status === "complete") {
    quiet(enqueueMirrorSerial(() => verifyMirrorsInTab(tabId)));
  }
});

/// 页面加载完成后核对：标签页里的内容脚本还在、镜像会话还在（同文档 SPA 跳转）就保留路由；不在了才是真的换页。
async function verifyMirrorsInTab(tabID) {
  const ids = await mirrorsInTab(tabID);
  if (ids.length === 0) return;
  let tab = null;
  try { tab = await chrome.tabs.get(tabID); } catch { tab = null; }
  for (const mirrorID of ids) {
    let reply = null;
    try {
      // 同文档 SPA 跳转后 originURL 已经变了，只按会话是否还在判断文档有没有被换掉。
      reply = await chrome.tabs.sendMessage(tabID, { type: "PIN_MIRROR_ALIVE", mirrorID });
    } catch {
      reply = null;
    }
    if (reply && reply.ok) {
      await clearMirrorNavigatedNotified(mirrorID);
      continue;
    }
    // 整页加载后内容脚本没了：如果回到了源页面 URL（或同页重载），按描述符重新注入并复活镜像。
    const descriptor = await mirrorDescriptor(mirrorID);
    const reviveReply = matchesMirrorTab(tab, descriptor) ? await reviveMirrorInTab(tabID, mirrorID, descriptor) : null;
    if (reviveReply) {
      await clearMirrorNavigatedNotified(mirrorID);
      continue;
    }
    // 保留路由和描述符：用户从 bfcache 后退或回到原 URL 时还能复活；同一轮离开只提示一次。
    if (!(await wasMirrorNavigatedNotified(mirrorID))) {
      await markMirrorNavigatedNotified(mirrorID);
      postMirrorDetached(mirrorID, "navigated");
    }
  }
}

/// 选区所在的页面换掉了：选区界面随旧页面一起没了，主应用还以为在选区，告诉它已取消。
/// 万一是没换文档的站内跳转，选区界面还在，也一并关掉，两边保持一致。
async function endPickInNavigatedTab(tabId) {
  await withPickState(async () => {
    const ended = await endPickIf((pick) => pick.tabID === tabId);
    if (!ended) return;
    void postIfConnected({ type: "pickCancelled" });
    try {
      await chrome.tabs.sendMessage(tabId, { type: "PIN_CANCEL_PICK", pickID: ended.pickID });
    } catch {
      // 旧页面的内容脚本已经没了
    }
  });
}

/// 标签页关了或换页了：里面的镜像都断了，告诉主应用（卡片改为自己打开网址），并忘掉这些会话。
async function detachMirrorsInTab(tabId, reason, { dropDescriptors = false } = {}) {
  const ids = await mirrorsInTab(tabId);
  await forgetMirrorTabs(ids, { dropDescriptors });
  for (const mirrorID of ids) postMirrorDetached(mirrorID, reason);
}

async function queryPopupStatus() {
  let hostState = "offline";
  if (nativePort && nativePortState?.confirmed) {
    hostState = "connected";
  } else {
    const probe = await ensurePortVerified(false, HOST_PROBE_MS);
    hostState = probe.ok ? "connected" : probe.hostState;
    if (probe.ok) await markConnected();
  }
  const tab = await focusedTab();
  return {
    hostState,
    websiteURL: WEBSITE_URL,
    activeTab: tab ? { id: tab.id, injectable: isInjectableURL(tab.url) } : null
  };
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (!message || typeof message !== "object") return;
  if (sender.id !== chrome.runtime.id) return;

  // 扩展弹窗页面发来的控制消息（无 sender.tab）。
  if (!sender.tab) {
    if (message.type === "PIN_POPUP_STATUS") {
      runResponder(async () => {
        sendResponse(await queryPopupStatus());
      }, sendResponse);
      return true;
    }

    if (message.type === "PIN_POPUP_LAUNCH") {
      runResponder(async () => {
        const probe = await ensurePortVerified(true, HOST_LAUNCH_PROBE_MS);
        const tab = await focusedTab();
        const activeTab = tab ? { id: tab.id, injectable: isInjectableURL(tab.url) } : null;
        if (!probe.ok) {
          sendResponse({ ok: false, hostState: probe.hostState, activeTab });
          return;
        }
        let startedPick = false;
        if (tab && isInjectableURL(tab.url)) {
          startedPick = await startPickInTab(tab, { launchApp: false });
        }
        sendResponse({ ok: true, hostState: "connected", startedPick, activeTab });
      }, sendResponse);
      return true;
    }

    if (message.type === "PIN_POPUP_START_PICK") {
      runResponder(async () => {
        const probe = await ensurePortVerified(true, HOST_LAUNCH_PROBE_MS);
        if (!probe.ok) {
          sendResponse({ ok: false, hostState: probe.hostState });
          return;
        }
        const started = await startPickInFocusedTab({ launchApp: false });
        sendResponse({ ok: started, hostState: "connected" });
      }, sendResponse);
      return true;
    }

    if (message.type === "PIN_OPEN_DOWNLOAD") {
      runResponder(async () => {
        await openDownloadPage();
        sendResponse({ ok: true });
      }, sendResponse);
      return true;
    }
    return;
  }

  // 以下只认自己注入到网页标签页里的内容脚本发来的消息。
  if (message.type === "PIN_OPEN_DOWNLOAD") {
    runResponder(async () => {
      await openDownloadPage();
      sendResponse({ ok: true });
    }, sendResponse);
    return true;
  }

  if (message.type === "PIN_RETRY_PICK") {
    runResponder(async () => {
      const started = await startPickInTab(sender.tab, { launchApp: true });
      sendResponse({ ok: started });
    }, sendResponse);
    return true;
  }

  if (message.type === "PIN_COMMIT_TARGET") {
    runResponder(async () => {
      const tabID = sender.tab.id ?? null;
      const tabURL = sender.tab.url;
      const pickID = typeof message.pickID === "string" ? message.pickID : null;
      // 只收这次选区里、顶层页面发来的提交，而且钉住的地址必须和标签页同源：
      // 页面里能伪造选区、能塞外站链接，但改不了标签页地址和发消息的框架。
      const pick = await currentPick();
      const payloadIn = message.payload && typeof message.payload === "object" ? message.payload : null;
      const valid = typeof tabID === "number"
        && sender.frameId === 0
        && pick && pick.tabID === tabID && pickID !== null && pick.pickID === pickID
        && payloadIn && isWebURL(payloadIn.url) && isWebURL(tabURL)
        && originOf(payloadIn.url) === originOf(tabURL);
      if (!valid) {
        sendResponse({ ok: false, reason: "invalidTarget" });
        return;
      }
      const profileID = await ensureProfileID();
      // 无痕窗口里的登录不带进卡片（卡片的登录容器是持久的），也不把这个网站记成可重新同步登录。
      const incognito = Boolean(sender.tab.incognito);
      // Cookie 按标签页的真实地址取，不信任页面里算出来的地址；只额外带上同站点的地址。
      const urls = cookieSourceURLs(tabURL, payloadIn.url, message.relatedOrigins);
      const cookies = incognito ? [] : await collectCookies(urls, sender.tab.cookieStoreId);
      let initialZoom = 1.0;
      if (typeof tabID === "number") {
        try {
          initialZoom = await chrome.tabs.getZoom(tabID);
        } catch {
          initialZoom = 1.0;
        }
      }
      const mirrorID = typeof payloadIn.mirrorID === "string" && MIRROR_ID_PATTERN.test(payloadIn.mirrorID) ? payloadIn.mirrorID : null;
      // 只抄主应用认识的字段，页面塞进来的别的东西不转发。
      const payload = {
        url: payloadIn.url,
        title: typeof payloadIn.title === "string" ? payloadIn.title.slice(0, 1000) : "",
        screenOrigin: payloadIn.screenOrigin,
        target: payloadIn.target,
        preferCaptureFallback: Boolean(payloadIn.preferCaptureFallback),
        freezeOnPin: Boolean(payloadIn.freezeOnPin),
        mirrorID,
        profileID,
        sourceTabID: tabID,
        sourceDocumentID: sender.documentId,
        sourcePageURL: sender.url ?? tabURL,
        incognito,
        initialZoom,
        session: {
          cookies,
          localStorage: incognito ? {} : plainStringMap(message.localStorage),
          sessionStorage: incognito ? {} : plainStringMap(message.sessionStorage)
        }
      };
      // 镜像会话归属这个标签页：之后只有这个标签页能上报它的镜像事件。先登记再发，主应用要镜像时找得到。
      if (mirrorID) {
        await rememberMirrorTab(mirrorID, tabID);
        await rememberMirrorDescriptor(mirrorID, {
          url: payload.sourcePageURL || tabURL,
          permalink: payload.target && payload.target.identity ? payload.target.identity.permalink : null,
          selector: payload.target && typeof payload.target.selector === "string" ? payload.target.selector : null,
          identity: payload.target && payload.target.identity ? payload.target.identity : null,
          fallback: payload.target && payload.target.fallback ? payload.target.fallback : null,
          incognito,
          sourceTabID: tabID
        });
      }
      await rememberPinSourceTab(tabID);
      if (!incognito) await authorizeSessionOrigin(tabURL);
      const posted = await postToNativeDetailed({ type: "pinWebTarget", payload }, { launchApp: true });
      let ok = posted.ok;
      let reason = posted.reason || "offline";
      if (posted.ok) {
        const check = await verifyPortAlive(posted.state, HOST_LAUNCH_PROBE_MS);
        ok = check.ok;
        reason = check.hostState;
      } else {
        const { hostState = "offline" } = await chrome.storage.session.get("hostState");
        reason = hostState === "connected" ? reason : hostState;
      }
      if (!ok) {
        if (mirrorID) await forgetMirrorTabs([mirrorID], { dropDescriptors: true });
        await withPickState(() => endPickIf((pick) => pick.tabID === tabID));
        if (typeof tabID === "number") {
          await showInPageNotice(tabID, reason);
        }
      }
      sendResponse(ok ? { ok: true } : { ok: false, reason });
    }, sendResponse);
    return true;
  }

  if (message.type === "PIN_MIRROR_EVENT") {
    const event = message.event;
    if (event && typeof event.mirrorID === "string" && typeof sender.tab.id === "number") {
      // 镜像会话在钉住时绑定到源标签页；别的标签页冒用这个编号发来的快照、补丁一律丢掉。
      // 核对归属要读存储，排队逐条处理，快照和补丁按收到的顺序转给主应用。
      const tabID = sender.tab.id;
      const run = mirrorEventQueue.then(async () => {
        if (await mirrorTab(event.mirrorID) !== tabID) return;
        if (event.kind === "detached" && ["tabClosed", "navigated", "sessionGone"].includes(event.reason)) {
          await forgetMirrorTabs([event.mirrorID]);
        }
        void postIfConnected({ type: "mirrorEvent", mirror: event });
      });
      mirrorEventQueue = run.catch(() => {});
    }
    return;
  }

  if (message.type === "PIN_PICK_CANCELLED") {
    const tabID = sender.tab.id;
    const pickID = typeof message.pickID === "string" ? message.pickID : null;
    quiet(withPickState(async () => {
      const ended = await endPickIf((pick) => pick.tabID === tabID && (pickID === null || pick.pickID === pickID));
      if (ended) void postIfConnected({ type: "pickCancelled" });
    }));
    sendResponse({ ok: true });
  }
});

// Service Worker 被唤醒时试着连一次（不拉起主应用），让主应用的快捷键能反向触发选区；
// 宿主已确认未安装或已达重连上限时跳过，不再反复拉起空连接。
quiet(passiveConnect());
