// Generated from @deepseek-ai/dsh-client-ui-sidebar-browser 0.2.1-rc.5 (MIT). Run npm run build:browser.
window.__ModuleLoader__.load({
	id: "@kode/dsh-browser",
	factory: (require) => {
		const kodeBrowserPage = (() => { const module = {exports:{}}; const exports = module.exports;
var __defProp = Object.defineProperty;
var __getOwnPropDesc = Object.getOwnPropertyDescriptor;
var __getOwnPropNames = Object.getOwnPropertyNames;
var __hasOwnProp = Object.prototype.hasOwnProperty;
var __export = (target, all) => {
  for (var name in all)
    __defProp(target, name, { get: all[name], enumerable: true });
};
var __copyProps = (to, from, except, desc) => {
  if (from && typeof from === "object" || typeof from === "function") {
    for (let key of __getOwnPropNames(from))
      if (!__hasOwnProp.call(to, key) && key !== except)
        __defProp(to, key, { get: () => from[key], enumerable: !(desc = __getOwnPropDesc(from, key)) || desc.enumerable });
  }
  return to;
};
var __toCommonJS = (mod) => __copyProps(__defProp({}, "__esModule", { value: true }), mod);

// packages/browser/client-provider.js
var client_provider_exports = {};
__export(client_provider_exports, {
  createBrowserPageFactory: () => createBrowserPageFactory,
  installSidebarBrowserAgent: () => installSidebarBrowserAgent,
  renderPartnerAuthQueue: () => renderPartnerAuthQueue
});
module.exports = __toCommonJS(client_provider_exports);

// packages/browser/agent-page-dom.js
function pageOperation({ action, expected, ref, snapshotId, text, direction }) {
  const url = location.href;
  const documentId = performance.timeOrigin;
  if (expected && (url !== expected.url || expected.documentId !== void 0 && documentId !== expected.documentId)) return { changed: true };
  const clean = (value, limit) => String(value ?? "").replace(/\s+/g, " ").trim().slice(0, limit);
  const selector = "a[href], button, input:not([type=hidden]), select, textarea, summary, [contenteditable=true], [role=button], [role=link], [role=checkbox], [role=menuitem], [role=tab], [role=textbox]";
  const visible = (element2) => element2.getClientRects().length && getComputedStyle(element2).visibility === "visible" && !element2.closest("[inert], [aria-hidden=true]");
  const controls = () => {
    const root = document.body ?? document.documentElement;
    if (!root) return [];
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT);
    const elements = [];
    for (let visited = 0; visited < 1e4 && elements.length < 100; visited++) {
      const element2 = walker.nextNode();
      if (!element2) break;
      if (element2.matches(selector) && visible(element2)) elements.push(element2);
    }
    return elements;
  };
  const identity = (element2) => {
    const role = clean(element2.getAttribute("role") || element2.localName, 30);
    const label = clean(element2.getAttribute("aria-label") || [...element2.labels ?? []].map((item) => item.textContent).join(" ") || element2.innerText || element2.getAttribute("placeholder") || element2.getAttribute("title") || element2.getAttribute("name"), 140);
    const identity2 = [role, label, element2.id, element2.getAttribute("name"), element2.getAttribute("type"), element2.getAttribute("href")].map((value) => clean(value, 240)).join("\n");
    return { role, label, identity: identity2 };
  };
  const registry = Symbol.for("kode.sidebar.browser.snapshot");
  if (action === "snapshot") {
    const elements = controls();
    Object.defineProperty(window, registry, { value: { snapshotId, targets: elements.map((element2) => new WeakRef(element2)) }, configurable: true });
    return {
      title: clean(document.title, 300),
      text: document.body?.innerText?.slice(0, 14e3) ?? "",
      url,
      documentId,
      elements: elements.map(identity)
    };
  }
  if (action === "scroll") {
    const amount = Math.round(innerHeight * 0.8);
    window.scrollBy(0, direction === "up" ? -amount : amount);
    return { ok: true };
  }
  if (action === "press") return { ok: true };
  const snapshot = window[registry];
  const element = ref ? snapshot?.snapshotId === ref.snapshotId ? snapshot.targets[ref.index]?.deref() : void 0 : document.activeElement;
  if (!(element instanceof HTMLElement) || !element.isConnected || ref && (!visible(element) || identity(element).identity !== ref.identity)) return { changed: true };
  if (element.matches(":disabled, [aria-disabled=true]")) return { error: "\u8BE5\u6D4F\u89C8\u5668\u63A7\u4EF6\u5DF2\u7981\u7528\uFF0C\u65E0\u6CD5\u64CD\u4F5C\u3002" };
  if (action === "click") {
    if (!ref || element.matches("input[type=file]")) return { error: "\u6240\u9009\u6D4F\u89C8\u5668\u63A7\u4EF6\u65E0\u6CD5\u70B9\u51FB\uFF08\u4E0D\u652F\u6301\u70B9\u51FB\u6587\u4EF6\u4E0A\u4F20\u63A7\u4EF6\u6216\u65E0\u6548\u63A7\u4EF6\uFF09\u3002" };
    element.scrollIntoView({ block: "nearest", inline: "nearest" });
    element.focus({ preventScroll: true });
    element.click();
    return { ok: true };
  }
  if (!element.matches("textarea:not([readonly]), input:not([readonly]):is([type=text],[type=password],[type=email],[type=search],[type=url],[type=tel],[type=number],:not([type])), [contenteditable=true]")) {
    return { error: "\u8BF7\u5148\u9009\u4E2D\u53EF\u7F16\u8F91\u7684\u8F93\u5165\u6846\u540E\u518D\u8F93\u5165\u5185\u5BB9\u3002" };
  }
  element.focus();
  if (!document.execCommand("insertText", false, text)) return { error: "\u8BE5\u6D4F\u89C8\u5668\u63A7\u4EF6\u672A\u80FD\u63A5\u53D7\u8F93\u5165\u7684\u6587\u672C\u3002" };
  return { ok: true };
}

// packages/browser/agent-page.js
var endpoint = "/api/kode/browser-agent";
var cliHandled = Symbol("browser-use-handled");
var BACKGROUND_WORKER_SESSION_ID = "__kode_desktop_background__";
var SESSION_ID_RE = /^[\w-]{1,160}$/;
var LOGIN_HOST_RE = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)*[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i;
var AUTH_CHALLENGE_CODES = /* @__PURE__ */ new Set(["AUTH_REQUIRED", "CAPTCHA_REQUIRED"]);
var AUTH_REVEAL_COOLDOWN_MS = 3e4;
var AUTH_PENDING_TTL_MS = 5 * 60 * 1e3;
var AUTH_QUEUE_TTL_MS = 30 * 60 * 1e3;
var AUTH_QUEUE_MAX_ITEMS = 64;
var AUTH_REVEAL_TIMEOUT_MS = 1e4;
var AUTH_RESUME_TIMEOUT_MS = 15e3;
var captureLimit = Math.ceil(4 * 1024 * 1024 / 3) * 4;
var keyCodes = {
  Enter: "Enter",
  Escape: "Escape",
  Tab: "Tab",
  Backspace: "Backspace",
  ArrowUp: "Up",
  ArrowDown: "Down",
  ArrowLeft: "Left",
  ArrowRight: "Right"
};
var STAGE_LABELS = {
  navigate: "\u9875\u9762\u5BFC\u822A",
  snapshot: "\u83B7\u53D6\u9875\u9762\u5FEB\u7167",
  click: "\u70B9\u51FB\u9875\u9762\u63A7\u4EF6",
  type: "\u8F93\u5165\u9875\u9762\u6587\u672C",
  press: "\u53D1\u9001\u952E\u76D8\u6309\u952E",
  scroll: "\u6EDA\u52A8\u9875\u9762",
  screenshot: "\u622A\u53D6\u9875\u9762\u753B\u9762",
  browser: "\u6D4F\u89C8\u5668\u64CD\u4F5C"
};
var STRUCTURED_CODES = /* @__PURE__ */ new Set([
  "AUTH_REQUIRED",
  "CAPTCHA_REQUIRED",
  "NAV_TIMEOUT",
  "NAV_FORBIDDEN",
  "NAV_NETWORK",
  "NAV_CERTIFICATE",
  "OP_TIMEOUT",
  "NO_TAB",
  "NO_HOST_BROWSER",
  "FORBIDDEN_ORIGIN",
  "INVALID_URL"
]);
var STRUCTURED_CODE_PREFIX_RE = /^(AUTH_REQUIRED|CAPTCHA_REQUIRED|NAV_TIMEOUT|NAV_FORBIDDEN|NAV_NETWORK|NAV_CERTIFICATE|OP_TIMEOUT|NO_TAB|NO_HOST_BROWSER|FORBIDDEN_ORIGIN|INVALID_URL)(?:[:：]\s*|$)/;
function stageLabel(stage) {
  return STAGE_LABELS[stage] ?? "\u6D4F\u89C8\u5668\u64CD\u4F5C";
}
function stripElectronIpcPrefix(message) {
  return String(message ?? "").replace(/^Error invoking remote method '[^']+':\s*(?:Error:\s*)?/i, "").trim();
}
function sanitizeUrl(rawUrl) {
  if (typeof rawUrl !== "string" || !rawUrl) return void 0;
  try {
    const parsed = new URL(rawUrl);
    if (["http:", "https:"].includes(parsed.protocol)) {
      return `${parsed.origin}${parsed.pathname}`;
    }
  } catch {
  }
  return void 0;
}
function hostOf(rawUrl) {
  if (typeof rawUrl !== "string" || !rawUrl) return void 0;
  try {
    const parsed = new URL(rawUrl);
    if (["http:", "https:"].includes(parsed.protocol)) return parsed.hostname;
  } catch {
  }
  return void 0;
}
function extractUrlFromText(text) {
  const match = String(text ?? "").match(/https?:\/\/[^\s）)"'<>]+/i);
  return match ? sanitizeUrl(match[0]) : void 0;
}
function sanitizeUrlsInText(text) {
  return String(text ?? "").replace(/https?:\/\/[^\s）)"'<>]+/gi, (match) => sanitizeUrl(match) ?? match);
}
function isTimeoutLike(error, message) {
  return error?.name === "TimeoutError" || /signal timed out|timed?\s*out/i.test(message);
}
function isAbortLike(error, message) {
  return error?.name === "AbortError" || /\babort(?:ed)?\b/i.test(message);
}
function createCodedError(code, message, extra = {}) {
  return Object.assign(new Error(message), { code, ...extra });
}
function formatBrowserErrorPayload(error, { stage = "browser", url = "" } = {}) {
  if (error?.browserError && typeof error.browserError === "object") {
    return error.browserError;
  }
  const raw = sanitizeUrlsInText(stripElectronIpcPrefix(error?.message ?? ""));
  const prefixMatch = raw.match(STRUCTURED_CODE_PREFIX_RE);
  const explicitCode = typeof error?.code === "string" && STRUCTURED_CODES.has(error.code) ? error.code : prefixMatch?.[1];
  const candidateUrl = sanitizeUrl(error?.url) ?? extractUrlFromText(raw) ?? sanitizeUrl(url);
  const urlSuffix = candidateUrl ? `\uFF08\u5F53\u524D\u5730\u5740\uFF1A${candidateUrl}\uFF09` : "";
  const resolveLoginHost = (code) => {
    if (code !== "AUTH_REQUIRED" && code !== "CAPTCHA_REQUIRED") return void 0;
    return typeof error?.loginHost === "string" && error.loginHost ? error.loginHost : hostOf(candidateUrl);
  };
  if (explicitCode) {
    const message = (raw || `${explicitCode}\uFF1A${stageLabel(stage)}\u5931\u8D25${urlSuffix}\u3002`).slice(0, 400);
    const loginHost = resolveLoginHost(explicitCode);
    return {
      code: explicitCode,
      message,
      ...candidateUrl ? { url: candidateUrl } : {},
      ...loginHost ? { loginHost } : {}
    };
  }
  if (isTimeoutLike(error, raw)) {
    const timeoutCode = stage === "navigate" ? "NAV_TIMEOUT" : "OP_TIMEOUT";
    const message = `${timeoutCode}\uFF1A${stageLabel(stage)}\u8D85\u65F6${urlSuffix}\uFF0C\u9875\u9762\u52A0\u8F7D\u8FC7\u6162\u6216\u7B49\u5F85\u8BA4\u8BC1\u54CD\u5E94\uFF0C\u8BF7\u68C0\u67E5\u7F51\u7EDC\u6216\u624B\u52A8\u6253\u5F00\u9875\u9762\u540E\u91CD\u8BD5\u3002`.slice(0, 400);
    return {
      code: timeoutCode,
      message,
      ...candidateUrl ? { url: candidateUrl } : {}
    };
  }
  if (isAbortLike(error, raw)) {
    const timeoutCode = stage === "navigate" ? "NAV_TIMEOUT" : "OP_TIMEOUT";
    const message = `${timeoutCode}\uFF1A${stageLabel(stage)}\u5DF2\u4E2D\u65AD\u6216\u8D85\u65F6${urlSuffix}\uFF0C\u8BF7\u91CD\u8BD5\u3002`.slice(0, 400);
    return {
      code: timeoutCode,
      message,
      ...candidateUrl ? { url: candidateUrl } : {}
    };
  }
  if (raw && /[\u4e00-\u9fff]/.test(raw)) {
    return raw.slice(0, 400);
  }
  return `\u4FA7\u680F\u6D4F\u89C8\u5668${stageLabel(stage)}\u672A\u80FD\u5B8C\u6210${urlSuffix}\uFF0C\u8BF7\u7A0D\u540E\u91CD\u8BD5\u3002`.slice(0, 400);
}
function wrapBrowserError(error, ctxState) {
  const payload = formatBrowserErrorPayload(error, ctxState);
  const message = typeof payload === "string" ? payload : payload.message;
  return Object.assign(new Error(message), {
    browserError: payload,
    ...typeof payload === "object" ? { code: payload.code, url: payload.url, loginHost: payload.loginHost } : {}
  });
}
function computeStepTimeoutMs(expiresAt) {
  const remaining = expiresAt - Date.now();
  if (remaining <= 0) return 0;
  if (remaining < 1500) return Math.max(1, remaining);
  return Math.min(2e4, Math.max(1500, remaining - 1500));
}
function wait(ms, signal) {
  return new Promise((resolve) => {
    if (signal.aborted) {
      resolve();
      return;
    }
    const done = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal.addEventListener("abort", done, { once: true });
  });
}
async function until(read, signal) {
  while (!signal.aborted) {
    const value = read();
    if (value) return value;
    await wait(60, signal);
  }
  signal.throwIfAborted();
}
function raceWithSignal(promise, signal) {
  if (!signal) return promise;
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
    Promise.resolve(promise).then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      }
    );
  });
}
function pageUrl(element) {
  const url = element.getURL();
  if (!URL.canParse(url) || !["http:", "https:"].includes(new URL(url).protocol)) {
    throw createCodedError("NO_TAB", "NO_TAB\uFF1A\u5F53\u524D\u4F1A\u8BDD\u5C1A\u672A\u6253\u5F00\u6709\u6548\u7684 HTTP(S) \u9875\u9762\uFF0C\u8BF7\u5148\u8C03\u7528 navigate \u8BBF\u95EE\u76EE\u6807\u7F51\u5740\u3002");
  }
  return url;
}
function activeTab(sidebar, sessionId) {
  if (sidebar.commandTarget?.(null)?.sessionId !== sessionId) {
    throw new Error("\u4FA7\u680F\u5F53\u524D\u5DF2\u5207\u6362\u81F3\u5176\u4ED6\u4F1A\u8BDD\uFF0C\u8BF7\u91CD\u65B0\u64CD\u4F5C\u3002");
  }
  return sidebar.active?.();
}
function findSessionBrowserTab(sidebar, pages, selection) {
  const active = activeTab(sidebar, selection.sessionId);
  if (active?.kind === "browser") return active;
  const sessionPages = pages.get(selection.sessionId);
  const tabsInSession = typeof sidebar.tabsIn === "function" ? sidebar.tabsIn(selection.sessionId) : void 0;
  if (Array.isArray(tabsInSession)) {
    const mountedMatch = tabsInSession.find((tab) => tab?.kind === "browser" && sessionPages?.get(tab.id)?.host === selection.host);
    if (mountedMatch) return mountedMatch;
    const anyBrowser = tabsInSession.find((tab) => tab?.kind === "browser");
    if (anyBrowser) return anyBrowser;
  }
  if (sessionPages) {
    for (const [id, entry] of sessionPages.entries()) {
      if (entry?.host === selection.host) return { id, kind: "browser" };
    }
  }
  const openTabs = sidebar.openTabs?.getSnapshot?.();
  if (Array.isArray(openTabs)) {
    const openMatch = openTabs.find((tab) => tab?.sessionId === selection.sessionId && tab?.kind === "browser" && tab?.tabId);
    if (openMatch) return { id: openMatch.tabId, kind: "browser" };
  }
  return void 0;
}
function ensureExpanded(sidebar) {
  if (typeof sidebar.isExpanded === "function" && !sidebar.isExpanded()) {
    sidebar.toggleExpanded?.();
    return true;
  }
  return false;
}
function isWindowFocused() {
  return typeof document?.hasFocus === "function" ? Boolean(document.hasFocus()) : true;
}
function hasMountedBrowserTab(pages, sessionId) {
  return Boolean(pages.get(sessionId)?.size);
}
function hasUnmountedSidebarBrowserTab(sidebar, sessionId) {
  const tabsInSession = typeof sidebar?.tabsIn === "function" ? sidebar.tabsIn(sessionId) : void 0;
  if (Array.isArray(tabsInSession) && tabsInSession.some((tab) => tab?.kind === "browser")) return true;
  const openTabs = sidebar?.openTabs?.getSnapshot?.();
  return Array.isArray(openTabs) && openTabs.some((tab) => tab?.sessionId === sessionId && tab?.kind === "browser" && tab?.tabId);
}
function resolveAuthRevealTarget(event, parseAddress) {
  for (const raw of [event?.requestedUrl, event?.url]) {
    if (typeof raw !== "string" || !raw) continue;
    try {
      return validateNavigateUrl(raw, parseAddress);
    } catch {
    }
  }
  return void 0;
}
function bindKodeLocale(ctx) {
  const locale = ctx?.locale;
  if (!locale || typeof locale.bind !== "function") return null;
  return {
    t: locale.bind("kode"),
    subscribe: typeof locale.subscribe === "function" ? locale.subscribe.bind(locale) : () => () => {
    },
    revision: () => locale.getSnapshot?.()?.revision ?? 0
  };
}
function translateAuthCopy(locale, key, params) {
  if (typeof locale?.t === "function") {
    try {
      const text = locale.t(key, params);
      if (typeof text === "string" && text) return text;
    } catch {
    }
  }
  return params ? String(key).replace(/\{(\w+)\}/g, (match, name) => Object.hasOwn(params, name) ? String(params[name]) : match) : String(key);
}
function sanitizeLoginHost(value, fallbackUrl) {
  if (typeof value === "string" && LOGIN_HOST_RE.test(value.trim())) return value.trim();
  return hostOf(fallbackUrl) ?? "";
}
function sanitizeSourceTitle(value) {
  if (typeof value !== "string") return "";
  return value.replace(/\s+/g, " ").trim().slice(0, 80);
}
function findAuthRevealTab(sidebar, pages, sessionId, host) {
  if (typeof sidebar?.commandTarget === "function" && sidebar.commandTarget(null)?.sessionId !== sessionId) {
    return void 0;
  }
  const active = sidebar?.active?.();
  if (active?.kind === "browser") return active;
  const sessionPages = pages.get(sessionId);
  const tabsInSession = typeof sidebar?.tabsIn === "function" ? sidebar.tabsIn(sessionId) : void 0;
  if (Array.isArray(tabsInSession)) {
    const mountedMatch = tabsInSession.find((tab) => tab?.kind === "browser" && sessionPages?.get(tab.id)?.host === host);
    if (mountedMatch) return mountedMatch;
    const anyBrowser = tabsInSession.find((tab) => tab?.kind === "browser");
    if (anyBrowser) return anyBrowser;
  }
  if (sessionPages) {
    for (const [id, entry] of sessionPages.entries()) {
      if (entry?.host === host) return { id, kind: "browser" };
    }
  }
  const openTabs = sidebar?.openTabs?.getSnapshot?.();
  if (Array.isArray(openTabs)) {
    const openMatch = openTabs.find((tab) => tab?.sessionId === sessionId && tab?.kind === "browser" && tab?.tabId);
    if (openMatch) return { id: openMatch.tabId, kind: "browser" };
  }
  return void 0;
}
function guestFor(page) {
  const { frame } = page;
  if (frame.agent) {
    return {
      key: page,
      live: () => frame.agentReady,
      loading: () => {
        const state = frame.getSnapshot();
        if (state?.navState) return !state.navState.domReady && Boolean(state.loading);
        return Boolean(state?.loading);
      },
      url: () => frame.getSnapshot().target?.url,
      authSignal: () => frame.getSnapshot()?.navState?.authSignal ?? null,
      evaluate: (input) => frame.agent("page", { input }),
      screenshot: (expected) => frame.agent("screenshot", { expected }),
      press: (keyCode, phase, expected) => frame.agent("key", { keyCode, phase, expected })
    };
  }
  const element = frame.element;
  if (!frame.ready || !element?.isConnected) return;
  return {
    key: element,
    live: () => frame.element === element && element.isConnected,
    loading: () => element.isLoading(),
    url: () => pageUrl(element),
    authSignal: () => null,
    evaluate: (input) => element.executeJavaScript(`(${pageOperation.toString()})(${JSON.stringify(input)})`, false),
    async screenshot() {
      const image = await element.capturePage();
      const prefix = "data:image/png;base64,", uri = image.toDataURL();
      return { data: uri.startsWith(prefix) ? uri.slice(prefix.length) : "", mimeType: "image/png" };
    },
    press: (keyCode, phase) => element.sendInputEvent({ type: phase, keyCode })
  };
}
function validateNavigateUrl(rawUrl, parseAddress) {
  const raw = typeof rawUrl === "string" && rawUrl.length <= 8192 && URL.canParse(rawUrl) ? new URL(rawUrl) : void 0;
  if (!raw || !["http:", "https:"].includes(raw.protocol) || raw.username || raw.password) {
    throw createCodedError("INVALID_URL", "INVALID_URL\uFF1A\u4FA7\u680F\u6D4F\u89C8\u5668\u4EC5\u652F\u6301\u4E0D\u542B\u8D26\u53F7\u5BC6\u7801\u7684 HTTP(S) \u7F51\u5740\u3002");
  }
  const origin = typeof globalThis.location?.origin === "string" ? globalThis.location.origin : void 0;
  const target = parseAddress ? parseAddress(raw.href, origin) : { ok: true, target: { kind: raw.protocol === "https:" ? "https" : "http", url: raw.href, title: raw.hostname } };
  if (!target?.ok) {
    throw createCodedError(
      "FORBIDDEN_ORIGIN",
      "FORBIDDEN_ORIGIN\uFF1A\u8BE5\u7F51\u5740\u65E0\u6CD5\u5728\u4FA7\u680F\u6D4F\u89C8\u5668\u4E2D\u8BBF\u95EE\uFF08\u4E0D\u652F\u6301\u8BBF\u95EE DSH \u81EA\u8EAB\u5730\u5740\u6216\u53D7\u9650\u534F\u8BAE\uFF09\u3002",
      { url: sanitizeUrl(raw.href) }
    );
  }
  return target.target ?? { kind: raw.protocol === "https:" ? "https" : "http", url: raw.href, title: raw.hostname };
}
async function runCommand(sidebar, pages, selection, command) {
  const { request, expiresAt } = command ?? {};
  const ctxState = { stage: request?.action ?? "browser", url: typeof request?.url === "string" ? request.url : "" };
  try {
    if (!request || !Number.isFinite(expiresAt) || expiresAt <= Date.now()) {
      const code = request?.action === "navigate" ? "NAV_TIMEOUT" : "OP_TIMEOUT";
      throw createCodedError(code, `${code}\uFF1A\u6D4F\u89C8\u5668\u8BF7\u6C42\u5DF2\u8FC7\u671F\uFF0C\u8BF7\u91CD\u8BD5\u3002`);
    }
    const stepTimeoutMs = computeStepTimeoutMs(expiresAt);
    const signal = AbortSignal.any([selection.signal, AbortSignal.timeout(stepTimeoutMs)]);
    let selected = activeTab(sidebar, selection.sessionId);
    let tabId = selected?.id;
    if (selection.tabId !== tabId) {
      selection.tabId = tabId;
      selection.snapshot = void 0;
    }
    const current = () => {
      signal.throwIfAborted();
      const active = activeTab(sidebar, selection.sessionId);
      if (tabId && active?.id !== tabId) {
        selection.snapshot = void 0;
        throw new Error("\u5F53\u524D\u9009\u4E2D\u7684\u4FA7\u680F\u6D4F\u89C8\u5668\u6807\u7B7E\u9875\u5DF2\u5207\u6362\uFF0C\u8BF7\u91CD\u65B0\u83B7\u53D6\u9875\u9762\u5FEB\u7167\u3002");
      }
      return active;
    };
    const boundPage = () => {
      const entry = pages.get(selection.sessionId)?.get(tabId);
      return entry?.host === selection.host ? entry.page : void 0;
    };
    if (request.action === "navigate") {
      const target = validateNavigateUrl(request.url, selection.parseAddress);
      ctxState.url = target.url;
      ensureExpanded(sidebar);
      const existing = findSessionBrowserTab(sidebar, pages, selection);
      if (!existing) {
        sidebar.openTab("browser", { params: { url: target.url } });
        tabId = void 0;
        const opened = await until(() => {
          const tab = current();
          return tab?.kind === "browser" ? tab : void 0;
        }, signal);
        selection.tabId = tabId = opened.id;
        ensureExpanded(sidebar);
      } else {
        if (selected?.id !== existing.id && typeof sidebar.focus === "function") {
          sidebar.focus(existing.id);
          await until(() => activeTab(sidebar, selection.sessionId)?.id === existing.id, signal);
        }
        selection.tabId = tabId = existing.id;
        ensureExpanded(sidebar);
        const page2 = await until(() => {
          current();
          return boundPage();
        }, signal);
        page2.frame.loadUrl(target);
      }
      selection.snapshot = void 0;
      return await until(() => {
        current();
        const page2 = boundPage();
        const state = page2?.frame.getSnapshot();
        if (state?.target?.url) ctxState.url = state.target.url;
        if (state?.navState?.authSignal) {
          const auth = state.navState.authSignal;
          throw createCodedError(auth.code, auth.message, { url: auth.url, loginHost: auth.loginHost });
        }
        if (state?.error) {
          const desc = String(state.error.description ?? "").trim();
          if (desc && (STRUCTURED_CODE_PREFIX_RE.test(desc) || /[\u4e00-\u9fff]/.test(desc))) {
            throw new Error(desc);
          }
          throw new Error(`\u4FA7\u680F\u6D4F\u89C8\u5668\u65E0\u6CD5\u52A0\u8F7D\u9875\u9762${desc ? `\uFF08${desc}\uFF09` : ""}\u3002`);
        }
        const live = Boolean(page2 && guestFor(page2)?.live());
        if (!live || state?.address !== "observed") return;
        if (state.navState) {
          if (state.navState.domReady && state.navState.settled) {
            return { url: state.target.url, title: state.target.title };
          }
          return;
        }
        if (!state.loading) return { url: state.target.url, title: state.target.title };
      }, signal);
    }
    if (!["snapshot", "click", "type", "press", "scroll", "screenshot"].includes(request.action)) {
      throw new Error("\u4E0D\u652F\u6301\u7684\u4FA7\u680F\u6D4F\u89C8\u5668\u64CD\u4F5C\u3002");
    }
    let autoRevealed = false;
    if (selected?.kind !== "browser") {
      const existing = findSessionBrowserTab(sidebar, pages, selection);
      if (!existing) {
        throw createCodedError("NO_TAB", "NO_TAB\uFF1A\u5F53\u524D\u4F1A\u8BDD\u5C1A\u672A\u6253\u5F00\u6D4F\u89C8\u5668\u9875\u9762\uFF0C\u8BF7\u5148\u8C03\u7528 navigate \u8BBF\u95EE\u76EE\u6807\u7F51\u5740\u3002");
      }
      ensureExpanded(sidebar);
      if (typeof sidebar.focus === "function") {
        sidebar.focus(existing.id);
        await until(() => activeTab(sidebar, selection.sessionId)?.id === existing.id, signal);
      }
      selected = activeTab(sidebar, selection.sessionId) ?? existing;
      tabId = existing.id;
      if (selection.tabId !== tabId) {
        selection.tabId = tabId;
        selection.snapshot = void 0;
      }
      autoRevealed = true;
    } else if (ensureExpanded(sidebar)) {
      autoRevealed = true;
    }
    signal.throwIfAborted();
    let page = boundPage();
    let guest = page && guestFor(page);
    if (!guest?.live()) {
      const waitBudget = Math.min(autoRevealed ? stepTimeoutMs : 1500, stepTimeoutMs);
      const liveSignal = AbortSignal.any([signal, AbortSignal.timeout(Math.max(1, waitBudget))]);
      try {
        await until(() => {
          current();
          page = boundPage();
          guest = page && guestFor(page);
          const auth = guest?.authSignal?.();
          if (auth) throw createCodedError(auth.code, auth.message, { url: auth.url, loginHost: auth.loginHost });
          return Boolean(guest?.live());
        }, liveSignal);
      } catch (waitError) {
        if (signal.aborted || STRUCTURED_CODES.has(waitError?.code)) throw waitError;
      }
    }
    const authSignal = guest?.authSignal?.();
    if (authSignal) {
      throw createCodedError(authSignal.code, authSignal.message, { url: authSignal.url, loginHost: authSignal.loginHost });
    }
    if (!guest?.live() || guest.loading()) {
      throw new Error("\u4FA7\u680F\u6D4F\u89C8\u5668\u9875\u9762\u4ECD\u5728\u52A0\u8F7D\u4E2D\uFF0C\u8BF7\u7A0D\u540E\u91CD\u8BD5\u3002");
    }
    const url = guest.url();
    if (!url) {
      throw createCodedError("NO_TAB", "NO_TAB\uFF1A\u5F53\u524D\u4F1A\u8BDD\u5C1A\u672A\u6253\u5F00\u6709\u6548\u7684 HTTP(S) \u9875\u9762\uFF0C\u8BF7\u5148\u8C03\u7528 navigate \u8BBF\u95EE\u76EE\u6807\u7F51\u5740\u3002");
    }
    ctxState.url = url;
    const assertPage = () => {
      current();
      if (typeof sidebar.isExpanded === "function" && !sidebar.isExpanded() || boundPage() !== page || !guest.live() || guest.url() !== url) {
        throw new Error("\u4FA7\u680F\u6D4F\u89C8\u5668\u9875\u9762\u5DF2\u53D1\u751F\u53D8\u5316\uFF0C\u8BF7\u91CD\u65B0\u83B7\u53D6\u5FEB\u7167\u6216\u91CD\u8BD5\u3002");
      }
    };
    if (command.browserUse === true && command.ephemeral === false && selection.host === "local" && page.frame.startAgentCdp) {
      const starting = Promise.resolve().then(() => page.frame.startAgentCdp(selection.sessionId));
      let descriptor;
      try {
        descriptor = await raceWithSignal(starting, signal);
      } catch {
        if (signal.aborted) {
          void starting.then((value) => value && page.frame.stopAgentCdp(selection.sessionId)).catch(() => {
          });
          signal.throwIfAborted();
        }
      }
      if (descriptor) {
        try {
          assertPage();
          if (descriptor.wsUrl && descriptor.targetId) {
            const endpoint2 = { wsUrl: descriptor.wsUrl, targetId: descriptor.targetId };
            const { handled } = await send(selection, "browser-use", { id: command.id, endpoint: endpoint2 }, signal);
            if (handled) return cliHandled;
          }
        } finally {
          await page.frame.stopAgentCdp(selection.sessionId).catch(() => {
          });
        }
        assertPage();
      }
    }
    if (request.action === "screenshot") {
      const { changed, data, mimeType } = await raceWithSignal(guest.screenshot({ url }), signal);
      assertPage();
      if (changed) throw new Error("\u4FA7\u680F\u6D4F\u89C8\u5668\u9875\u9762\u5DF2\u53D1\u751F\u53D8\u5316\uFF0C\u8BF7\u91CD\u65B0\u622A\u56FE\u3002");
      if (typeof data !== "string" || !data || data.length > captureLimit || mimeType !== "image/png") {
        throw new Error("\u4FA7\u680F\u6D4F\u89C8\u5668\u622A\u56FE\u4E3A\u7A7A\u6216\u8D85\u8FC7\u5927\u5C0F\u9650\u5236\u3002");
      }
      return { data, mimeType };
    }
    const snapshot = selection.snapshot;
    const reference = snapshot?.refs.get(request.ref);
    if (request.action === "click" && (!reference || snapshot.guest !== guest.key || snapshot.url !== url)) {
      throw new Error("\u8BF7\u5148\u91CD\u65B0\u83B7\u53D6\u4FA7\u680F\u6D4F\u89C8\u5668\u9875\u9762\u5FEB\u7167\u540E\u518D\u64CD\u4F5C\u8BE5\u63A7\u4EF6\u3002");
    }
    if (request.action === "type" && (typeof request.text !== "string" || !request.text || request.text.length > 16384)) {
      throw new Error("\u6D4F\u89C8\u5668\u8F93\u5165\u6587\u672C\u4E0D\u80FD\u4E3A\u7A7A\u4E14\u4E0D\u80FD\u8D85\u8FC7 16,384 \u4E2A\u5B57\u7B26\u3002");
    }
    if (request.action === "scroll" && !["up", "down"].includes(request.direction)) {
      throw new Error("\u4FA7\u680F\u6D4F\u89C8\u5668\u6EDA\u52A8\u65B9\u5411\u4EC5\u652F\u6301 up \u6216 down\u3002");
    }
    if (request.action === "press" && !Object.hasOwn(keyCodes, request.key)) {
      throw new Error("\u4FA7\u680F\u6D4F\u89C8\u5668\u4E0D\u652F\u6301\u8BE5\u6309\u952E\u3002");
    }
    const expected = reference ? { url, documentId: snapshot.documentId } : { url };
    const snapshotId = request.action === "snapshot" ? crypto.randomUUID() : void 0;
    const args = { action: request.action, expected, ref: reference, snapshotId, text: request.text, direction: request.direction };
    const result = await raceWithSignal(guest.evaluate(args), signal);
    if (request.action === "click") current();
    else assertPage();
    if (result?.changed) throw new Error("\u6D4F\u89C8\u5668\u63A7\u4EF6\u5DF2\u53D1\u751F\u53D8\u5316\uFF0C\u8BF7\u91CD\u65B0\u83B7\u53D6\u9875\u9762\u5FEB\u7167\u3002");
    if (result?.error) throw new Error(result.error);
    if (request.action === "snapshot") {
      if (result?.url !== url || !Number.isFinite(result.documentId) || !Array.isArray(result.elements)) {
        throw new Error("\u4FA7\u680F\u6D4F\u89C8\u5668\u9875\u9762\u5DF2\u53D1\u751F\u53D8\u5316\uFF0C\u8BF7\u91CD\u65B0\u83B7\u53D6\u5FEB\u7167\u3002");
      }
      const refs = /* @__PURE__ */ new Map();
      const elements = result.elements.map(({ identity, label, role }, index) => {
        const ref = crypto.randomUUID();
        refs.set(ref, { index, identity, snapshotId });
        return { ref, label, role };
      });
      selection.snapshot = { refs, documentId: result.documentId, url, guest: guest.key };
      return { url, title: result.title, text: result.text, elements };
    }
    if (request.action === "press") {
      const keyCode = keyCodes[request.key];
      const pressed = await raceWithSignal(guest.press(keyCode, "keyDown", expected), signal);
      if (pressed?.changed) throw new Error("\u4FA7\u680F\u6D4F\u89C8\u5668\u9875\u9762\u5DF2\u53D1\u751F\u53D8\u5316\uFF0C\u8BF7\u91CD\u8BD5\u3002");
      if (guest.live()) await raceWithSignal(guest.press(keyCode, "keyUp", expected), signal);
    }
    return { ok: true };
  } catch (error) {
    throw wrapBrowserError(error, ctxState);
  }
}
async function runBackgroundCommand(worker, command) {
  const { request, expiresAt } = command ?? {};
  const ctxState = { stage: request?.action ?? "browser", url: typeof request?.url === "string" ? request.url : "" };
  try {
    const native = globalThis.kodeDesktop?.browser;
    if (typeof native?.request !== "function") {
      throw createCodedError("NO_HOST_BROWSER", "NO_HOST_BROWSER\uFF1A\u5F53\u524D\u73AF\u5883\u672A\u8FDE\u63A5\u5230\u684C\u9762\u5BBF\u4E3B\u6D4F\u89C8\u5668\u3002");
    }
    if (!request || !Number.isFinite(expiresAt) || expiresAt <= Date.now()) {
      const code = request?.action === "navigate" ? "NAV_TIMEOUT" : "OP_TIMEOUT";
      throw createCodedError(code, `${code}\uFF1A\u540E\u53F0\u6D4F\u89C8\u5668\u8BF7\u6C42\u5DF2\u8FC7\u671F\uFF0C\u8BF7\u91CD\u8BD5\u3002`);
    }
    const targetSessionId = command.sessionId ?? request.sessionId;
    if (typeof targetSessionId !== "string" || !SESSION_ID_RE.test(targetSessionId)) {
      throw new Error("\u540E\u53F0\u6D4F\u89C8\u5668\u76EE\u6807\u4F1A\u8BDD\u6807\u8BC6\u65E0\u6548\u3002");
    }
    const ephemeral = Boolean(command.ephemeral ?? request.ephemeral);
    if (!["navigate", "snapshot", "click", "type", "press", "scroll", "screenshot"].includes(request.action)) {
      throw new Error("\u4E0D\u652F\u6301\u7684\u540E\u53F0\u6D4F\u89C8\u5668\u64CD\u4F5C\u3002");
    }
    const stepTimeoutMs = computeStepTimeoutMs(expiresAt);
    const signal = AbortSignal.any([worker.signal, AbortSignal.timeout(stepTimeoutMs)]);
    const payload = {
      sessionId: targetSessionId,
      ephemeral,
      op: request.action,
      timeoutMs: stepTimeoutMs
    };
    if (request.action === "navigate") {
      const target = validateNavigateUrl(request.url, worker.parseAddress);
      ctxState.url = target.url;
      payload.url = target.url;
    } else if (request.action === "click") {
      if (typeof request.ref !== "string" || !request.ref) throw new Error("\u8BF7\u5148\u91CD\u65B0\u83B7\u53D6\u6D4F\u89C8\u5668\u9875\u9762\u5FEB\u7167\u540E\u518D\u64CD\u4F5C\u8BE5\u63A7\u4EF6\u3002");
      payload.ref = request.ref;
    } else if (request.action === "type") {
      if (typeof request.text !== "string" || !request.text || request.text.length > 16384) {
        throw new Error("\u6D4F\u89C8\u5668\u8F93\u5165\u6587\u672C\u4E0D\u80FD\u4E3A\u7A7A\u4E14\u4E0D\u80FD\u8D85\u8FC7 16,384 \u4E2A\u5B57\u7B26\u3002");
      }
      payload.text = request.text;
    } else if (request.action === "press") {
      if (!Object.hasOwn(keyCodes, request.key)) throw new Error("\u4FA7\u680F\u6D4F\u89C8\u5668\u4E0D\u652F\u6301\u8BE5\u6309\u952E\u3002");
      payload.key = request.key;
    } else if (request.action === "scroll") {
      if (!["up", "down"].includes(request.direction)) throw new Error("\u4FA7\u680F\u6D4F\u89C8\u5668\u6EDA\u52A8\u65B9\u5411\u4EC5\u652F\u6301 up \u6216 down\u3002");
      payload.direction = request.direction;
    }
    const result = await raceWithSignal(native.request("background", payload), signal);
    if (request.action === "navigate") {
      return { url: result.url, title: result.title };
    }
    if (request.action === "screenshot") {
      if (typeof result?.data !== "string" || !result.data || result.data.length > captureLimit || result.mimeType !== "image/png") {
        throw new Error("\u540E\u53F0\u6D4F\u89C8\u5668\u622A\u56FE\u4E3A\u7A7A\u6216\u8D85\u8FC7\u5927\u5C0F\u9650\u5236\u3002");
      }
      return { data: result.data, mimeType: result.mimeType };
    }
    return result ?? { ok: true };
  } catch (error) {
    throw wrapBrowserError(error, ctxState);
  }
}
async function send(selection, action, data, signal) {
  const fetchPage = selection.transport ? (url, init) => selection.transport.fetch(url, init, selection.host) : fetch;
  const payload = {
    action,
    sessionId: selection.sessionId,
    clientId: selection.clientId,
    ...selection.scope ? { scope: selection.scope } : {},
    ...data
  };
  const response = await fetchPage(endpoint, {
    method: "POST",
    credentials: "same-origin",
    cache: "no-store",
    headers: { "content-type": "application/json", "x-kode-browser-agent": "1" },
    body: JSON.stringify(payload),
    signal,
    keepalive: action === "release"
  });
  if (!response.ok) throw Object.assign(new Error("\u4FA7\u680F\u6D4F\u89C8\u5668\u8FDE\u63A5\u5F53\u524D\u4E0D\u53EF\u7528\u3002"), { status: response.status });
  return action === "poll" || action === "browser-use" ? response.json() : void 0;
}
async function execute(sidebar, pages, selection, command) {
  let completed;
  try {
    const result = await runCommand(sidebar, pages, selection, command);
    if (result === cliHandled) return;
    completed = { result };
  } catch (error) {
    completed = { error: formatBrowserErrorPayload(error, { stage: command?.request?.action, url: command?.request?.url }) };
  }
  if (!selection.signal.aborted) {
    await send(selection, "result", { id: command.id, ...completed }, AbortSignal.any([selection.signal, AbortSignal.timeout(12e3)]));
  }
}
async function executeBackground(worker, command) {
  let completed;
  try {
    completed = { result: await runBackgroundCommand(worker, command) };
  } catch (error) {
    completed = { error: formatBrowserErrorPayload(error, { stage: command?.request?.action, url: command?.request?.url }) };
  }
  if (!worker.signal.aborted) {
    const targetSessionId = command?.sessionId ?? command?.request?.sessionId;
    await send(
      worker,
      "result",
      { id: command.id, ...targetSessionId ? { targetSessionId } : {}, ...completed },
      AbortSignal.any([worker.signal, AbortSignal.timeout(12e3)])
    );
  }
}
var heartbeatMs = 2e4;
var streamGraceMs = 4e3;
function alarm(signal) {
  let ring, rung = false;
  return {
    wake() {
      rung = true;
      ring?.();
    },
    sleep: (ms) => new Promise((resolve) => {
      if (signal.aborted || rung) {
        rung = false;
        resolve();
        return;
      }
      const done = () => {
        clearTimeout(timer);
        signal.removeEventListener("abort", done);
        ring = void 0;
        rung = false;
        resolve();
      };
      const timer = setTimeout(done, ms);
      ring = done;
      signal.addEventListener("abort", done, { once: true });
    })
  };
}
function wakeChannel(selection) {
  const service = selection.notifications?.();
  return typeof service?.onBrowserAgentCommand === "function" && typeof service.onStreamState === "function" && typeof service.supports === "function" ? service : void 0;
}
async function listenLoop(selection, onCommand) {
  const { signal } = selection;
  const service = wakeChannel(selection), bell = alarm(signal);
  const ready = () => Boolean(service?.supports(selection.host, "browser_agent_command"));
  const isBackground = selection.scope === "background";
  let legacy = false, blocking, switching = false;
  const offCommand = service?.onBrowserAgentCommand((host, event) => {
    if (host !== selection.host) return;
    if (isBackground) {
      const matchesClient = event?.clientId != null && event.clientId === selection.clientId;
      const matchesScope = event?.scope === "background" || event?.sessionId === selection.sessionId;
      if (!matchesClient && !matchesScope) return;
      if (event?.clientId != null && !matchesClient) return;
    } else {
      if (event?.sessionId !== selection.sessionId) return;
      if (event.clientId != null && event.clientId !== selection.clientId) return;
    }
    bell.wake();
  });
  const offState = service?.onStreamState((host) => {
    if (host !== selection.host) return;
    if (!legacy && blocking && ready()) {
      switching = true;
      blocking.abort();
    }
    bell.wake();
  });
  try {
    if (service && !ready()) await bell.sleep(streamGraceMs);
    let due = true;
    while (!signal.aborted) {
      try {
        if (!legacy && ready()) {
          if (!due) {
            await bell.sleep(heartbeatMs);
            due = true;
            continue;
          }
          due = false;
          while (!signal.aborted) {
            const reply = await send(selection, "poll", { nonBlocking: true, waitMs: 0 }, AbortSignal.any([signal, AbortSignal.timeout(3e4)]));
            if (signal.aborted) return;
            if (reply?.nonBlocking !== true) legacy = true;
            const command2 = reply?.command;
            if (!command2 || typeof command2.id !== "string") break;
            await onCommand(command2);
            if (legacy) break;
          }
          continue;
        }
        due = true;
        blocking = new AbortController();
        const { command } = await send(selection, "poll", {}, AbortSignal.any([signal, blocking.signal, AbortSignal.timeout(3e4)]));
        blocking = void 0;
        if (signal.aborted) return;
        if (!command || typeof command.id !== "string") continue;
        await onCommand(command);
      } catch (error) {
        blocking = void 0;
        due = true;
        if (signal.aborted) return;
        if (switching) {
          switching = false;
          continue;
        }
        if (error?.status === 409 && !isBackground) {
          selection.onConflict?.();
          return;
        }
        const delayMs = [403, 404].includes(error?.status) ? 3e4 : error?.status === 409 && isBackground ? 5e3 : 1800;
        await wait(delayMs, signal);
      }
    }
  } finally {
    offCommand?.();
    offState?.();
  }
}
function listen(sidebar, pages, selection) {
  return listenLoop(selection, (command) => execute(sidebar, pages, selection, command));
}
function listenBackground(worker) {
  return listenLoop(worker, (command) => executeBackground(worker, command));
}
function installSidebarBrowserAgent(ctx, parseAddress, { authQueueTtlMs = AUTH_QUEUE_TTL_MS } = {}) {
  const queueTtlMs = Number.isFinite(authQueueTtlMs) && authQueueTtlMs > 0 ? authQueueTtlMs : AUTH_QUEUE_TTL_MS;
  const pages = /* @__PURE__ */ new Map();
  const localeBinding = bindKodeLocale(ctx);
  const partnerQueueMap = /* @__PURE__ */ new Map();
  const partnerQueueListeners = /* @__PURE__ */ new Set();
  const partnerQueueItemsCache = /* @__PURE__ */ new Map();
  const EMPTY_QUEUE_ITEMS = Object.freeze([]);
  let partnerQueueRevision = 0;
  let partnerQueueSnapshot = Object.freeze({ revision: 0, host: "local" });
  let partnerQueueEarliestExpiry = Infinity;
  let partnerQueueExpiryTimer = null;
  let partnerQueueNotifyScheduled = false;
  let activeTransport, resync, clearConflict;
  let partnerActions = null;
  const clearPartnerQueueExpiryTimer = () => {
    if (partnerQueueExpiryTimer !== null) {
      clearTimeout(partnerQueueExpiryTimer);
      partnerQueueExpiryTimer = null;
    }
  };
  const recomputePartnerQueueExpiry = () => {
    let earliest = Infinity;
    for (const entry of partnerQueueMap.values()) {
      const expiresAt = entry.updatedAt + queueTtlMs;
      if (expiresAt < earliest) earliest = expiresAt;
    }
    partnerQueueEarliestExpiry = earliest;
    return earliest;
  };
  const schedulePartnerQueueExpiry = () => {
    clearPartnerQueueExpiryTimer();
    const earliest = recomputePartnerQueueExpiry();
    if (!Number.isFinite(earliest) || !partnerQueueMap.size) return;
    const delayMs = Math.max(0, earliest - Date.now());
    partnerQueueExpiryTimer = setTimeout(() => {
      partnerQueueExpiryTimer = null;
      if (prunePartnerQueue(Date.now())) publishPartnerQueue();
      else schedulePartnerQueueExpiry();
    }, delayMs);
    partnerQueueExpiryTimer.unref?.();
  };
  const notifyPartnerQueueListeners = () => {
    for (const listener of partnerQueueListeners) {
      try {
        listener();
      } catch {
      }
    }
  };
  const publishPartnerQueue = () => {
    partnerQueueRevision += 1;
    partnerQueueItemsCache.clear();
    partnerQueueSnapshot = Object.freeze({
      revision: partnerQueueRevision,
      host: activeTransport?.current ?? "local"
    });
    schedulePartnerQueueExpiry();
    notifyPartnerQueueListeners();
  };
  const prunePartnerQueue = (now = Date.now()) => {
    let removed = false;
    for (const [key, entry] of partnerQueueMap) {
      if (now - entry.updatedAt >= queueTtlMs) {
        partnerQueueMap.delete(key);
        removed = true;
      }
    }
    if (removed) recomputePartnerQueueExpiry();
    return removed;
  };
  const partnerAuthQueue = {
    locale: localeBinding,
    subscribe(listener) {
      partnerQueueListeners.add(listener);
      return () => partnerQueueListeners.delete(listener);
    },
    getSnapshot() {
      return partnerQueueSnapshot;
    },
    getItems(sessionId) {
      if (typeof sessionId !== "string" || !sessionId) return EMPTY_QUEUE_ITEMS;
      const now = Date.now();
      if (partnerQueueMap.size > 0 && now >= partnerQueueEarliestExpiry && prunePartnerQueue(now)) {
        partnerQueueRevision += 1;
        partnerQueueItemsCache.clear();
        partnerQueueSnapshot = Object.freeze({
          revision: partnerQueueRevision,
          host: activeTransport?.current ?? "local"
        });
        schedulePartnerQueueExpiry();
        if (!partnerQueueNotifyScheduled) {
          partnerQueueNotifyScheduled = true;
          queueMicrotask(() => {
            partnerQueueNotifyScheduled = false;
            notifyPartnerQueueListeners();
          });
        }
      }
      const host = activeTransport?.current ?? "local";
      const cacheKey = `${host}:${sessionId}`;
      if (partnerQueueItemsCache.has(cacheKey)) return partnerQueueItemsCache.get(cacheKey);
      const list = [];
      for (const entry of partnerQueueMap.values()) {
        if (now - entry.updatedAt >= queueTtlMs) continue;
        if (entry.host === host && entry.targetSessionId === sessionId) {
          list.push(Object.freeze({ ...entry }));
        }
      }
      const frozen = list.length ? Object.freeze(list) : EMPTY_QUEUE_ITEMS;
      partnerQueueItemsCache.set(cacheKey, frozen);
      return frozen;
    },
    openLogin(queueKey) {
      return partnerActions ? partnerActions.openLogin(queueKey) : Promise.resolve({ ok: false });
    },
    resumeSession(queueKey) {
      return partnerActions ? partnerActions.resumeSession(queueKey) : Promise.resolve({ ok: false });
    },
    openSourceSession(queueKey) {
      return partnerActions ? partnerActions.openSourceSession(queueKey) : Promise.resolve({ ok: false });
    },
    dismiss(queueKey) {
      partnerActions?.dismiss(queueKey);
    }
  };
  ctx.inject(["uiSession", "uiSession.sessionStatus", "kodeTransport"], (scope) => scope.effect(() => {
    const { kodeTransport: transport } = scope;
    const current = scope.uiSession?.adapter?.current;
    if (!current || !transport) return;
    const statusStore = scope.uiSession?.sessionStatus;
    const notifications = () => scope.get?.("kodeNotifications") ?? scope.kodeNotifications ?? ctx.get?.("kodeNotifications") ?? ctx.kodeNotifications;
    activeTransport = transport;
    const effectController = new AbortController();
    let disposed = false;
    let selection;
    let backgroundWorker;
    let boundNotifications;
    let offStreamState;
    let offAuthRequired;
    let lastObservedHost = transport.current ?? "local";
    const pendingAuthReveals = /* @__PURE__ */ new Map();
    const recentAuthReveals = /* @__PURE__ */ new Map();
    const revealingAuth = /* @__PURE__ */ new Set();
    const pruneAuthMaps = (now) => {
      for (const [key, at] of recentAuthReveals) {
        if (now - at >= AUTH_REVEAL_COOLDOWN_MS) recentAuthReveals.delete(key);
      }
      for (const [key, entry] of pendingAuthReveals) {
        if (now - entry.receivedAt >= AUTH_PENDING_TTL_MS) pendingAuthReveals.delete(key);
      }
      if (prunePartnerQueue(now)) publishPartnerQueue();
    };
    const recordRecentAuthReveal = (dedupeKey, now) => {
      recentAuthReveals.delete(dedupeKey);
      recentAuthReveals.set(dedupeKey, now);
      while (recentAuthReveals.size > 64) {
        recentAuthReveals.delete(recentAuthReveals.keys().next().value);
      }
    };
    const revealPartnerQueuePane = async (host, sessionId) => {
      const sidebar = ctx.sidebarRight;
      if (!sidebar || disposed) return;
      const revealSignal = AbortSignal.any([effectController.signal, AbortSignal.timeout(AUTH_REVEAL_TIMEOUT_MS)]);
      const matchesSession = () => !disposed && !revealSignal.aborted && document.visibilityState === "visible" && isWindowFocused() && !transport.getSnapshot().switching && transport.current === host && current.getSnapshot().key === sessionId && !(conflictedLease && conflictedLease.host === host && conflictedLease.sessionId === sessionId);
      try {
        await until(() => {
          if (!matchesSession()) return true;
          return typeof sidebar.commandTarget !== "function" || sidebar.commandTarget(null)?.sessionId === sessionId;
        }, revealSignal);
        if (!matchesSession()) return;
        ensureExpanded(sidebar);
        const existing = findAuthRevealTab(sidebar, pages, sessionId, host);
        if (!existing) {
          if (typeof sidebar.openTab !== "function") return;
          sidebar.openTab("browser", { params: {} });
          ensureExpanded(sidebar);
          return;
        }
        if (sidebar.active?.()?.id !== existing.id && typeof sidebar.focus === "function") {
          sidebar.focus(existing.id);
        }
        ensureExpanded(sidebar);
      } catch {
      }
    };
    const revealAuthInSidebar = async ({ sessionId, host, target, loginHost }) => {
      const sidebar = ctx.sidebarRight;
      if (!sidebar || disposed || revealingAuth.has(sessionId)) return false;
      revealingAuth.add(sessionId);
      const revealSignal = AbortSignal.any([effectController.signal, AbortSignal.timeout(AUTH_REVEAL_TIMEOUT_MS)]);
      const matchesSession = () => !disposed && !revealSignal.aborted && document.visibilityState === "visible" && !transport.getSnapshot().switching && transport.current === host && current.getSnapshot().key === sessionId;
      try {
        await until(() => {
          if (!matchesSession()) return true;
          return typeof sidebar.commandTarget !== "function" || sidebar.commandTarget(null)?.sessionId === sessionId;
        }, revealSignal);
        if (!matchesSession()) return false;
        ensureExpanded(sidebar);
        const existing = findAuthRevealTab(sidebar, pages, sessionId, host);
        if (!existing) {
          if (typeof sidebar.openTab !== "function") return false;
          sidebar.openTab("browser", { params: { url: target.url } });
          ensureExpanded(sidebar);
          return true;
        }
        if (sidebar.active?.()?.id !== existing.id && typeof sidebar.focus === "function") {
          sidebar.focus(existing.id);
          await until(() => !matchesSession() || sidebar.active?.()?.id === existing.id, revealSignal);
          if (!matchesSession()) return false;
        }
        ensureExpanded(sidebar);
        const page = await until(() => {
          if (!matchesSession()) return null;
          const entry = pages.get(sessionId)?.get(existing.id);
          return entry?.host === host ? entry.page : void 0;
        }, revealSignal);
        if (!page || !matchesSession()) return false;
        const currentUrl = page.frame?.getSnapshot?.()?.target?.url;
        const alreadyOnTarget = Boolean(
          currentUrl && (sanitizeUrl(currentUrl) === sanitizeUrl(target.url) || loginHost && hostOf(currentUrl) === loginHost)
        );
        if (!alreadyOnTarget) {
          page.frame.loadUrl(target);
        }
        return true;
      } catch {
        return false;
      } finally {
        revealingAuth.delete(sessionId);
      }
    };
    const flushPendingAuthReveal = () => {
      if (disposed || document.visibilityState !== "visible" || transport.getSnapshot().switching) return;
      const host = transport.current;
      const sessionId = current.getSnapshot().key;
      if (!host || !sessionId) return;
      const key = `${host}:${sessionId}`;
      const now = Date.now();
      pruneAuthMaps(now);
      const queuedForSource = partnerQueueMap.get(key);
      if (queuedForSource) {
        partnerQueueMap.delete(key);
        publishPartnerQueue();
        if (!pendingAuthReveals.has(key)) {
          pendingAuthReveals.set(key, {
            host,
            sessionId,
            target: queuedForSource.target,
            loginHost: queuedForSource.loginHost || void 0,
            dedupeKey: `${host}:${sessionId}:${queuedForSource.displayUrl}`,
            receivedAt: queuedForSource.updatedAt
          });
        }
      }
      const entry = pendingAuthReveals.get(key);
      if (entry) {
        pendingAuthReveals.delete(key);
        if (now - entry.receivedAt < AUTH_PENDING_TTL_MS && !recentAuthReveals.has(entry.dedupeKey)) {
          recordRecentAuthReveal(entry.dedupeKey, now);
          void revealAuthInSidebar(entry);
        }
      }
      const canAutoRevealPane = isWindowFocused() && !(conflictedLease && conflictedLease.host === host && conflictedLease.sessionId === sessionId);
      if (canAutoRevealPane) {
        let needsReveal = false;
        for (const item of partnerQueueMap.values()) {
          if (item.host === host && item.targetSessionId === sessionId && !item.autoRevealed) {
            item.autoRevealed = true;
            needsReveal = true;
          }
        }
        if (needsReveal) void revealPartnerQueuePane(host, sessionId);
      }
    };
    const handleAuthRequired = (host, event) => {
      if (disposed || !event || typeof event !== "object") return;
      if (event.ephemeral !== false) return;
      if (!AUTH_CHALLENGE_CODES.has(event.code)) return;
      const sourceSessionId = typeof event.sourceSessionId === "string" && SESSION_ID_RE.test(event.sourceSessionId) ? event.sourceSessionId : typeof event.sessionId === "string" && SESSION_ID_RE.test(event.sessionId) ? event.sessionId : "";
      if (!sourceSessionId) return;
      const target = resolveAuthRevealTarget(event, parseAddress);
      if (!target) return;
      const now = Date.now();
      pruneAuthMaps(now);
      const loginHost = sanitizeLoginHost(event.loginHost, target.url) || void 0;
      const displayUrl = sanitizeUrl(target.url) ?? target.url;
      const targetSessionId = event.partnerRoute === true && typeof event.targetSessionId === "string" && SESSION_ID_RE.test(event.targetSessionId) && event.targetSessionId !== sourceSessionId ? event.targetSessionId : void 0;
      const isSourceVisible = host === transport.current && document.visibilityState === "visible" && !transport.getSnapshot().switching && current.getSnapshot().key === sourceSessionId;
      if (targetSessionId && !isSourceVisible) {
        const queueKey = `${host}:${sourceSessionId}`;
        const existing = partnerQueueMap.get(queueKey);
        const sameChallenge = Boolean(
          existing && existing.targetSessionId === targetSessionId && existing.code === event.code && existing.displayUrl === displayUrl && existing.loginHost === (loginHost ?? "")
        );
        const nextEntry = {
          key: queueKey,
          host,
          targetSessionId,
          sourceSessionId,
          sourceTitle: sanitizeSourceTitle(event.sourceTitle) || existing?.sourceTitle || "",
          botId: typeof event.botId === "string" && event.botId ? event.botId : existing?.botId,
          botName: typeof event.botName === "string" && event.botName ? sanitizeSourceTitle(event.botName) : existing?.botName,
          code: event.code,
          target,
          displayUrl,
          loginHost: loginHost ?? "",
          idempotencyKey: sameChallenge && existing?.idempotencyKey ? existing.idempotencyKey : `partner-auth:${sourceSessionId}:${crypto.randomUUID()}`,
          opened: sameChallenge ? Boolean(existing?.opened) : false,
          resuming: Boolean(existing?.resuming),
          openingSession: Boolean(existing?.openingSession),
          error: sameChallenge ? existing?.error ?? "" : "",
          autoRevealed: sameChallenge ? Boolean(existing?.autoRevealed) : false,
          receivedAt: existing?.receivedAt ?? now,
          updatedAt: now
        };
        partnerQueueMap.set(queueKey, nextEntry);
        while (partnerQueueMap.size > AUTH_QUEUE_MAX_ITEMS) {
          partnerQueueMap.delete(partnerQueueMap.keys().next().value);
        }
        const isTargetVisible = host === transport.current && document.visibilityState === "visible" && !transport.getSnapshot().switching && current.getSnapshot().key === targetSessionId && isWindowFocused() && !(conflictedLease && conflictedLease.host === host && conflictedLease.sessionId === targetSessionId);
        if (isTargetVisible && !nextEntry.autoRevealed) {
          nextEntry.autoRevealed = true;
          publishPartnerQueue();
          void revealPartnerQueuePane(host, targetSessionId);
        } else {
          publishPartnerQueue();
        }
        return;
      }
      const dedupeKey = `${host}:${sourceSessionId}:${displayUrl}`;
      if (recentAuthReveals.has(dedupeKey)) return;
      const entry = { host, sessionId: sourceSessionId, target, loginHost, dedupeKey, receivedAt: now };
      const pendingKey = `${host}:${sourceSessionId}`;
      if (partnerQueueMap.delete(pendingKey)) publishPartnerQueue();
      if (!isSourceVisible) {
        pendingAuthReveals.delete(pendingKey);
        pendingAuthReveals.set(pendingKey, entry);
        while (pendingAuthReveals.size > 32) {
          pendingAuthReveals.delete(pendingAuthReveals.keys().next().value);
        }
        return;
      }
      pendingAuthReveals.delete(pendingKey);
      recordRecentAuthReveal(dedupeKey, now);
      void revealAuthInSidebar(entry);
    };
    partnerActions = {
      async openLogin(queueKey) {
        if (prunePartnerQueue(Date.now())) publishPartnerQueue();
        const item = partnerQueueMap.get(queueKey);
        if (!item || disposed) return { ok: false };
        let validated;
        try {
          validated = validateNavigateUrl(item.target?.url, parseAddress);
        } catch {
          const message = translateAuthCopy(localeBinding, "\u767B\u5F55\u5730\u5740\u4E0D\u5B89\u5168\u6216\u4E0D\u652F\u6301\u5728\u4FA7\u680F\u6D4F\u89C8\u5668\u4E2D\u6253\u5F00\u3002");
          item.error = message;
          publishPartnerQueue();
          return { ok: false, error: message };
        }
        if (item.error) {
          item.error = "";
          publishPartnerQueue();
        }
        const revealed = await revealAuthInSidebar({
          sessionId: item.targetSessionId,
          host: item.host,
          target: validated,
          loginHost: item.loginHost || void 0
        });
        if (!revealed) {
          return { ok: false };
        }
        if (partnerQueueMap.get(queueKey) === item && !disposed) {
          item.opened = true;
          item.target = validated;
          item.displayUrl = sanitizeUrl(validated.url) ?? validated.url;
          item.error = "";
          publishPartnerQueue();
        }
        return { ok: true };
      },
      async resumeSession(queueKey) {
        if (prunePartnerQueue(Date.now())) publishPartnerQueue();
        const item = partnerQueueMap.get(queueKey);
        if (!item || disposed) return { ok: false };
        if (item.resuming) return { ok: true, deduplicated: true };
        item.resuming = true;
        item.error = "";
        publishPartnerQueue();
        try {
          const signal = AbortSignal.any([effectController.signal, AbortSignal.timeout(AUTH_RESUME_TIMEOUT_MS)]);
          const response = await transport.fetch(endpoint, {
            method: "POST",
            credentials: "same-origin",
            cache: "no-store",
            headers: { "content-type": "application/json", "x-kode-browser-agent": "1" },
            body: JSON.stringify({
              action: "auth-resume",
              sessionId: item.targetSessionId,
              targetSessionId: item.sourceSessionId,
              idempotencyKey: item.idempotencyKey,
              code: item.code,
              ...item.loginHost ? { loginHost: item.loginHost } : {}
            }),
            signal
          }, item.host);
          const payload = await response.json().catch(() => ({}));
          if (!response.ok) {
            throw new Error(
              typeof payload?.error === "string" && payload.error.trim() || translateAuthCopy(localeBinding, "\u65E0\u6CD5\u901A\u77E5\u539F\u4EFB\u52A1\u4F1A\u8BDD\u7EE7\u7EED\uFF0C\u8BF7\u91CD\u8BD5\u6216\u6253\u5F00\u539F\u4EFB\u52A1\u4F1A\u8BDD\u3002")
            );
          }
          if (partnerQueueMap.get(queueKey) === item) partnerQueueMap.delete(queueKey);
          pendingAuthReveals.delete(queueKey);
          publishPartnerQueue();
          return { ok: true, deduplicated: Boolean(payload?.deduplicated) };
        } catch (error) {
          if (partnerQueueMap.get(queueKey) === item) {
            item.resuming = false;
            item.error = typeof error?.message === "string" && error.message.trim() || translateAuthCopy(localeBinding, "\u65E0\u6CD5\u901A\u77E5\u539F\u4EFB\u52A1\u4F1A\u8BDD\u7EE7\u7EED\uFF0C\u8BF7\u91CD\u8BD5\u6216\u6253\u5F00\u539F\u4EFB\u52A1\u4F1A\u8BDD\u3002");
            publishPartnerQueue();
          }
          return { ok: false, error: item.error };
        }
      },
      async openSourceSession(queueKey) {
        if (prunePartnerQueue(Date.now())) publishPartnerQueue();
        const item = partnerQueueMap.get(queueKey);
        if (!item || disposed) return { ok: false };
        if (item.openingSession) return { ok: true };
        if (typeof transport.select !== "function") {
          const message = translateAuthCopy(localeBinding, "\u65E0\u6CD5\u6253\u5F00\u539F\u4EFB\u52A1\u4F1A\u8BDD\uFF0C\u8BF7\u91CD\u8BD5\u3002");
          item.error = message;
          publishPartnerQueue();
          return { ok: false, error: message };
        }
        item.openingSession = true;
        item.error = "";
        publishPartnerQueue();
        const seededReveal = {
          host: item.host,
          sessionId: item.sourceSessionId,
          target: item.target,
          loginHost: item.loginHost || void 0,
          dedupeKey: `${item.host}:${item.sourceSessionId}:${item.displayUrl}`,
          receivedAt: Date.now()
        };
        const hadPending = pendingAuthReveals.has(queueKey);
        if (!hadPending) pendingAuthReveals.set(queueKey, seededReveal);
        try {
          await transport.select(item.host, { sessionId: item.sourceSessionId, resume: true });
          if (partnerQueueMap.get(queueKey) === item) {
            partnerQueueMap.delete(queueKey);
            publishPartnerQueue();
          }
          return { ok: true };
        } catch (error) {
          if (pendingAuthReveals.get(queueKey) === seededReveal) pendingAuthReveals.delete(queueKey);
          if (partnerQueueMap.get(queueKey) === item) {
            item.openingSession = false;
            item.error = typeof error?.message === "string" && error.message.trim() || translateAuthCopy(localeBinding, "\u65E0\u6CD5\u6253\u5F00\u539F\u4EFB\u52A1\u4F1A\u8BDD\uFF0C\u8BF7\u91CD\u8BD5\u3002");
            publishPartnerQueue();
          }
          return { ok: false, error: item.error };
        }
      },
      dismiss(queueKey) {
        const removed = partnerQueueMap.delete(queueKey);
        pendingAuthReveals.delete(queueKey);
        if (removed) publishPartnerQueue();
      }
    };
    const unbindNotifications = () => {
      offStreamState?.();
      offStreamState = void 0;
      offAuthRequired?.();
      offAuthRequired = void 0;
      boundNotifications = void 0;
    };
    const bindNotifications = (candidate = notifications()) => {
      if (disposed || candidate === boundNotifications) return;
      unbindNotifications();
      if (!candidate) return;
      boundNotifications = candidate;
      offStreamState = candidate.onStreamState?.((host) => {
        if (host === transport.current) syncForeground();
      });
      offAuthRequired = candidate.onBrowserAuthRequired?.((host, event) => {
        handleAuthRequired(host, event);
      });
    };
    let conflictedLease;
    const clearConflictFor = (sessionId) => {
      if (!conflictedLease) return;
      if (sessionId === void 0 || conflictedLease.sessionId === sessionId) {
        conflictedLease = void 0;
      }
    };
    const clear = () => {
      const active = selection;
      selection = void 0;
      if (!active) return;
      active.controller.abort();
      void send(active, "release", {}, AbortSignal.timeout(5e3)).catch(() => {
      });
    };
    const clearBackground = () => {
      const active = backgroundWorker;
      backgroundWorker = void 0;
      if (!active) return;
      active.controller.abort();
      void send(active, "release", {}, AbortSignal.timeout(5e3)).catch(() => {
      });
    };
    const needsPoll = (sessionId, host) => {
      if (hasMountedBrowserTab(pages, sessionId)) return true;
      if (!statusStore?.getSnapshot) return true;
      const state = statusStore.getSnapshot()?.get?.(sessionId);
      if (state?.running) return true;
      const wakeable = Boolean(wakeChannel({ notifications })?.supports(host, "browser_agent_command"));
      const hasNative = typeof globalThis.kodeDesktop?.browser?.request === "function";
      if (!wakeable && !hasNative) return false;
      if (selection?.sessionId === sessionId && selection.host === host) return true;
      if (!isWindowFocused()) return false;
      return hasUnmountedSidebarBrowserTab(ctx.sidebarRight, sessionId) || wakeable || hasNative;
    };
    const syncForeground = () => {
      bindNotifications();
      const host = transport.current;
      if ((host ?? "local") !== lastObservedHost) {
        lastObservedHost = host ?? "local";
        publishPartnerQueue();
      }
      const browserVisible = document.visibilityState === "visible" && !transport.getSnapshot().switching;
      const candidate = browserVisible ? current.getSnapshot().key : void 0;
      if (conflictedLease && (conflictedLease.sessionId !== candidate || conflictedLease.host !== host)) {
        conflictedLease = void 0;
      }
      const blockedByConflict = Boolean(candidate && conflictedLease?.sessionId === candidate && conflictedLease.host === host);
      const sessionId = candidate && !blockedByConflict && needsPoll(candidate, host) ? candidate : void 0;
      if (!sessionId || selection?.sessionId !== sessionId || selection.host !== host) {
        clear();
        if (sessionId) {
          const controller = new AbortController();
          const nextSelection = {
            controller,
            signal: controller.signal,
            clientId: crypto.randomUUID(),
            sessionId,
            host,
            transport,
            parseAddress,
            notifications,
            onConflict() {
              if (selection !== nextSelection) return;
              selection = void 0;
              conflictedLease = { host, sessionId };
              controller.abort();
            }
          };
          selection = nextSelection;
          void listen(ctx.sidebarRight, pages, nextSelection);
        }
      }
      flushPendingAuthReveal();
    };
    const syncBackground = () => {
      const hasNative = typeof globalThis.kodeDesktop?.browser?.request === "function";
      const host = transport.current;
      const connected = hasNative && Boolean(host) && !transport.getSnapshot().switching;
      if (connected && backgroundWorker?.host === host) return;
      clearBackground();
      if (!connected) return;
      const controller = new AbortController();
      backgroundWorker = {
        controller,
        signal: controller.signal,
        clientId: crypto.randomUUID(),
        sessionId: BACKGROUND_WORKER_SESSION_ID,
        scope: "background",
        host,
        transport,
        parseAddress,
        notifications
      };
      void listenBackground(backgroundWorker);
    };
    const syncAll = () => {
      syncForeground();
      syncBackground();
    };
    const onWindowFocus = () => {
      clearConflictFor();
      syncForeground();
    };
    const win = typeof globalThis.window?.addEventListener === "function" ? globalThis.window : void 0;
    resync = syncForeground;
    clearConflict = clearConflictFor;
    const stopSession = current.subscribe(syncForeground);
    const stopStatus = statusStore?.subscribe?.(syncForeground);
    const stopHost = transport.subscribe(syncAll);
    const notificationsFork = typeof scope.inject === "function" ? scope.inject(["kodeNotifications"], (ns) => {
      if (disposed) return;
      bindNotifications(ns.get?.("kodeNotifications") ?? ns.kodeNotifications);
      syncForeground();
    }) : void 0;
    document.addEventListener("visibilitychange", syncForeground);
    win?.addEventListener("focus", onWindowFocus);
    syncAll();
    return () => {
      disposed = true;
      effectController.abort();
      if (resync === syncForeground) resync = void 0;
      if (clearConflict === clearConflictFor) clearConflict = void 0;
      notificationsFork?.dispose?.();
      unbindNotifications();
      conflictedLease = void 0;
      partnerActions = null;
      clearPartnerQueueExpiryTimer();
      partnerQueueMap.clear();
      publishPartnerQueue();
      pendingAuthReveals.clear();
      recentAuthReveals.clear();
      revealingAuth.clear();
      stopSession();
      stopStatus?.();
      stopHost();
      document.removeEventListener("visibilitychange", syncForeground);
      win?.removeEventListener("focus", onWindowFocus);
      clear();
      clearBackground();
      if (activeTransport === transport) activeTransport = void 0;
    };
  }, "kode.browser-agent"));
  const register = (sessionId, { tabId, signal }, page) => {
    if (!tabId || !signal || signal.aborted) return page;
    let tabs = pages.get(sessionId);
    if (!tabs) pages.set(sessionId, tabs = /* @__PURE__ */ new Map());
    const host = activeTransport?.current ?? "local";
    const entry = { page, host };
    tabs.set(tabId, entry);
    if (partnerQueueMap.delete(`${host}:${sessionId}`)) publishPartnerQueue();
    clearConflict?.(sessionId);
    resync?.();
    signal.addEventListener("abort", () => {
      if (tabs.get(tabId) !== entry) return;
      tabs.delete(tabId);
      if (!tabs.size) pages.delete(sessionId);
      resync?.();
    }, { once: true });
    return page;
  };
  register.partnerAuthQueue = partnerAuthQueue;
  return register;
}

// packages/browser/page-source.js
function createBrowserPage(options, sessionId) {
  if (globalThis.kodeDesktop?.browser) return createNativeBrowserPage(options, globalThis.kodeDesktop.browser, sessionId);
  const id = crypto.randomUUID(), listeners = /* @__PURE__ */ new Set();
  let snapshot = { target: void 0, address: "empty", loading: false, canGoBack: false, canGoForward: false, error: void 0, sandboxEnabled: void 0 };
  let ready = false, creating, disposed = false, host, root, image, input, stream, observer, size = { width: 800, height: 900, pixelRatio: Math.max(1, Math.min(2, globalThis.devicePixelRatio || 1)) }, revision = 0, inputChain = Promise.resolve(), inputQueue = [], drainingInput = false, navigationChain = Promise.resolve(), frameRequest, moveData, resizeTimer, densityQuery, densityListener, recovering, touch, frameViewport, feedback, feedbackTimer, composing = false;
  const publish = (patch) => {
    snapshot = { ...snapshot, ...patch };
    for (const listener of listeners) listener();
  };
  const showFeedback = (text) => {
    if (!feedback) return;
    feedback.textContent = text;
    feedback.hidden = false;
    clearTimeout(feedbackTimer);
    feedbackTimer = setTimeout(() => {
      if (feedback) feedback.hidden = true;
    }, 2500);
  };
  const failure = (error) => publish({ loading: false, error: { code: -1, description: error.message || "\u4FA7\u680F\u6D4F\u89C8\u5668\u8FDE\u63A5\u5931\u8D25\u3002" } });
  async function api(action, data = {}) {
    const response = await fetch("/api/kode/browser", { method: "POST", credentials: "same-origin", headers: { "content-type": "application/json" }, body: JSON.stringify({ action, id, ...data }), keepalive: action === "close", signal: AbortSignal.timeout(3e4) });
    let value;
    try {
      value = await response.json();
    } catch {
      throw new Error(`\u4FA7\u680F\u6D4F\u89C8\u5668\u63A5\u53E3\u6682\u4E0D\u53EF\u7528\uFF08HTTP ${response.status}\uFF09\uFF0C\u8BF7\u91CD\u65B0\u8FDE\u63A5\u5165\u53E3\u4E3B\u673A\u3002`);
    }
    if (!response.ok) {
      const gone = value.code === "BROWSER_TAB_GONE" || /标签页已关闭|标签页已回收/.test(value.error ?? "");
      if (gone) ready = false;
      throw Object.assign(new Error(value.error ?? "\u6D4F\u89C8\u5668\u64CD\u4F5C\u5931\u8D25\u3002"), { code: gone ? "BROWSER_TAB_GONE" : value.code });
    }
    return value;
  }
  function update(value) {
    let target;
    try {
      const url = new URL(value.url);
      if (["http:", "https:"].includes(url.protocol)) target = { kind: url.protocol === "https:" ? "https" : "http", url: url.href, title: value.title || url.hostname };
    } catch {
    }
    publish({ target: target ?? snapshot.target, address: target ? "observed" : "unknown", loading: Boolean(value.loading), canGoBack: Boolean(value.canGoBack), canGoForward: Boolean(value.canGoForward), error: value.error ? { code: -1, description: value.error } : void 0 });
    if (target) options.persist({ entries: [target], index: 0, request: { revision: ++revision, target }, navigation: { status: "known", revision }, failure: void 0 });
  }
  function connect() {
    stream?.close();
    if (!root || !ready || disposed) return;
    stream = new EventSource(`/api/kode/browser?stream=${encodeURIComponent(id)}`);
    stream.onmessage = (event) => {
      let value;
      try {
        value = JSON.parse(event.data);
      } catch {
        return;
      }
      if (value.type === "frame" && image) {
        frameViewport = value.viewport;
        image.src = `data:${value.mimeType === "image/png" ? "image/png" : "image/jpeg"};base64,${value.data}`;
      } else if (value.type === "state") update(value);
      else if (value.type === "open") options.openRequested(value.url);
      else if (value.type === "closed") {
        ready = false;
        stream?.close();
        void recoverPage();
      }
    };
    stream.onerror = () => {
      if (disposed) return;
      void api("heartbeat").catch((error) => {
        if (error.code === "BROWSER_TAB_GONE") void recoverPage();
        else failure(new Error("\u7F51\u9875\u753B\u9762\u8FDE\u63A5\u4E2D\u65AD\uFF0C\u6B63\u5728\u91CD\u8FDE\u3002"));
      });
    };
  }
  async function ensure(target) {
    if (ready) return;
    if (!creating) creating = api("create", { url: target.url, ...size }).then((value) => {
      if (disposed) return api("close").catch(() => {
      });
      ready = true;
      return api("resize", size).then(() => {
        update(value);
        connect();
      });
    }).finally(() => {
      creating = void 0;
    });
    await creating;
  }
  function recoverPage() {
    if (disposed || !root || !snapshot.target) return Promise.resolve();
    if (!recovering) {
      ready = false;
      stream?.close();
      publish({ loading: true, error: void 0 });
      recovering = ensure(snapshot.target).catch(failure).finally(() => {
        recovering = void 0;
      });
    }
    return recovering;
  }
  function copySelection() {
    return inputChain.then(() => api("selection")).then(async (value) => {
      if (!value.text) return showFeedback("\u8BF7\u5148\u9009\u4E2D\u7F51\u9875\u91CC\u7684\u6587\u5B57");
      if (!navigator.clipboard?.writeText) return showFeedback("\u5F53\u524D\u6D4F\u89C8\u5668\u4E0D\u5141\u8BB8\u8BBF\u95EE\u526A\u8D34\u677F");
      await navigator.clipboard.writeText(value.text);
      showFeedback("\u5DF2\u590D\u5236");
    }).catch((error) => showFeedback(error.message));
  }
  function command(action, data = {}) {
    const last = inputQueue.at(-1);
    if (action === "pointer" && last?.action === action && last.data.type === data.type && last.data.buttons === data.buttons && ["mouseMoved", "mouseWheel"].includes(data.type)) {
      last.data = data.type === "mouseWheel" ? { ...data, deltaX: last.data.deltaX + data.deltaX, deltaY: last.data.deltaY + data.deltaY } : data;
    } else inputQueue.push({ action, data });
    if (!drainingInput) {
      drainingInput = true;
      inputChain = inputChain.catch(() => {
      }).then(async () => {
        try {
          while (inputQueue.length) {
            const next = inputQueue.shift();
            if (disposed) continue;
            try {
              if (ready) await api(next.action, next.data);
              else await recoverPage();
            } catch (error) {
              inputQueue.length = 0;
              if (error.code === "BROWSER_TAB_GONE") await recoverPage();
              else failure(error);
            }
          }
        } finally {
          drainingInput = false;
        }
      });
    }
    return inputChain;
  }
  function coordinates(event) {
    const bounds = root.getBoundingClientRect();
    const width = image?.naturalWidth || size.width, height = image?.naturalHeight || size.height;
    const scale = Math.min(bounds.width / width, bounds.height / height), pageScale = frameViewport?.scale || 1;
    const x = (event.clientX - bounds.left - (bounds.width - width * scale) / 2) / scale;
    const y = (event.clientY - bounds.top - (bounds.height - height * scale) / 2) / scale;
    return { x: x * (frameViewport?.width || size.width) / width / pageScale, y: (y * (frameViewport?.height || size.height) / height - (frameViewport?.offsetTop || 0)) / pageScale };
  }
  function pointer(event, type) {
    if (!root || !ready) return;
    if (type !== "mouseMoved") event.preventDefault();
    if (type === "mousePressed") input?.focus({ preventScroll: true });
    const data = { type, ...coordinates(event), button: ["left", "middle", "right"][event.button] ?? "none", buttons: event.buttons, clickCount: event.detail || 1 };
    if (type === "mouseWheel") Object.assign(data, { button: "none", deltaX: event.deltaX, deltaY: event.deltaY });
    if (type === "mouseMoved") {
      moveData = data;
      if (frameRequest) return;
      frameRequest = requestAnimationFrame(() => {
        frameRequest = void 0;
        const latest = moveData;
        moveData = void 0;
        if (latest) void command("pointer", latest);
      });
    } else {
      if (frameRequest) cancelAnimationFrame(frameRequest);
      frameRequest = void 0;
      moveData = void 0;
      void command("pointer", data);
    }
  }
  const heartbeat = setInterval(() => {
    if (ready && !disposed) void api("heartbeat").catch((error) => {
      if (error.code === "BROWSER_TAB_GONE" && root) void recoverPage();
    });
  }, 2e4);
  const frame = {
    getSnapshot: () => snapshot,
    get agentReady() {
      return ready && !disposed && Boolean(root);
    },
    agent(kind, data) {
      if (!frame.agentReady) throw new Error("\u4FA7\u680F\u6D4F\u89C8\u5668\u9875\u9762\u5F53\u524D\u4E0D\u53EF\u7528\u3002");
      return api("agent", { kind, ...data });
    },
    subscribe: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    loadUrl(target) {
      publish({ target, address: "requested", loading: true, error: void 0 });
      navigationChain = navigationChain.catch(() => {
      }).then(async () => {
        if (disposed) return;
        const existing = ready;
        await ensure(target);
        if (existing) await command("navigate", { url: target.url });
      }).catch(failure);
    },
    goBack: () => {
      void command("back");
    },
    goForward: () => {
      void command("forward");
    },
    reload: () => {
      if (ready) {
        publish({ error: void 0, loading: true });
        void command("reload");
      } else if (snapshot.target) frame.loadUrl(snapshot.target);
    },
    async dispose() {
      if (disposed) return;
      disposed = true;
      clearInterval(heartbeat);
      detach();
      listeners.clear();
      await creating?.catch(() => {
      });
      if (ready) await api("close").catch(() => {
      });
    }
  };
  function detach() {
    stream?.close();
    stream = void 0;
    observer?.disconnect();
    densityQuery?.removeEventListener("change", densityListener);
    densityQuery = void 0;
    clearTimeout(resizeTimer);
    clearTimeout(feedbackTimer);
    if (frameRequest) cancelAnimationFrame(frameRequest);
    root?.remove();
    root = void 0;
    image = void 0;
    input = void 0;
    host = void 0;
  }
  const presentation = { mount(viewportId) {
    detach();
    host = document.getElementById(viewportId);
    if (!host) throw new Error("\u6D4F\u89C8\u5668\u89C6\u56FE\u5C1A\u672A\u6302\u8F7D\u3002");
    root = document.createElement("div");
    root.className = "kode-browser-surface";
    root.tabIndex = 0;
    root.setAttribute("role", "region");
    root.setAttribute("aria-label", "\u4FA7\u680F\u7F51\u9875\uFF0C\u70B9\u51FB\u540E\u53EF\u8F93\u5165\uFF1BEsc \u8FD4\u56DE\u5730\u5740\u680F");
    Object.assign(root.style, { position: "relative", width: "100%", height: "100%", overflow: "hidden", outline: "none", background: "var(--dsw-alias-bg-base)", touchAction: "none" });
    image = document.createElement("img");
    image.alt = "\u7F51\u9875\u753B\u9762";
    image.draggable = false;
    Object.assign(image.style, { display: "block", width: "100%", height: "100%", objectFit: "contain", userSelect: "none" });
    root.append(image);
    input = document.createElement("textarea");
    input.setAttribute("aria-label", "\u7F51\u9875\u952E\u76D8\u8F93\u5165");
    input.autocapitalize = "off";
    input.autocomplete = "off";
    input.spellcheck = false;
    Object.assign(input.style, { position: "absolute", width: "1px", height: "1px", left: "0", top: "0", opacity: "0" });
    root.append(input);
    feedback = document.createElement("div");
    feedback.className = "kode-browser-feedback";
    feedback.setAttribute("role", "status");
    feedback.hidden = true;
    Object.assign(feedback.style, { position: "absolute", bottom: "12px", left: "12px", background: "var(--dsw-alias-bg-base)", color: "var(--dsw-alias-label-primary)", padding: "6px 10px", borderRadius: "6px", fontSize: "12px", pointerEvents: "none" });
    root.append(feedback);
    host.append(root);
    root.addEventListener("pointerdown", (event) => {
      root.setPointerCapture?.(event.pointerId);
      if (event.pointerType === "touch") {
        event.preventDefault();
        touch = { id: event.pointerId, x: event.clientX, y: event.clientY, lastX: event.clientX, lastY: event.clientY, moved: false };
        return;
      }
      pointer(event, "mousePressed");
    });
    root.addEventListener("pointermove", (event) => {
      if (touch?.id === event.pointerId) {
        event.preventDefault();
        touch.moved ||= Math.hypot(event.clientX - touch.x, event.clientY - touch.y) > 6;
        if (touch.moved) void command("pointer", { type: "mouseWheel", ...coordinates(event), button: "none", deltaX: touch.lastX - event.clientX, deltaY: touch.lastY - event.clientY });
        touch.lastX = event.clientX;
        touch.lastY = event.clientY;
        return;
      }
      pointer(event, "mouseMoved");
    });
    root.addEventListener("pointerup", (event) => {
      if (touch?.id === event.pointerId) {
        event.preventDefault();
        if (!touch.moved) {
          input?.focus({ preventScroll: true });
          const point = coordinates(event);
          void command("pointer", { type: "mousePressed", ...point, button: "left", buttons: 1, clickCount: 1 });
          void command("pointer", { type: "mouseReleased", ...point, button: "left", buttons: 0, clickCount: 1 });
        }
        touch = void 0;
      } else pointer(event, "mouseReleased");
      root.releasePointerCapture?.(event.pointerId);
    });
    root.addEventListener("pointercancel", (event) => {
      touch = void 0;
      pointer(event, "mouseReleased");
    });
    root.addEventListener("wheel", (event) => pointer(event, "mouseWheel"), { passive: false });
    root.addEventListener("contextmenu", (event) => event.preventDefault());
    const key = (event) => {
      if (event.isComposing || event.keyCode === 229) return;
      if (event.key === "Escape" || (event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "l") {
        event.preventDefault();
        host?.parentElement?.querySelector("input")?.focus();
        return;
      }
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "v") return;
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "c") {
        event.preventDefault();
        event.stopPropagation();
        if (event.type === "keydown") void copySelection();
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      void command("key", { type: event.type === "keydown" ? "keyDown" : "keyUp", key: event.key, code: event.code, keyCode: event.keyCode, modifiers: (event.altKey ? 1 : 0) | (event.ctrlKey ? 2 : 0) | (event.metaKey ? 4 : 0) | (event.shiftKey ? 8 : 0), ...event.type === "keydown" && event.key.length === 1 && !event.ctrlKey && !event.metaKey ? { text: event.key } : {} });
    };
    root.addEventListener("keydown", key);
    root.addEventListener("keyup", key);
    root.addEventListener("compositionstart", () => {
      composing = true;
    });
    root.addEventListener("input", (event) => {
      if (event.target !== input || composing || event.isComposing || !input.value) return;
      const text = input.value;
      input.value = "";
      void command("text", { text });
    });
    root.addEventListener("beforeinput", (event) => {
      if (composing || event.isComposing) return;
      const key2 = event.inputType?.startsWith("delete") ? "Backspace" : event.inputType === "insertLineBreak" || event.inputType === "insertParagraph" ? "Enter" : void 0;
      if (key2) {
        event.preventDefault();
        const keyCode = key2 === "Enter" ? 13 : 8;
        void command("key", { type: "keyDown", key: key2, code: key2, keyCode });
        void command("key", { type: "keyUp", key: key2, code: key2, keyCode });
      }
    });
    root.addEventListener("compositionend", (event) => {
      composing = false;
      if (event.data) void command("text", { text: event.data });
      if (input) input.value = "";
    });
    root.addEventListener("copy", (event) => {
      event.preventDefault();
      event.stopPropagation();
      void copySelection();
    });
    root.addEventListener("paste", (event) => {
      event.preventDefault();
      void command("text", { text: event.clipboardData?.getData("text/plain") ?? "" });
    });
    const measure = () => {
      if (!root) return;
      const bounds = root.getBoundingClientRect();
      if (!bounds.width || !bounds.height) return;
      const next = { width: Math.max(320, Math.min(3840, Math.round(bounds.width))), height: Math.max(240, Math.min(2160, Math.round(bounds.height))), pixelRatio: Math.max(1, Math.min(2, globalThis.devicePixelRatio || 1)) };
      if (next.width === size.width && next.height === size.height && next.pixelRatio === size.pixelRatio) return;
      size = next;
      if (ready) void command("resize", size);
    };
    const watchDensity = () => {
      densityQuery?.removeEventListener("change", densityListener);
      densityQuery = globalThis.matchMedia?.(`(resolution: ${globalThis.devicePixelRatio || 1}dppx)`);
      densityListener = () => {
        measure();
        watchDensity();
      };
      densityQuery?.addEventListener("change", densityListener);
    };
    measure();
    watchDensity();
    observer = new ResizeObserver(() => {
      clearTimeout(resizeTimer);
      resizeTimer = setTimeout(measure, 100);
    });
    observer.observe(root);
    if (ready) {
      void api("heartbeat").then(connect).catch((error) => error.code === "BROWSER_TAB_GONE" ? recoverPage() : failure(error));
    } else connect();
    return detach;
  } };
  return { frame, presentation };
}
var createBrowserPageFactory = (register) => (sessionId) => (options) => register(sessionId, options, createBrowserPage(options, sessionId));
function createNativeBrowserPage(options, native, sessionId) {
  const id = crypto.randomUUID(), listeners = /* @__PURE__ */ new Set();
  let snapshot = { target: void 0, address: "empty", loading: false, canGoBack: false, canGoForward: false, error: void 0, sandboxEnabled: true, navState: void 0 };
  let host, disposed = false, created = false, chain = Promise.resolve(), revision = 0, frameRequest, observer, mutations, intersection, lastRect;
  const publish = (patch) => {
    snapshot = { ...snapshot, ...patch };
    for (const listener of listeners) listener();
  };
  const failure = (error) => publish({ loading: false, error: { code: -1, description: error?.message || "\u4FA7\u680F\u6D4F\u89C8\u5668\u64CD\u4F5C\u5931\u8D25\u3002" } });
  function update(value) {
    if (!value || disposed) return;
    if (value.focusAddress) {
      host?.parentElement?.querySelector("input")?.focus();
      return;
    }
    let target;
    try {
      const url = new URL(value.url);
      if (["http:", "https:"].includes(url.protocol)) target = { kind: url.protocol === "https:" ? "https" : "http", url: url.href, title: value.title || url.hostname };
    } catch {
    }
    publish({
      target: target ?? snapshot.target,
      address: target ? "observed" : snapshot.address,
      loading: Boolean(value.loading),
      canGoBack: Boolean(value.canGoBack),
      canGoForward: Boolean(value.canGoForward),
      navState: value.navState ?? snapshot.navState,
      error: value.error ? { code: -1, description: value.error } : void 0
    });
    if (target) options.persist({ entries: [target], index: 0, request: { revision: ++revision, target }, navigation: { status: "known", revision }, failure: void 0 });
  }
  const stop = native.onState((value) => {
    if (value.id === id) update(value);
  });
  const request = (action, data = {}) => native.request(action, { id, ...data });
  function command(action, data = {}) {
    chain = chain.catch(() => {
    }).then(async () => {
      if (!disposed && created) update(await request(action, data));
    }).catch(failure);
    return chain;
  }
  function measure() {
    frameRequest = void 0;
    if (!host || !created || disposed) return;
    const r = host.getBoundingClientRect();
    const visible = r.width > 0 && r.height > 0 && host.isConnected && !document.hidden && getComputedStyle(host).visibility !== "hidden" && host.contains(document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2));
    const rect = visible ? { x: Math.round(r.left), y: Math.round(r.top), width: Math.round(r.width), height: Math.round(r.height) } : null;
    const key = JSON.stringify(rect);
    if (key === lastRect) return;
    lastRect = key;
    void request(rect ? "bounds" : "hide", { rect }).catch(failure);
  }
  function schedule() {
    if (frameRequest == null) frameRequest = requestAnimationFrame(measure);
  }
  function detach() {
    observer?.disconnect();
    mutations?.disconnect();
    intersection?.disconnect();
    window.removeEventListener("resize", schedule);
    window.removeEventListener("scroll", schedule, true);
    document.removeEventListener("visibilitychange", schedule);
    document.removeEventListener("transitionend", schedule, true);
    document.removeEventListener("transitioncancel", schedule, true);
    if (frameRequest != null) cancelAnimationFrame(frameRequest);
    frameRequest = void 0;
    host = void 0;
    lastRect = void 0;
    if (created) void request("hide").catch(() => {
    });
  }
  const frame = {
    getSnapshot: () => snapshot,
    get agentReady() {
      return created && !disposed && Boolean(host);
    },
    agent(kind, data = {}) {
      if (!frame.agentReady) throw new Error("\u4FA7\u680F\u6D4F\u89C8\u5668\u9875\u9762\u5F53\u524D\u4E0D\u53EF\u7528\u3002");
      return request("agent", { kind, ...data });
    },
    startAgentCdp(sessionId2) {
      return frame.agentReady ? request("cdp-start", { sessionId: sessionId2 }) : null;
    },
    stopAgentCdp(sessionId2) {
      return request("cdp-stop", { sessionId: sessionId2 });
    },
    subscribe: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    loadUrl(target) {
      publish({ target, address: "requested", loading: true, error: void 0, navState: void 0 });
      chain = chain.catch(() => {
      }).then(async () => {
        if (disposed) return;
        if (!created) {
          const value = await request("create", { url: target.url, ...sessionId ? { sessionId } : {} });
          if (disposed) {
            await request("close");
            return;
          }
          created = true;
          update(value);
          schedule();
        } else update(await request("navigate", { url: target.url }));
      }).catch(failure);
    },
    goBack: () => {
      void command("back");
    },
    goForward: () => {
      void command("forward");
    },
    reload: () => {
      if (created) void command("reload");
      else if (snapshot.target) frame.loadUrl(snapshot.target);
    },
    async dispose() {
      if (disposed) return;
      disposed = true;
      stop();
      detach();
      listeners.clear();
      await chain.catch(() => {
      });
      if (created) await request("close").catch(() => {
      });
    }
  };
  const presentation = { mount(viewportId) {
    detach();
    host = document.getElementById(viewportId);
    if (!host) throw new Error("\u6D4F\u89C8\u5668\u89C6\u56FE\u5C1A\u672A\u6302\u8F7D\u3002");
    observer = new ResizeObserver(schedule);
    observer.observe(host);
    intersection = new IntersectionObserver(schedule);
    intersection.observe(host);
    mutations = new MutationObserver((records) => {
      if (!Array.isArray(records) || !records.length || records.some((rec) => !(rec?.target?.closest ? rec.target : rec?.target?.parentElement)?.closest?.("[data-chat-flow],[contenteditable],[data-conversation-scroll]"))) schedule();
    });
    mutations.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ["class", "style", "hidden", "aria-hidden", "data-sidebar-right-open"] });
    window.addEventListener("resize", schedule);
    window.addEventListener("scroll", schedule, true);
    document.addEventListener("visibilitychange", schedule);
    document.addEventListener("transitionend", schedule, true);
    document.addEventListener("transitioncancel", schedule, true);
    schedule();
    return detach;
  } };
  return { frame, presentation };
}

// packages/browser/partner-auth-queue.js
var STYLE_TAG_ID = "@kode/dsh-browser/PartnerAuthQueue.css";
var PARTNER_AUTH_QUEUE_CSS = [
  ".kode-browser-auth-queue{flex:none;display:flex;flex-direction:column;gap:6px;padding:8px 10px;border-bottom:1px solid var(--kode-float-border,var(--dsw-alias-border-l3));background:var(--kode-l2-surface,color-mix(in srgb,var(--dsw-alias-bg-layer-1) 76%,transparent));color:var(--dsw-alias-label-primary);max-height:220px;overflow-y:auto;backdrop-filter:none;-webkit-backdrop-filter:none}",
  ".kode-browser-auth-head{display:flex;align-items:center;gap:6px;font:var(--dsw-font-xxs-12);font-weight:500;color:var(--dsw-alias-label-primary)}",
  ".kode-browser-auth-dot{width:6px;height:6px;border-radius:999px;flex:none;background:var(--dsw-alias-state-warn-primary, var(--dsw-alias-state-business-primary))}",
  ".kode-browser-auth-list{display:flex;flex-direction:column;gap:6px}",
  ".kode-browser-auth-item{display:flex;flex-direction:column;gap:5px;padding:7px 8px;border-radius:var(--dsw-radius-sm);background:var(--kode-l2-card-bg,color-mix(in srgb,var(--dsw-alias-bg-base) 82%,transparent));border:1px solid var(--kode-float-border,var(--dsw-alias-border-l2));backdrop-filter:none;-webkit-backdrop-filter:none}",
  '.kode-browser-auth-item[data-opened="1"]{border-color:color-mix(in srgb, var(--dsw-alias-state-business-primary) 45%, var(--kode-float-border,var(--dsw-alias-border-l2)))}',
  ".kode-browser-auth-row{display:flex;align-items:center;gap:6px;min-width:0}",
  ".kode-browser-auth-title{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font:var(--dsw-font-xxs-12);font-weight:500;color:var(--dsw-alias-label-primary)}",
  ".kode-browser-auth-badge{flex:none;display:inline-flex;align-items:center;font:var(--dsw-font-xxxs-11);font-weight:500;padding:0 6px;line-height:16px;border-radius:999px;background:color-mix(in srgb,var(--dsw-alias-state-warn-primary) 12%,transparent);color:color-mix(in srgb,var(--dsw-alias-state-warn-primary) 82%,var(--dsw-alias-label-primary))}",
  ".kode-browser-auth-dismiss{flex:none;width:24px;height:24px;padding:0;border:0;border-radius:var(--dsw-radius-xs,4px);background:transparent;color:var(--dsw-alias-label-tertiary);cursor:pointer;display:inline-flex;align-items:center;justify-content:center;line-height:1}",
  ".kode-browser-auth-dismiss:hover:not(:disabled){color:var(--dsw-alias-label-primary);background:var(--dsw-alias-interactive-bg-hover)}.kode-browser-auth-dismiss:focus-visible,.kode-browser-auth-btn:focus-visible{outline:var(--dsw-focus-ring-width,2px) solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary));outline-offset:1px}",
  ".kode-browser-auth-target{font:var(--dsw-font-xxxs-11);color:var(--dsw-alias-label-secondary);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}",
  ".kode-browser-auth-actions{display:flex;flex-wrap:wrap;align-items:center;gap:6px;padding-top:1px}",
  ".kode-browser-auth-btn{height:28px;padding:0 10px;border-radius:var(--dsw-radius-sm);font:var(--dsw-font-xxs-12);cursor:pointer;border:.5px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-primary)}",
  '.kode-browser-auth-btn[data-variant="primary"]{background:var(--dsw-alias-state-business-primary);border-color:transparent;color:#fff}.kode-browser-auth-btn[data-variant="ghost"]{background:transparent;border-color:transparent;color:var(--dsw-alias-label-secondary)}.kode-browser-auth-btn:disabled{opacity:.55;cursor:default}',
  ".kode-browser-auth-error{display:flex;align-items:flex-start;gap:5px;font:var(--dsw-font-xxxs-11);color:var(--dsw-alias-state-error-primary);background:color-mix(in srgb, var(--dsw-alias-state-error-primary) 8%, transparent);padding:4px 6px;border-radius:var(--dsw-radius-sm);overflow-wrap:anywhere}@media(prefers-reduced-transparency:reduce){.kode-browser-auth-queue{background:var(--dsw-alias-bg-layer-1)}.kode-browser-auth-item{background:var(--dsw-alias-bg-base)}}@media(prefers-contrast:more){.kode-browser-auth-queue{background:var(--dsw-alias-bg-layer-1);border-bottom:1px solid var(--kode-a11y-border,var(--dsw-alias-border-l2))}.kode-browser-auth-item{background:var(--dsw-alias-bg-base);border:1px solid var(--kode-a11y-border,var(--dsw-alias-border-l2))}}"
].join("");
function ensurePartnerAuthQueueStyle() {
  if (typeof document === "undefined" || !document.head) return;
  if (document.querySelector(`style[data-plugin-css=${JSON.stringify(STYLE_TAG_ID)}]`) !== null) return;
  const tag = document.createElement("style");
  tag.dataset.plugin = "@kode/dsh-browser";
  tag.dataset.pluginCss = STYLE_TAG_ID;
  tag.textContent = PARTNER_AUTH_QUEUE_CSS;
  document.head.appendChild(tag);
}
function interpolateCopy(template, params) {
  return params ? String(template).replace(/\{(\w+)\}/g, (match, key) => Object.hasOwn(params, key) ? String(params[key]) : match) : String(template);
}
function createCopyTranslator(locale) {
  return (key, params) => {
    if (typeof locale?.t === "function") {
      try {
        const translated = locale.t(key, params);
        if (typeof translated === "string" && translated) return translated;
      } catch {
      }
    }
    return interpolateCopy(key, params);
  };
}
function formatTargetLabel(item) {
  const host = typeof item.loginHost === "string" ? item.loginHost.trim() : "";
  const url = typeof item.displayUrl === "string" ? item.displayUrl.trim() : "";
  if (host && url) {
    try {
      const parsed = new URL(url);
      if (parsed.hostname === host) return url;
    } catch {
    }
    return `${host} \xB7 ${url}`;
  }
  return host || url;
}
function emptySubscribe() {
  return () => {
  };
}
function zeroRevision() {
  return 0;
}
var isComponent = (comp) => typeof comp === "function" || Boolean(comp) && typeof comp === "object" && ("$$typeof" in comp || typeof comp.render === "function");
function createPartnerAuthQueueComponent(React, defaultPrimitives) {
  const h = React.createElement;
  return function PartnerAuthQueue({ controller, sessionId, primitives = defaultPrimitives }) {
    const Button = isComponent(primitives?.Button) ? primitives.Button : null;
    const Tag = isComponent(primitives?.Tag) ? primitives.Tag : null;
    const Tooltip = isComponent(primitives?.Tooltip) ? primitives.Tooltip : null;
    const CloseIcon = isComponent(primitives?.IconCloseOutlineRegular) ? primitives.IconCloseOutlineRegular : null;
    const WarnIcon = isComponent(primitives?.IconWarningOutlineRegular) ? primitives.IconWarningOutlineRegular : null;
    const renderActionButton = ({ variant, disabled, action, onClick, label }) => {
      if (Button) return h(Button, { type: "button", size: "sm", variant, disabled, "data-variant": variant, "data-kode-partner-auth-action": action, onClick }, label);
      return h("button", { type: "button", className: "kode-browser-auth-btn", "data-variant": variant, "data-kode-partner-auth-action": action, disabled, onClick }, label);
    };
    ensurePartnerAuthQueueStyle();
    React.useSyncExternalStore(controller?.subscribe ?? emptySubscribe, controller?.getSnapshot ?? zeroRevision, controller?.getSnapshot ?? zeroRevision);
    React.useSyncExternalStore(controller?.locale?.subscribe ?? emptySubscribe, controller?.locale?.revision ?? zeroRevision, controller?.locale?.revision ?? zeroRevision);
    const items = typeof controller?.getItems === "function" ? controller.getItems(sessionId) : [];
    if (!items.length) return null;
    const t = createCopyTranslator(controller?.locale);
    const closeGlyph = CloseIcon ? h(CloseIcon, { size: 13, "aria-hidden": true }) : h("svg", { width: 13, height: 13, viewBox: "0 0 16 16", fill: "none", stroke: "currentColor", strokeWidth: 1.3, strokeLinecap: "round", "aria-hidden": true }, h("path", { d: "M4 4l8 8M12 4l-8 8" }));
    return h(
      "section",
      { className: "kode-browser-auth-queue", role: "region", "aria-label": t("\u5B50\u4F1A\u8BDD\u6D4F\u89C8\u5668\u5F85\u6388\u6743\u961F\u5217"), "data-kode-partner-auth-queue": "", "data-count": String(items.length) },
      h(
        "div",
        { className: "kode-browser-auth-head" },
        h("span", { className: "kode-browser-auth-dot", "aria-hidden": true }),
        h("span", null, t("\u5B50\u4F1A\u8BDD\u5F85\u6388\u6743\uFF08{count}\uFF09", { count: items.length }))
      ),
      h(
        "div",
        { className: "kode-browser-auth-list" },
        items.map((item) => {
          const title = item.sourceTitle || t("\u672A\u547D\u540D\u4F1A\u8BDD");
          const targetLabel = formatTargetLabel(item);
          const busy = Boolean(item.resuming || item.openingSession);
          const badgeLabel = item.code === "CAPTCHA_REQUIRED" ? t("\u9700\u5B8C\u6210\u9A8C\u8BC1") : t("\u9700\u767B\u5F55\u6388\u6743");
          const dismissBtn = h("button", { type: "button", className: "kode-browser-auth-dismiss", "aria-label": t("\u5FFD\u7565"), title: Tooltip ? void 0 : t("\u5FFD\u7565"), "data-kode-partner-auth-action": "dismiss", disabled: busy, onClick: () => controller.dismiss(item.key) }, closeGlyph);
          return h(
            "div",
            { key: item.key, className: "kode-browser-auth-item", "data-kode-partner-auth-item": item.sourceSessionId, "data-opened": item.opened ? "1" : "0" },
            h(
              "div",
              { className: "kode-browser-auth-row" },
              h("span", { className: "kode-browser-auth-title", title }, title),
              Tag ? h(Tag, { tone: "warning", className: "kode-browser-auth-badge" }, badgeLabel) : h("span", { className: "kode-browser-auth-badge", "data-tone": "warning" }, badgeLabel),
              Tooltip ? h(Tooltip, { label: t("\u5FFD\u7565"), side: "bottom", portal: true, disabled: busy }, dismissBtn) : dismissBtn
            ),
            targetLabel && h("div", { className: "kode-browser-auth-target", title: item.displayUrl || targetLabel }, targetLabel),
            h(
              "div",
              { className: "kode-browser-auth-actions" },
              renderActionButton({ variant: item.opened ? "outline" : "primary", disabled: busy, action: "login", onClick: () => {
                void controller.openLogin(item.key);
              }, label: t("\u53BB\u767B\u5F55/\u6388\u6743") }),
              renderActionButton({ variant: item.opened ? "primary" : "outline", disabled: busy, action: "resume", onClick: () => {
                void controller.resumeSession(item.key);
              }, label: item.resuming ? t("\u6B63\u5728\u901A\u77E5\u7EE7\u7EED\u2026") : t("\u6211\u5DF2\u6388\u6743\uFF0C\u7EE7\u7EED") }),
              renderActionButton({ variant: "ghost", disabled: busy, action: "open-session", onClick: () => {
                void controller.openSourceSession(item.key);
              }, label: t("\u6253\u5F00\u539F\u4EFB\u52A1\u4F1A\u8BDD") })
            ),
            item.error && h("div", { className: "kode-browser-auth-error", role: "alert", "data-kode-partner-auth-error": "" }, WarnIcon && h(WarnIcon, { size: 13, "aria-hidden": true }), h("span", null, item.error))
          );
        })
      )
    );
  };
}
var componentCache = /* @__PURE__ */ new WeakMap();
function renderPartnerAuthQueue(React, primitives, controller, sessionId) {
  if (!React || !controller || !sessionId) return null;
  let Component = componentCache.get(React);
  if (!Component) {
    Component = createPartnerAuthQueueComponent(React, primitives);
    componentCache.set(React, Component);
  }
  return React.createElement(Component, { controller, sessionId, primitives });
}

return module.exports; })();
var module = { exports: {} };
		var exports = module.exports;
		Object.defineProperty(exports, Symbol.toStringTag, { value: "Module" });
		let react_jsx_runtime = require("react/jsx-runtime");
		let react = require("react");
		let _deepseek_ai_dsh_client_ui_primitives = require("@deepseek-ai/dsh-client-ui-primitives");
		let _deepseek_ai_dsh_client_store = require("@deepseek-ai/dsh-client-store");
		//#region lib/types/client/browser/BrowserFrame.js
		/**
		* Create idle navigation state without a page target.
		* @returns state before any page has been requested.
		*/
		function emptyBrowserFrame() {
			return {
				target: void 0,
				address: "empty",
				loading: false,
				canGoBack: false,
				canGoForward: false,
				error: void 0,
				sandboxEnabled: void 0
			};
		}
		//#endregion
		//#region lib/types/client/browser/BrowserPersistence.js
		/**
		* Read the selected address from a saved navigation record.
		* @param state - saved navigation.
		* @returns its last selected address, if any.
		*/
		function currentBrowserTarget(state) {
			return state === void 0 || state.index < 0 ? void 0 : state.entries[state.index];
		}
		/**
		* Checkpoint an observed address without serializing native history.
		* @param target - current address.
		* @param revision - navigation generation.
		* @returns an address-only checkpoint.
		*/
		function browserAddressCheckpoint(target, revision) {
			return {
				entries: [target],
				index: 0,
				request: {
					target,
					revision
				},
				navigation: {
					status: "known",
					revision
				},
				failure: void 0
			};
		}
		//#endregion
		//#region \0dsh-css:/home/runner/work/deepseek-harness/deepseek-harness/packages/client/ui-sidebar-browser/src/client/view/Browser.module.css.mjs
		const css = ".SB_kFW_root{height:100%;min-height:0;color:var(--dsw-alias-label-primary);background:var(--dsw-alias-bg-base);flex-direction:column;flex:auto;display:flex}.SB_kFW_toolbar{box-sizing:border-box;border-bottom:.5px solid var(--dsw-alias-border-l3);flex:none;align-items:center;gap:4px;height:38px;padding:5px 6px;display:flex}.SB_kFW_tool{width:28px;height:28px;color:var(--dsw-alias-label-secondary);border-radius:var(--dsw-radius-sm);cursor:pointer;background:0 0;border:0;flex:none;justify-content:center;align-items:center;padding:0;display:inline-flex}.SB_kFW_tool:hover:not(:disabled){color:var(--dsw-alias-label-primary);background:var(--dsw-alias-interactive-bg-hover)}.SB_kFW_tool:focus-visible{outline:var(--dsw-focus-ring-width,2px) solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary));outline-offset:-2px}.SB_kFW_tool:disabled{color:var(--dsw-alias-label-quaternary);cursor:default}.SB_kFW_sandboxOff{color:var(--dsw-alias-state-error-primary);background:color-mix(in srgb, var(--dsw-alias-state-error-primary) 10%, transparent)}.SB_kFW_addressBox{flex:auto;min-width:0;position:relative}.SB_kFW_address{box-sizing:border-box;width:100%;height:28px;color:var(--dsw-alias-label-primary);font:var(--dsw-font-xxs-12);background:var(--dsw-alias-bg-layer-1);border:.5px solid var(--dsw-alias-border-l2);border-radius:var(--dsw-radius-sm);padding:0 34px 0 9px}.SB_kFW_addressGo{visibility:hidden;opacity:0;position:absolute;top:0;right:0}.SB_kFW_addressBox:focus-within .SB_kFW_addressGo{visibility:visible;opacity:1}.SB_kFW_addressUnknown{--dsh-scrollbar-thumb:var(--dsw-alias-scrollbar-bg-l2);--dsh-scrollbar-thumb-hover:var(--dsw-alias-scrollbar-hover-l2);color:var(--dsw-alias-label-tertiary);background:var(--dsw-alias-bg-layer-2)}.SB_kFW_addressUnknown:focus{color:var(--dsw-alias-label-primary);background:var(--dsw-alias-bg-layer-1)}.SB_kFW_addressChanged{color:var(--dsw-alias-label-tertiary);font:var(--dsw-font-xxxs-11);pointer-events:none;background:var(--dsw-alias-bg-layer-2);border-radius:var(--dsw-radius-xs,4px);padding-left:8px;line-height:16px;position:absolute;top:6px;right:8px}.SB_kFW_addressBox:focus-within .SB_kFW_addressChanged{visibility:hidden;opacity:0}.SB_kFW_address:focus,.SB_kFW_address:focus-visible{outline:var(--dsw-focus-ring-width,2px) solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary));outline-offset:-1px;border-color:var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary))}.SB_kFW_frame{background:var(--dsw-alias-bg-base);border:0;flex:auto;width:100%;min-height:0;display:flex}.SB_kFW_content{flex:auto;min-width:0;min-height:0;display:flex;position:relative}.SB_kFW_viewport{flex:auto;min-width:0;min-height:0;display:flex}.SB_kFW_placeholder{pointer-events:none;display:flex;position:absolute;inset:0}.SB_kFW_restore{text-align:center;flex-direction:column;align-items:center;gap:10px;padding:24px;display:flex;position:absolute;inset:0;overflow:auto}.SB_kFW_restoreLabel{color:var(--dsw-alias-label-tertiary);font:var(--dsw-font-xxs-12);margin:auto 0 0}.SB_kFW_restoreTitle{overflow-wrap:anywhere;max-width:100%;font:var(--dsw-font-xs-13);margin:0;font-weight:500}.SB_kFW_restoreUrl{overflow-wrap:anywhere;max-width:100%;color:var(--dsw-alias-label-secondary);font:var(--dsw-font-xxs-12);margin:0}.SB_kFW_restore>:last-child{flex-shrink:0;margin-bottom:auto}.SB_kFW_webview{-webkit-app-region:no-drag;border:0;flex:auto;width:100%;min-width:0;height:100%;min-height:0;display:flex}html:has([data-dockkit-pointer]) .SB_kFW_webview{pointer-events:none}.SB_kFW_start{min-height:0;color:var(--dsw-alias-label-tertiary);font:var(--dsw-font-xs-13);text-align:center;flex:auto;justify-content:center;align-items:center;padding:24px;display:flex}.SB_kFW_failure{color:var(--dsw-alias-state-error-primary);font:var(--dsw-font-xxxs-11);background:color-mix(in srgb, var(--dsw-alias-state-error-primary) 8%, transparent);flex:none;padding:6px 12px}.SB_kFW_sandboxWarning{color:var(--dsw-alias-label-secondary);font:var(--dsw-font-xxxs-11);background:var(--dsw-alias-state-warn-tertiary);flex:none;padding:6px 12px}.SB_kFW_limit{color:var(--dsw-alias-label-tertiary);font:var(--dsw-font-xxxs-11);text-overflow:ellipsis;white-space:nowrap;border-top:.5px solid var(--dsw-alias-border-l3);flex:none;margin:0;padding:4px 10px;overflow:hidden}.SB_kFW_titleIcon{flex:none;margin-right:4px}@media(prefers-reduced-transparency:reduce){.SB_kFW_root,.kode-browser-feedback{background:var(--dsw-alias-bg-base);backdrop-filter:none;-webkit-backdrop-filter:none}}@media(prefers-contrast:more){.SB_kFW_root{--kode-browser-hc-border:var(--dsw-alias-appearance-selected-border,color-mix(in srgb,var(--dsw-alias-label-primary) 46%,var(--dsw-alias-bg-base)))}.SB_kFW_toolbar{border-bottom:1px solid var(--kode-browser-hc-border)}.SB_kFW_address,.kode-browser-feedback{border:1px solid var(--kode-browser-hc-border)}.SB_kFW_limit{border-top:1px solid var(--kode-browser-hc-border)}.SB_kFW_tool{border:1px solid transparent;color:var(--dsw-alias-label-primary)}.SB_kFW_tool:hover:not(:disabled){border-color:var(--kode-browser-hc-border)}:is(.SB_kFW_addressUnknown,.SB_kFW_addressChanged,.SB_kFW_restoreLabel,.SB_kFW_start,.SB_kFW_limit){color:var(--dsw-alias-label-secondary)}}";
		const tagId = "@kode/dsh-browser/Browser.module.css";
		if (typeof document !== "undefined" && document.querySelector("style[data-plugin-css=" + JSON.stringify(tagId) + "]") === null) {
			const tag = document.createElement("style");
			tag.dataset.plugin = "@kode/dsh-browser";
			tag.dataset.pluginCss = tagId;
			tag.textContent = css;
			document.head.appendChild(tag);
		}
		var Browser_module_css_default = {
			"address": "SB_kFW_address",
			"addressBox": "SB_kFW_addressBox",
			"addressChanged": "SB_kFW_addressChanged",
			"addressGo": "SB_kFW_addressGo",
			"addressUnknown": "SB_kFW_addressUnknown",
			"content": "SB_kFW_content",
			"failure": "SB_kFW_failure",
			"frame": "SB_kFW_frame",
			"limit": "SB_kFW_limit",
			"placeholder": "SB_kFW_placeholder",
			"restore": "SB_kFW_restore",
			"restoreLabel": "SB_kFW_restoreLabel",
			"restoreTitle": "SB_kFW_restoreTitle",
			"restoreUrl": "SB_kFW_restoreUrl",
			"root": "SB_kFW_root",
			"sandboxOff": "SB_kFW_sandboxOff",
			"sandboxWarning": "SB_kFW_sandboxWarning",
			"start": "SB_kFW_start",
			"titleIcon": "SB_kFW_titleIcon",
			"tool": "SB_kFW_tool",
			"toolbar": "SB_kFW_toolbar",
			"viewport": "SB_kFW_viewport",
			"webview": "SB_kFW_webview"
		};
		//#endregion
		//#region lib/types/client/view/BrowserBody.js
		/** Common browser chrome; a presentation adapter attaches the page inside its content container. */
		const EMPTY_FRAME = emptyBrowserFrame();
		function SandboxPolicyIcon({ sandboxed }) {
			return (0, react_jsx_runtime.jsxs)("svg", {
				width: "15",
				height: "15",
				viewBox: "0 0 16 16",
				fill: "none",
				"aria-hidden": true,
				children: [(0, react_jsx_runtime.jsx)("path", {
					d: _deepseek_ai_dsh_client_ui_primitives.SHIELD_OUTLINE_PATH,
					stroke: "currentColor",
					strokeWidth: _deepseek_ai_dsh_client_ui_primitives.ICON_REGULAR_STROKE,
					strokeLinejoin: "round"
				}), sandboxed ? (0, react_jsx_runtime.jsx)("path", {
					d: "M12.1654 5.7552L8.9447 9.41475C8.73044 9.65816 8.53628 9.8804 8.35774 10.0423C8.1713 10.2114 7.94235 10.3717 7.64016 10.4254C7.48207 10.4535 7.32 10.4552 7.16151 10.4294C6.85843 10.3801 6.62728 10.2223 6.43836 10.0559C6.25752 9.89653 6.06037 9.67732 5.84264 9.43705L4.72925 8.20897L5.63557 7.38707L6.74897 8.61594C6.98603 8.87755 7.12974 9.03533 7.24673 9.13839C7.31033 9.19443 7.34485 9.21476 7.35823 9.22122C7.38068 9.22484 7.40352 9.22515 7.42593 9.22122C7.40522 9.22502 7.42893 9.23294 7.53583 9.136C7.65132 9.03126 7.79316 8.87139 8.02643 8.60638L11.2479 4.94763L12.1654 5.7552Z",
					fill: "currentColor"
				}) : (0, react_jsx_runtime.jsx)("path", {
					d: "M10.6074 4.40278L8.00975 6.99973L10.6074 9.59739L9.59736 10.6074L6.9997 8.00978L4.40274 10.6074L3.3927 9.59739L5.98966 6.99973L3.3927 4.40278L4.40274 3.39273L6.9997 5.98969L9.59736 3.39273L10.6074 4.40278Z",
					fill: "currentColor",
					transform: "translate(1.2 0.8)"
				})]
			});
		}
		function useBrowserDraft(url, revision) {
			const [edit, setEdit] = (0, react.useState)();
			return [edit?.revision === revision ? edit.value : url ?? "", (value) => {
				setEdit({
					revision,
					value
				});
			}];
		}
		/** Render provider-neutral navigation state and optional controls. */
		function BrowserBody(props) {
			const { mount, loadUrl, restore, goBack, goForward, reload, setSandbox, useBrowserState, useStore, useTabInfo, t } = props;
			const { tab } = useTabInfo();
			(0, react.useEffect)(() => tab.actions.bindCommands({ refresh: () => {
				reload(tab.id);
			} }), [
				tab.actions,
				tab.id,
				reload
			]);
			const initial = (0, react.useRef)(useStore((state) => state.byTab[tab.id]));
			const initialUrl = (0, react.useRef)(tab.navigation.params?.url);
			const viewportId = (0, react.useId)();
			const [mountEpoch, setMountEpoch] = (0, react.useState)(0);
			const state = useBrowserState(tab.id);
			const frame = state?.frame ?? EMPTY_FRAME;
			const restoreTarget = state === void 0 ? currentBrowserTarget(initial.current) : state.restoreTarget;
			const target = frame.target ?? restoreTarget;
			const [draft, setDraft] = useBrowserDraft(target?.url ?? initialUrl.current, state?.addressRevision ?? 0);
			(0, react.useLayoutEffect)(() => {
				const hide = mount({
					tabId: tab.id,
					signal: tab.signal,
					viewportId,
					applicationOrigin: window.location.origin,
					initial: initial.current,
					initialUrl: initialUrl.current,
					openTab: (url) => {
						tab.actions.openTab("browser", {
							params: { url },
							revealIfOpened: false
						});
					}
				});
				setMountEpoch((value) => value + 1);
				return hide;
			}, [
				mount,
				tab.id,
				tab.signal,
				tab.actions,
				viewportId,
				props.actions
			]);
			const unknown = frame.address === "unknown";
			const externalUrl = unknown ? void 0 : target?.url;
			const sandboxed = frame.sandboxEnabled;
			const failure = state?.addressFailure;
			const error = frame.error;
			const submit = (event) => {
				event.preventDefault();
				loadUrl(tab.id, draft);
			};
			const tip = (label, disabled, children, shortcutKeys) => (0, react_jsx_runtime.jsx)(_deepseek_ai_dsh_client_ui_primitives.Tooltip, { label, shortcutKeys, side: "bottom", delayMs: 500, portal: true, disabled, children });
			return (0, react_jsx_runtime.jsxs)("div", {
				className: Browser_module_css_default.root,
				children: [
					(0, react_jsx_runtime.jsxs)("form", {
						className: Browser_module_css_default.toolbar,
						onSubmit: submit,
						children: [
							tip(t("back"), !frame.canGoBack, (0, react_jsx_runtime.jsx)("button", {
								type: "button", className: Browser_module_css_default.tool, "aria-label": t("back"), disabled: !frame.canGoBack,
								onClick: () => { goBack(tab.id); },
								children: (0, react_jsx_runtime.jsx)(_deepseek_ai_dsh_client_ui_primitives.IconChevronLeftOutlineRegular, {})
							})),
							tip(t("forward"), !frame.canGoForward, (0, react_jsx_runtime.jsx)("button", {
								type: "button", className: Browser_module_css_default.tool, "aria-label": t("forward"), disabled: !frame.canGoForward,
								onClick: () => { goForward(tab.id); },
								children: (0, react_jsx_runtime.jsx)(_deepseek_ai_dsh_client_ui_primitives.IconChevronRightOutlineRegular, {})
							})),
							tip(t("reload"), target === void 0 || mountEpoch === 0, (0, react_jsx_runtime.jsx)("button", {
								type: "button", className: Browser_module_css_default.tool, "aria-label": t("reload"), "aria-keyshortcuts": tab.refreshShortcut?.aria, disabled: target === void 0 || mountEpoch === 0,
								onClick: () => { reload(tab.id); },
								children: (0, react_jsx_runtime.jsx)(_deepseek_ai_dsh_client_ui_primitives.IconRefreshOutlineRegular, {})
							}), tab.refreshShortcut?.keys),
							(0, react_jsx_runtime.jsxs)("div", {
								className: Browser_module_css_default.addressBox,
								children: [
									(0, react_jsx_runtime.jsx)("input", {
										className: [Browser_module_css_default.address, unknown ? Browser_module_css_default.addressUnknown : ""].join(" "),
										value: draft, "aria-label": t("address.placeholder"), placeholder: t("address.placeholder"), spellCheck: false,
										onChange: (event) => { setDraft(event.currentTarget.value); }
									}),
									unknown && (0, react_jsx_runtime.jsx)("span", { className: Browser_module_css_default.addressChanged, children: t("address.changed") }),
									tip(t("go"), false, (0, react_jsx_runtime.jsx)("button", {
										type: "submit", className: [Browser_module_css_default.tool, Browser_module_css_default.addressGo].join(" "), "aria-label": t("go"),
										children: (0, react_jsx_runtime.jsx)(_deepseek_ai_dsh_client_ui_primitives.IconLinkOutlineRegular, {})
									}))
								]
							}),
							tip(t("external"), externalUrl === void 0, (0, react_jsx_runtime.jsx)("button", {
								type: "button", className: Browser_module_css_default.tool, "aria-label": t("external"), disabled: externalUrl === void 0,
								onClick: externalUrl === void 0 ? void 0 : () => { window.open(externalUrl, "_blank", "noopener,noreferrer"); },
								children: (0, react_jsx_runtime.jsx)(_deepseek_ai_dsh_client_ui_primitives.IconRightUpOutlineRegular, { size: 14 })
							})),
							sandboxed !== void 0 && tip(t(sandboxed ? "sandbox.disable" : "sandbox.enable"), false, (0, react_jsx_runtime.jsx)("button", {
								type: "button", className: [Browser_module_css_default.tool, sandboxed ? "" : Browser_module_css_default.sandboxOff].join(" "),
								"aria-label": t(sandboxed ? "sandbox.disable" : "sandbox.enable"), "aria-pressed": !sandboxed,
								onClick: () => { setSandbox(tab.id, !sandboxed); },
								children: (0, react_jsx_runtime.jsx)(SandboxPolicyIcon, { sandboxed })
							}))
						]
					}),
					sandboxed === false && (0, react_jsx_runtime.jsx)("div", {
						className: Browser_module_css_default.sandboxWarning,
						role: "status",
						children: t("sandbox.warning")
					}),
					error !== void 0 && (0, react_jsx_runtime.jsx)("div", {
						className: Browser_module_css_default.failure,
						role: "status",
						children: error.code !== void 0 && error.description !== void 0 ? t("load.failed.detail", {
							code: String(error.code),
							description: error.description
						}) : t("load.failed")
					}),
					failure !== void 0 && (0, react_jsx_runtime.jsx)("div", {
						className: Browser_module_css_default.failure,
						role: "alert",
						children: t(`error.${failure}`)
					}),
					props.partnerAuthQueue && kodeBrowserPage.renderPartnerAuthQueue(react, _deepseek_ai_dsh_client_ui_primitives, props.partnerAuthQueue, props.sessionId),
					(0, react_jsx_runtime.jsxs)("div", {
						className: Browser_module_css_default.content,
						"aria-busy": frame.loading,
						children: [
							(0, react_jsx_runtime.jsx)("div", {
								id: viewportId,
								className: Browser_module_css_default.viewport,
								"aria-label": t("type.label")
							}),
							restoreTarget !== void 0 && (0, react_jsx_runtime.jsxs)("section", {
								className: Browser_module_css_default.restore,
								"aria-label": t("restore.previous"),
								children: [
									(0, react_jsx_runtime.jsx)("p", {
										className: Browser_module_css_default.restoreLabel,
										children: t("restore.previous")
									}),
									(0, react_jsx_runtime.jsx)("p", {
										className: Browser_module_css_default.restoreTitle,
										children: restoreTarget.title
									}),
									(0, react_jsx_runtime.jsx)("p", {
										className: Browser_module_css_default.restoreUrl,
										children: restoreTarget.url
									}),
									(0, react_jsx_runtime.jsx)(_deepseek_ai_dsh_client_ui_primitives.Button, {
										variant: "primary",
										size: "sm",
										disabled: mountEpoch === 0,
										onClick: () => {
											restore(tab.id);
										},
										children: t("restore.action")
									})
								]
							}),
							restoreTarget === void 0 && (target === void 0 || frame.loading) && error === void 0 && (0, react_jsx_runtime.jsx)("div", {
								className: Browser_module_css_default.placeholder,
								children: (0, react_jsx_runtime.jsx)("div", {
									className: Browser_module_css_default.start,
									children: t(target === void 0 ? "start" : "loading")
								})
							})
						]
					}),
					unknown && (0, react_jsx_runtime.jsx)("p", {
						className: Browser_module_css_default.limit,
						children: t("address.unknown")
					})
				]
			});
		}
		//#endregion
		//#region lib/types/client/view/BrowserTitle.js
		/** Browser icon and current host name. */
		function BrowserTitle({ useTabInfo, useStore }) {
			const { tab } = useTabInfo();
			const entry = useStore((state) => currentBrowserTarget(state.byTab[tab.id]));
			return (0, react_jsx_runtime.jsxs)(react_jsx_runtime.Fragment, { children: [(0, react_jsx_runtime.jsx)(_deepseek_ai_dsh_client_ui_primitives.IconGlobeOutlineRegular, { className: Browser_module_css_default.titleIcon }), entry?.title ?? tab.title] });
		}
		/**
		* Parse one address-bar value into the fixed protocol allowlist.
		* @param input - user or typed-open input.
		* @param applicationOrigin - current DSH document origin, blocked for HTTPS.
		* @returns a canonical target or the refusal reason.
		*/
		function parseBrowserAddress(input, applicationOrigin) {
			const trimmed = input.trim();
			if (trimmed === "") return {
				ok: false,
				reason: "empty"
			};
			if (trimmed.length > 16384) return {
				ok: false,
				reason: "invalid"
			};
			const candidate = /^[A-Za-z][A-Za-z\d+.-]*:(?!\d+(?:[/?#]|$))/u.test(trimmed) ? trimmed : `https://${trimmed}`;
			let url;
			try {
				url = new URL(candidate);
			} catch {
				return {
					ok: false,
					reason: "invalid"
				};
			}
			if (url.username !== "" || url.password !== "") return {
				ok: false,
				reason: "credentials"
			};
			if (url.protocol === "https:" || url.protocol === "http:") {
				if (applicationOrigin !== void 0 && applicationOrigin !== "null") try {
					if (url.origin === new URL(applicationOrigin).origin) return {
						ok: false,
						reason: "application-origin"
					};
				} catch {}
				return {
					ok: true,
					target: {
						kind: url.protocol === "https:" ? "https" : "http",
						url: url.href,
						title: url.hostname
					}
				};
			}
			return {
				ok: false,
				reason: "protocol"
			};
		}
		//#endregion
		//#region lib/types/client/browser/BrowserController.js
		/** Carrier-independent tab commands and renderer-facing state. */
		/** Owns input validation and page lifetime without inspecting the carrier type. */
		var BrowserController = class {
			options;
			page;
			store;
			unsubscribe;
			actions;
			checkpoint;
			started = false;
			disposed = false;
			disposal;
			abort = () => {
				this.dispose();
			};
			/** @param options - identity, persistence, page factory and source-tab navigation. */
			constructor(options) {
				this.options = options;
				this.actions = options.actions;
				this.checkpoint = options.initial;
				this.page = options.createPage({ tabId: options.tabId, signal: options.signal,
					initial: options.initial,
					persist: (state) => {
						if (this.disposed) return;
						this.checkpoint = state;
						this.actions.replace(options.tabId, state);
					},
					openRequested: (value) => {
						if (this.disposed) return;
						const result = parseBrowserAddress(value, options.applicationOrigin);
						if (!result.ok) {
							this.addressFailed(result.reason);
							return;
						}
						options.openTab(result.target.url);
					}
				});
				this.store = (0, _deepseek_ai_dsh_client_store.createSnapshotStore)({
					frame: this.page.frame.getSnapshot(),
					restoreTarget: currentBrowserTarget(this.checkpoint),
					addressFailure: void 0,
					addressRevision: 0
				});
				this.unsubscribe = this.page.frame.subscribe(() => {
					if (this.disposed) return;
					const current = this.store.getSnapshot();
					const frame = this.page.frame.getSnapshot();
					const changed = frame.target?.url !== current.frame.target?.url;
					this.store.set({
						frame,
						restoreTarget: frame.target === void 0 ? currentBrowserTarget(this.checkpoint) : void 0,
						addressFailure: changed ? void 0 : current.addressFailure,
						addressRevision: current.addressRevision + Number(changed)
					});
				});
				options.signal.addEventListener("abort", this.abort, { once: true });
			}
			/** @returns immutable state for the common toolbar. */
			getSnapshot = () => this.store.getSnapshot();
			/** @param listener - state invalidation. @returns unsubscribe callback. */
			subscribe = (listener) => this.store.subscribe(listener);
			/**
			* Attach the page without transferring ownership of its tab occurrence.
			* @param viewportId - mounted content container.
			* @returns physical attachment cleanup only.
			*/
			mount(viewportId) {
				this.publishSaved();
				return this.page.presentation.mount(viewportId);
			}
			/**
			* Consume initial navigation once; a saved checkpoint alone never starts a page.
			* @param initialUrl - explicit typed-open address, or absence.
			*/
			start(initialUrl) {
				if (this.started || this.disposed) return;
				this.started = true;
				if (initialUrl !== void 0) this.loadUrl(initialUrl);
			}
			/** Load the saved address only after an explicit restore action. */
			restore() {
				const target = this.store.getSnapshot().restoreTarget;
				if (target !== void 0) this.loadUrl(target.url);
			}
			/**
			* Validate an address before navigation, publishing invalid input for correction.
			* @param value - address-bar or typed-open input.
			*/
			loadUrl(value) {
				if (this.disposed) return;
				const parsed = parseBrowserAddress(value, this.options.applicationOrigin);
				if (!parsed.ok) {
					this.addressFailed(parsed.reason);
					return;
				}
				this.command(() => {
					this.page.frame.loadUrl(parsed.target);
				});
			}
			/** Delegate Back to the page's navigation provider. */
			goBack() {
				this.command(() => {
					this.page.frame.goBack();
				});
			}
			/** Delegate Forward to the page's navigation provider. */
			goForward() {
				this.command(() => {
					this.page.frame.goForward();
				});
			}
			/** Restore a saved address, or reload the already requested page. */
			reload() {
				if (this.store.getSnapshot().restoreTarget !== void 0) this.restore();
				else this.command(() => {
					this.page.frame.reload();
				});
			}
			/**
			* Apply the optional embedding-sandbox control; unsupported providers remain unchanged.
			* @param enabled - whether to enforce the provider's embedding sandbox.
			*/
			setSandbox(enabled) {
				const sandbox = this.page.frame.sandbox;
				if (sandbox !== void 0) this.command(() => {
					sandbox.setEnabled(enabled);
				});
			}
			/**
			* Redirect future checkpoint writes to a replacement Session binding.
			* @param actions - replacement persistence writer.
			*/
			rebind(actions) {
				this.actions = actions;
			}
			/**
			* Release the page and detach occurrence and state listeners.
			* @returns after page teardown; repeated callers join the same disposal.
			*/
			dispose() {
				if (this.disposal !== void 0) return this.disposal;
				this.disposed = true;
				this.options.signal.removeEventListener("abort", this.abort);
				this.unsubscribe();
				this.disposal = this.page.frame.dispose();
				return this.disposal;
			}
			publishSaved() {
				if (this.checkpoint !== void 0) this.actions.replace(this.options.tabId, this.checkpoint);
			}
			addressFailed(reason) {
				this.store.set({
					...this.store.getSnapshot(),
					addressFailure: reason
				});
			}
			command(run) {
				if (this.disposed) return;
				const current = this.store.getSnapshot();
				this.store.set({
					...current,
					addressFailure: void 0,
					addressRevision: current.addressRevision + 1
				});
				run();
			}
		};
		/**
		* Own tab-occurrence controllers behind Session-scoped callbacks.
		* @param actions - persisted view-state writer.
		* @param createPage - composition-selected provider.
		* @param isTabOpen - authoritative layout membership, independent of mounted bodies and plugin lifetime.
		* @returns tab callbacks.
		*/
		function createBrowserControllers(actions, createPage, isTabOpen) {
			let currentActions = actions;
			const controllers = /* @__PURE__ */ new Map();
			const controller = (id) => controllers.get(id)?.controller;
			return {
				keyedHooks: { browserState: (key) => controller(key) },
				mount(request) {
					const { tabId, signal } = request;
					if (signal.aborted) return () => {};
					let held = controllers.get(tabId);
					if (held?.signal !== signal) {
						if (held !== void 0) {
							held.signal.removeEventListener("abort", held.forget);
							held.controller.dispose();
						}
						const created = new BrowserController({
							...request,
							actions: currentActions,
							createPage
						});
						const forget = () => {
							controllers.delete(tabId);
							if (!isTabOpen(tabId)) currentActions.forget(tabId);
						};
						held = {
							signal,
							controller: created,
							forget
						};
						controllers.set(tabId, held);
						signal.addEventListener("abort", forget, { once: true });
					}
					const hide = held.controller.mount(request.viewportId);
					held.controller.start(request.initialUrl);
					return hide;
				},
				dispose: async () => {
					const pending = [...controllers.values()].map(({ signal, controller, forget }) => {
						signal.removeEventListener("abort", forget);
						return controller.dispose();
					});
					controllers.clear();
					await Promise.all(pending);
				},
				rebind: (actions) => {
					currentActions = actions;
					for (const { controller } of controllers.values()) controller.rebind(actions);
				},
				loadUrl: (id, value) => {
					controller(id)?.loadUrl(value);
				},
				restore: (id) => {
					controller(id)?.restore();
				},
				goBack: (id) => {
					controller(id)?.goBack();
				},
				goForward: (id) => {
					controller(id)?.goForward();
				},
				reload: (id) => {
					controller(id)?.reload();
				},
				setSandbox: (id, enabled) => {
					controller(id)?.setSandbox(enabled);
				}
			};
		}
		/**
		* Owns the application-known URL history and the iframe observation state machine.
		* The first load for a request keeps its URL authoritative; another load marks it unknown.
		*/
		var BrowserNavigation = class BrowserNavigation {
			value;
			/**
			* @param initial - persisted state restored for this tab, or a fresh empty state.
			*/
			constructor(initial = BrowserNavigation.empty()) {
				this.value = initial;
			}
			/**
			* Create state before a tab has a controlled navigation target.
			* @returns empty serializable state.
			*/
			static empty() {
				return {
					entries: [],
					index: -1,
					request: void 0,
					navigation: { status: "empty" },
					failure: void 0
				};
			}
			/**
			* Read the selected application-history entry.
			* @param state - serializable tab state.
			* @returns the current target, if any.
			*/
			static current(state) {
				return state === void 0 || state.index < 0 ? void 0 : state.entries[state.index];
			}
			/**
			* Test whether the Web carrier can use the preceding application-history entry.
			* @param state - serializable tab state.
			* @returns whether Back is available.
			*/
			static canGoBack(state) {
				return state.navigation.status !== "unknown" && state.index > 0;
			}
			/**
			* Test whether the Web carrier can use the following application-history entry.
			* @param state - serializable tab state.
			* @returns whether Forward is available.
			*/
			static canGoForward(state) {
				return state.navigation.status !== "unknown" && state.index >= 0 && state.index < state.entries.length - 1;
			}
			/** Current immutable serializable state. */
			get snapshot() {
				return this.value;
			}
			/** Whether the Web iframe can safely use the application-owned Back entry. */
			get canGoBack() {
				return BrowserNavigation.canGoBack(this.value);
			}
			/** Whether the Web iframe can safely use the application-owned Forward entry. */
			get canGoForward() {
				return BrowserNavigation.canGoForward(this.value);
			}
			/**
			* Add a controlled target and discard its stale forward branch.
			* @param target - validated canonical target.
			* @returns the new load request.
			*/
			navigate(target) {
				const entries = [...this.value.entries.slice(0, this.value.index + 1), target];
				if (entries.length > 100) entries.splice(0, entries.length - 100);
				return this.request(target, {
					...this.value,
					entries,
					index: entries.length - 1
				});
			}
			/**
			* Select the preceding application-known target.
			* @returns a new load request, or undefined when unavailable.
			*/
			back() {
				if (!this.canGoBack) return void 0;
				const index = this.value.index - 1;
				const target = this.value.entries[index];
				return this.request(target, {
					...this.value,
					index
				});
			}
			/**
			* Select the following application-known target.
			* @returns a new load request, or undefined when unavailable.
			*/
			forward() {
				if (!this.canGoForward) return void 0;
				const index = this.value.index + 1;
				const target = this.value.entries[index];
				return this.request(target, {
					...this.value,
					index
				});
			}
			/**
			* Start another load of the last application-known target.
			* @returns a new load request, or undefined before the first target.
			*/
			reload() {
				const target = BrowserNavigation.current(this.value);
				return target === void 0 ? void 0 : this.request(target, this.value);
			}
			/**
			* Record a frame load for its captured revision.
			* @param revision - revision bound to the rendered frame.
			*/
			frameLoaded(revision) {
				const navigation = this.value.navigation;
				if (navigation.status === "empty" || navigation.revision !== revision) return;
				if (navigation.status === "loading") this.value = {
					...this.value,
					navigation: {
						status: "known",
						revision
					}
				};
				else if (navigation.status === "known") this.value = {
					...this.value,
					navigation: {
						status: "unknown",
						revision
					}
				};
			}
			request(target, basis) {
				const request = {
					revision: (this.value.request?.revision ?? 0) + 1,
					target
				};
				this.value = {
					...basis,
					request,
					navigation: {
						status: "loading",
						revision: request.revision
					},
					failure: void 0
				};
				return request;
			}
		};
		//#endregion
		//#region lib/types/client/browser/IframeImpl.js
		/** Iframe navigation provider with bounded application-known history. */
		/** Owns iframe navigation; the view reports loads without reading cross-origin content. */
		var IframeImpl = class {
			options;
			presentation;
			sandbox = { setEnabled: (enabled) => {
				this.setSandbox(enabled);
			} };
			navigation;
			store;
			sandboxed = true;
			error;
			disposed = false;
			disposal;
			/** @param options - initial checkpoint and persistence writer. @param presentation - iframe DOM adapter. */
			constructor(options, presentation) {
				this.options = options;
				this.presentation = presentation;
				this.navigation = new BrowserNavigation(options.initial);
				this.store = (0, _deepseek_ai_dsh_client_store.createSnapshotStore)({
					...emptyBrowserFrame(),
					sandboxEnabled: this.sandboxed
				});
			}
			/**
			* Record a controlled load or a later navigation to an unreadable address.
			* @param revision - document generation whose iframe emitted load.
			*/
			handleLoaded(revision) {
				if (this.disposed) return;
				this.navigation.frameLoaded(revision);
				this.publish();
			}
			/**
			* Publish a failure only for the current document generation.
			* @param revision - document generation whose iframe reported failure.
			*/
			handleLoadFailed(revision) {
				if (this.disposed || this.navigation.snapshot.request?.revision !== revision) return;
				this.error = {
					code: void 0,
					description: void 0
				};
				this.publish();
			}
			/** @returns immutable navigation state. */
			getSnapshot = () => this.store.getSnapshot();
			/** @param listener - state invalidation. @returns unsubscribe callback. */
			subscribe = (listener) => this.store.subscribe(listener);
			/** @param target - validated address; submitting the current address reloads it. */
			loadUrl(target) {
				if (this.disposed) return;
				const request = BrowserNavigation.current(this.navigation.snapshot)?.url === target.url ? this.navigation.reload() : this.navigation.navigate(target);
				this.load(request);
			}
			/** Move through application-known history while the iframe address remains known. */
			goBack() {
				if (!this.disposed) this.load(this.navigation.back());
			}
			/** Move through application-known history while the iframe address remains known. */
			goForward() {
				if (!this.disposed) this.load(this.navigation.forward());
			}
			/** Reload the last application-known address. */
			reload() {
				if (!this.disposed) this.load(this.navigation.reload());
			}
			/** @returns after the presentation has been removed; repeated calls join disposal. */
			dispose() {
				if (this.disposal !== void 0) return this.disposal;
				this.disposed = true;
				this.presentation.dispose();
				this.disposal = Promise.resolve();
				return this.disposal;
			}
			setSandbox(enabled) {
				if (this.disposed || enabled === this.sandboxed) return;
				this.sandboxed = enabled;
				if (this.store.getSnapshot().target === void 0) {
					this.store.set({
						...this.store.getSnapshot(),
						sandboxEnabled: enabled
					});
					return;
				}
				this.load(this.navigation.reload());
			}
			load(request) {
				if (request === void 0) return;
				this.error = void 0;
				this.publish();
				this.presentation.show({
					target: request.target,
					revision: request.revision,
					sandboxed: this.sandboxed
				});
			}
			snapshot() {
				const state = this.navigation.snapshot;
				const target = BrowserNavigation.current(state);
				return {
					target,
					address: target === void 0 ? "empty" : state.navigation.status === "unknown" ? "unknown" : "requested",
					loading: state.navigation.status === "loading" && this.error === void 0,
					canGoBack: this.navigation.canGoBack,
					canGoForward: this.navigation.canGoForward,
					error: this.error,
					sandboxEnabled: this.sandboxed
				};
			}
			publish() {
				this.store.set(this.snapshot());
				this.options.persist(this.navigation.snapshot);
			}
		};
		//#endregion
		//#region lib/types/client/view/IframePresentation.js
		/** Fixed iframe policy; top navigation and downloads are not granted directly. */
		const WEB_BROWSER_SANDBOX = "allow-scripts allow-forms allow-same-origin allow-popups allow-popups-to-escape-sandbox";
		/** Owns the iframe element; navigation and history remain in IframeImpl. */
		var IframePresentation = class {
			events;
			host;
			element;
			document;
			rendered = false;
			/** @param events - provider-owned load and remount callbacks. */
			constructor(events) {
				this.events = events;
			}
			/** @param viewportId - mounted placeholder. @returns removes only the iframe presentation. */
			mount(viewportId) {
				const host = document.getElementById(viewportId);
				if (host === null) throw new Error("iframe presentation: viewport is not mounted");
				this.element?.remove();
				this.element = void 0;
				this.host = host;
				if (this.rendered) this.events.remounted();
				else this.render();
				return () => {
					if (this.host !== host) return;
					this.element?.remove();
					this.element = void 0;
					this.host = void 0;
				};
			}
			/**
			* Retain the prepared document and render it when a container is mounted.
			* @param value - prepared document and event generation.
			*/
			show(value) {
				this.document = value;
				this.render();
			}
			/** Remove the owned DOM and retained presentation data. */
			dispose() {
				this.element?.remove();
				this.element = void 0;
				this.host = void 0;
				this.document = void 0;
			}
			render() {
				const current = this.document;
				const host = this.host;
				if (current === void 0 || host === void 0) return;
				this.element?.remove();
				const element = document.createElement("iframe");
				element.className = Browser_module_css_default.frame;
				element.src = current.target.url;
				element.title = current.target.title;
				element.referrerPolicy = "no-referrer";
				element.dataset.sidebarBrowserFrame = "iframe";
				if (current.sandboxed) element.setAttribute("sandbox", WEB_BROWSER_SANDBOX);
				element.addEventListener("load", () => {
					if (this.element === element) this.events.loaded(current.revision);
				});
				element.addEventListener("error", () => {
					if (this.element === element) this.events.failed(current.revision);
				});
				this.element = element;
				this.rendered = true;
				host.append(element);
			}
		};
		//#endregion
		//#region lib/types/client/pages.js
		/**
		* Assemble an idle iframe provider and its DOM presentation.
		* @param options - saved navigation and callbacks.
		* @returns the Web page's navigation and presentation objects.
		*/
		function createIframePage(options) {
			const presentation = new IframePresentation({
				loaded: (revision) => {
					frame.handleLoaded(revision);
				},
				failed: (revision) => {
					frame.handleLoadFailed(revision);
				},
				remounted: () => {
					frame.reload();
				}
			});
			const frame = new IframeImpl(options, presentation);
			return {
				frame,
				presentation
			};
		}
		//#endregion
		//#region lib/types/client/electron/ElectronWebViewImpl.js
		/** Electron navigation and guest lifetime, independent from DOM placement. */
		/** Owns native history and translates Electron observations into common frame state. */
		var ElectronWebViewImpl = class {
			options;
			bridge;
			workspace;
			presentation;
			store;
			lifetime = new AbortController();
			guestLifetime;
			element;
			lease;
			workspaceKey;
			initializing;
			ready = false;
			pending;
			revision = 0;
			firstDocument = true;
			checkpoint;
			disposal;
			attachment;
			releases = /* @__PURE__ */ new Set();
			/**
			* @param options - saved address, persistence and source-tab opening callback.
			* @param bridge - main-process guest operations.
			* @param workspace - resolves the storage account once for this frame lifetime.
			* @param presentation - tag and Sidebar placement adapter.
			*/
			constructor(options, bridge, workspace, presentation) {
				this.options = options;
				this.bridge = bridge;
				this.workspace = workspace;
				this.presentation = presentation;
				this.checkpoint = currentBrowserTarget(options.initial);
				this.store = (0, _deepseek_ai_dsh_client_store.createSnapshotStore)(emptyBrowserFrame());
			}
			/** @returns immutable carrier-neutral navigation state. */
			getSnapshot = () => this.store.getSnapshot();
			/** @param listener - state invalidation. @returns unsubscribe callback. */
			subscribe = (listener) => this.store.subscribe(listener);
			/** A physical mount may recreate a lost guest; ordinary Sidebar hiding never calls this. */
			attach() {
				if (this.lifetime.signal.aborted) return;
				this.attachment = new AbortController();
				this.pending ??= this.store.getSnapshot().target;
				if (this.pending !== void 0) {
					this.store.set({
						...this.store.getSnapshot(),
						address: "requested",
						loading: true,
						canGoBack: false,
						canGoForward: false,
						error: void 0
					});
					this.initialize();
				}
			}
			/** Invalidate pending attachment before the containing DOM is removed. */
			detach() {
				this.attachment?.abort();
				this.attachment = void 0;
				this.pending = this.store.getSnapshot().target;
				this.dropGuest();
			}
			/** @param target - validated address, loaded without replacing the guest. */
			loadUrl(target) {
				if (this.lifetime.signal.aborted) return;
				const current = this.store.getSnapshot();
				if (this.ready && current.address === "observed" && current.target?.url === target.url) {
					this.reload();
					return;
				}
				this.revision++;
				this.pending = target;
				this.store.set({
					...current,
					target,
					address: "requested",
					loading: true,
					error: void 0
				});
				this.persist(target);
				if (this.ready) this.loadPending();
				else this.initialize();
			}
			/** Move backward through Chromium history. */
			goBack() {
				if (this.store.getSnapshot().canGoBack) this.navigate("goBack");
			}
			/** Move forward through Chromium history. */
			goForward() {
				if (this.store.getSnapshot().canGoForward) this.navigate("goForward");
			}
			/** Reload the actual current page, or retry failed guest creation. */
			reload() {
				const current = this.store.getSnapshot();
				if (this.lifetime.signal.aborted || current.target === void 0) return;
				if (!this.ready || current.error !== void 0) {
					this.revision++;
					this.pending = current.target;
					this.store.set({
						...current,
						loading: true,
						error: void 0
					});
					if (this.ready) this.loadPending();
					else this.initialize();
				} else this.navigate("reload");
			}
			/** @returns after pending initialization and the owned guest have been released. */
			dispose() {
				if (this.disposal !== void 0) return this.disposal;
				this.lifetime.abort();
				this.pending = void 0;
				this.disposal = Promise.all([this.dropGuest(), this.initializing]).then(() => Promise.all(this.releases)).then(() => {});
				this.presentation.dispose();
				return this.disposal;
			}
			navigate(command) {
				if (this.lifetime.signal.aborted || !this.ready || this.element === void 0) return;
				this.revision++;
				this.pending = void 0;
				this.store.set({
					...this.store.getSnapshot(),
					loading: true,
					error: void 0
				});
				try {
					this.element[command]();
				} catch (error) {
					this.commandFailed(error);
				}
			}
			initialize() {
				const attachment = this.attachment;
				if (attachment === void 0 || this.initializing !== void 0 || this.element !== void 0 || this.lifetime.signal.aborted) return;
				const signal = AbortSignal.any([this.lifetime.signal, attachment.signal]);
				this.initializing = this.createGuest(signal).catch(async (error) => {
					await this.dropGuest();
					if (!signal.aborted) this.commandFailed(error);
				}).finally(() => {
					this.initializing = void 0;
					if (this.attachment !== attachment && this.pending !== void 0) this.initialize();
				});
			}
			async createGuest(attachmentSignal) {
				this.workspaceKey ??= await this.workspace(attachmentSignal);
				if (attachmentSignal.aborted) return;
				const reservation = await this.bridge.acquire(this.workspaceKey);
				if (attachmentSignal.aborted) {
					await this.release(reservation.lease);
					return;
				}
				this.lease = reservation.lease;
				this.guestLifetime = new AbortController();
				const signal = AbortSignal.any([attachmentSignal, this.guestLifetime.signal]);
				const element = this.presentation.createElement(reservation);
				this.element = element;
				const unsubscribeOpen = this.bridge.onOpenRequested(reservation.lease, (url) => {
					if (this.element === element && !signal.aborted) this.options.openRequested(url);
				});
				signal.addEventListener("abort", unsubscribeOpen, { once: true });
				element.addEventListener("dom-ready", () => {
					this.ready = true;
					this.observe(this.store.getSnapshot().address !== "requested");
					this.loadPending();
				}, { signal });
				element.addEventListener("did-navigate", () => {
					this.observe(true);
				}, { signal });
				element.addEventListener("did-navigate-in-page", (event) => {
					if (event.isMainFrame) this.observe(true);
				}, { signal });
				element.addEventListener("did-start-navigation", (event) => {
					if (event.isMainFrame) this.store.set({
						...this.store.getSnapshot(),
						loading: true,
						error: void 0
					});
				}, { signal });
				for (const name of [
					"did-start-loading",
					"did-stop-loading",
					"page-title-updated"
				]) element.addEventListener(name, () => {
					this.observe(name === "page-title-updated" && this.store.getSnapshot().address === "observed");
				}, { signal });
				element.addEventListener("did-fail-load", (event) => {
					const failure = event;
					if (failure.isMainFrame && failure.errorCode !== -3) this.failed({
						code: failure.errorCode,
						description: failure.errorDescription
					});
				}, { signal });
				for (const name of ["render-process-gone", "destroyed"]) element.addEventListener(name, () => {
					this.dropGuest();
					this.failed();
				}, { signal });
				this.presentation.present(element);
			}
			loadPending() {
				const target = this.pending;
				const element = this.element;
				if (!this.ready || target === void 0 || element === void 0) return;
				const revision = this.revision;
				this.pending = void 0;
				element.loadURL(target.url).catch((error) => {
					if (this.element !== element || this.lifetime.signal.aborted || this.revision !== revision) return;
					if (typeof error === "object" && error !== null && "code" in error && error.code === "ERR_ABORTED") return;
					if (this.store.getSnapshot().error === void 0) this.commandFailed(error);
				});
			}
			observe(committed) {
				if (!this.ready || this.element === void 0 || this.lifetime.signal.aborted) return;
				try {
					this.observeReady(this.element, committed);
				} catch (error) {
					this.commandFailed(error);
				}
			}
			observeReady(element, committed) {
				const current = this.store.getSnapshot();
				const parsed = committed ? parseBrowserAddress(element.getURL()) : void 0;
				if (parsed?.ok && this.firstDocument) {
					element.clearHistory();
					this.firstDocument = false;
				}
				let target = current.target;
				let address = current.address;
				if (parsed?.ok) {
					target = {
						...parsed.target,
						title: element.getTitle() || parsed.target.title
					};
					address = "observed";
					this.presentation.show(target.title);
				}
				const loading = current.error === void 0 && element.isLoading();
				const canGoBack = element.canGoBack();
				const canGoForward = element.canGoForward();
				if (target?.url !== current.target?.url || target?.title !== current.target?.title || address !== current.address || loading !== current.loading || canGoBack !== current.canGoBack || canGoForward !== current.canGoForward) this.store.set({
					...current,
					target,
					address,
					loading,
					canGoBack,
					canGoForward
				});
				if (parsed?.ok && target !== void 0) this.persist(target);
			}
			persist(target) {
				if (target.url === this.checkpoint?.url && target.title === this.checkpoint.title) return;
				this.checkpoint = target;
				this.options.persist(browserAddressCheckpoint(target, this.revision));
			}
			failed(error = {
				code: void 0,
				description: void 0
			}) {
				if (this.lifetime.signal.aborted) return;
				const current = this.store.getSnapshot();
				this.store.set({
					...current,
					loading: false,
					error,
					canGoBack: this.ready && current.canGoBack,
					canGoForward: this.ready && current.canGoForward
				});
			}
			commandFailed(error) {
				console.error("Desktop browser operation failed", error);
				this.failed();
			}
			dropGuest() {
				this.guestLifetime?.abort();
				this.guestLifetime = void 0;
				this.presentation.clear();
				this.element = void 0;
				this.ready = false;
				this.firstDocument = true;
				const lease = this.lease;
				this.lease = void 0;
				return lease === void 0 ? Promise.resolve() : this.release(lease);
			}
			release(lease) {
				const released = this.bridge.release(lease).catch((error) => {
					console.error("Desktop browser guest release failed", error);
				}).finally(() => {
					this.releases.delete(released);
				});
				this.releases.add(released);
				return released;
			}
		};
		//#endregion
		//#region lib/types/client/electron/ElectronWebviewPresentation.js
		/** Owns tag creation and attachment, without measuring or following another element. */
		var ElectronWebviewPresentation = class {
			events;
			element;
			host;
			constructor(events) {
				this.events = events;
			}
			/** @param viewportId - committed content container. @returns ends attachment and releases its guest. */
			mount(viewportId) {
				const host = document.getElementById(viewportId);
				if (host === null) throw new Error("Electron presentation: content container is not mounted");
				if (this.host !== void 0) this.events.unmounted();
				this.host = host;
				this.events.mounted();
				return () => {
					if (this.host !== host) return;
					this.events.unmounted();
					this.host = void 0;
				};
			}
			/**
			* Configure a detached webview for an approved guest reservation.
			* @param reservation - main-approved partition and bootstrap lease.
			* @returns a detached, configured webview.
			*/
			createElement(reservation) {
				const element = document.createElement("webview");
				element.className = Browser_module_css_default.webview;
				element.dataset.sidebarBrowserFrame = "webview";
				element.setAttribute("name", reservation.lease);
				element.setAttribute("partition", reservation.partition);
				element.setAttribute("allowpopups", "");
				element.setAttribute("src", "about:blank#" + reservation.lease);
				return element;
			}
			/**
			* Attach a prepared guest, removing any previous guest DOM from the container.
			* @param element - configured guest with its navigation listeners already installed.
			* @throws when no content container is mounted.
			*/
			present(element) {
				if (this.host === void 0) throw new Error("Electron presentation: cannot attach without a content container");
				this.clear();
				this.element = element;
				this.host.append(element);
			}
			/**
			* Set the guest element's accessible label.
			* @param title - observed document title.
			*/
			show(title) {
				this.element?.setAttribute("aria-label", title);
			}
			/** Destroy only the guest DOM; a replacement may use the same mounted container. */
			clear() {
				this.element?.remove();
				this.element = void 0;
			}
			/** Destroy the guest DOM and release its content container. */
			dispose() {
				this.clear();
				this.host = void 0;
			}
		};
		//#endregion
		//#region lib/types/client/electron/pages.js
		/**
		* Assemble an idle Electron provider; guest creation waits for mounting and navigation.
		* @param options - checkpoint and source-tab callbacks.
		* @param bridge - desktop-only transport.
		* @param workspace - storage account resolver.
		* @returns separate navigation and presentation faces.
		*/
		function createElectronPage(options, bridge, workspace) {
			const presentation = new ElectronWebviewPresentation({
				mounted: () => {
					frame.attach();
				},
				unmounted: () => {
					frame.detach();
				}
			});
			const frame = new ElectronWebViewImpl(options, bridge, workspace, presentation);
			return {
				frame,
				presentation
			};
		}
		//#endregion
		//#region lib/types/client/electron/workspace.js
		/**
		* Use the Workspace's canonical CWD, not its record id; ungrouped Sessions remain isolated.
		* @param source - authoritative Workspace membership.
		* @param sessionId - owning DSH Session.
		* @param signal - guest initialization lifetime.
		* @returns the storage account for this occurrence.
		*/
		async function browserWorkspace(source, sessionId, signal) {
			signal.throwIfAborted();
			if (source.getSnapshot().phase !== "ready") await new Promise((resolve, reject) => {
				const abort = () => {
					stop();
					const reason = signal.reason;
					reject(reason);
				};
				const stop = source.subscribe(() => {
					if (source.getSnapshot().phase !== "ready") return;
					stop();
					signal.removeEventListener("abort", abort);
					resolve();
				});
				signal.addEventListener("abort", abort, { once: true });
			});
			signal.throwIfAborted();
			const workspace = source.getSnapshot().items.find((item) => item.sessionIds.some((id) => id === sessionId));
			return workspace === void 0 ? `session:${sessionId}` : `cwd:${workspace.path}`;
		}
		//#endregion
		//#region lib/types/client/definition.js
		/** Browser tab kind. */
		const BROWSER_KIND = "browser";
		/** Browser implementation identity and keyed Slot dispatch key. */
		const BROWSER_ID = "@kode/dsh-browser";
		/** Build the Browser type with locale-live copy. */
		function browserDefinition(t) {
			return {
				id: BROWSER_ID,
				kind: BROWSER_KIND,
				multiple: true,
				priority: "builtin",
				title: () => t("type.label"),
				guide: [{
					id: "new",
					commandId: "browser.new",
					order: 30,
					title: () => t("guide.title"),
					description: () => t("guide.description"),
					icon: _deepseek_ai_dsh_client_ui_primitives.GuideArtworkBrowser
				}]
			};
		}
		//#endregion
		//#region lib/types/client/locales.js
		/** Locale-owned Browser tab copy. */
		const zh = {
			"type.label": "浏览器",
			"guide.title": "浏览器",
			"guide.description": "浏览网页",
			"shortcut.noSession": "请先打开一个会话",
			"address.placeholder": "输入 HTTP(S) 地址",
			"address.changed": "URL 已变化",
			back: "后退",
			forward: "前进",
			reload: "刷新",
			go: "前往",
			external: "在系统浏览器中打开",
			"sandbox.disable": "关闭沙箱限制",
			"sandbox.enable": "恢复沙箱限制",
			"sandbox.warning": "沙箱限制已关闭；页面可以导航顶层应用，并使用下载、模态对话框与输入锁定。",
			start: "输入 HTTP(S) 地址开始浏览",
			loading: "正在打开…",
			"restore.previous": "上次打开",
			"restore.action": "恢复页面",
			"error.empty": "请输入地址。",
			"error.invalid": "这个地址无效或过长。",
			"error.protocol": "只支持 HTTP 和 HTTPS 地址；本地文件请使用文档预览。",
			"error.credentials": "地址不能包含用户名或密码。",
			"error.application-origin": "不能在嵌入浏览器中打开 DSH 应用自身。",
			"load.failed": "页面加载失败；请刷新重试或在系统浏览器中打开。",
			"load.failed.detail": "页面加载失败 ({code}): {description}",
			"address.unknown": "页面已跳转；当前载体无法读取新的 URL。"
		};
		/** English dictionary with the same keys. */
		const en = {
			"type.label": "Browser",
			"guide.title": "Browser",
			"guide.description": "Browse web pages",
			"shortcut.noSession": "Open a session first",
			"address.placeholder": "Enter an HTTP(S) address",
			"address.changed": "URL changed",
			back: "Back",
			forward: "Forward",
			reload: "Reload",
			go: "Go",
			external: "Open in system browser",
			"sandbox.disable": "Disable sandbox restrictions",
			"sandbox.enable": "Restore sandbox restrictions",
			"sandbox.warning": "Sandbox restrictions are disabled; the page can navigate the top-level app and use downloads, modal dialogs, and input locks.",
			start: "Enter an HTTP(S) address to start browsing",
			loading: "Opening…",
			"restore.previous": "Previously opened",
			"restore.action": "Restore page",
			"error.empty": "Enter an address.",
			"error.invalid": "That address is invalid or too long.",
			"error.protocol": "Only HTTP and HTTPS addresses are supported; use Document Preview for local files.",
			"error.credentials": "Addresses cannot contain a username or password.",
			"error.application-origin": "The embedded browser cannot open the DSH application itself.",
			"load.failed": "The page could not load; reload or open it in the system browser.",
			"load.failed.detail": "Page load failed ({code}): {description}",
			"address.unknown": "The page navigated; this carrier cannot read its new URL."
		};
		//#endregion
		//#region lib/types/client/browser/store.js
		/** Persisted Browser tab snapshots shared by the body and title slots. */
		/**
		* Declare the Session-scoped Browser persistence store.
		* @returns a fresh store handle for Slot registration.
		*/
		function createBrowserStore() {
			return (0, _deepseek_ai_dsh_client_store.defineStore)({
				init: () => ({ byTab: {} }),
				persist: "dsh.sidebar-browser.v1",
				actions: {
					replace: (draft, tabId, state) => {
						draft.byTab[tabId] = state;
					},
					forget: (draft, tabId) => {
						const byTab = {};
						for (const [id, state] of Object.entries(draft.byTab)) if (id !== tabId) byTab[id] = state;
						draft.byTab = byTab;
					}
				}
			});
		}
		//#endregion
		//#region lib/types/client/index.js
		/** Required Browser services. */
		const inject = [
			"slots",
			"locale",
			"sidebarRight",
			"sidebarRightTabs"
		];
		/** Register the Browser type, localized guide entry, body, and title. */
		function apply(ctx) {
			const namespace = "sidebarBrowser";
			const t = ctx.locale.bind(namespace);
			ctx.inject(["shortcuts"], (ctx) => {
				ctx.effect(() => ctx.shortcuts.register({
					id: "browser.new",
					label: () => t("guide.title"),
					aliases: ["browser", "new browser tab"],
					defaults: {
						"desktop:macos": {
							code: "KeyT",
							modifiers: ["primary"]
						},
						"desktop:windows": {
							code: "KeyT",
							modifiers: ["primary"]
						},
						"desktop:linux": {
							code: "KeyT",
							modifiers: ["primary"]
						},
						"web:macos": {
							code: "KeyT",
							modifiers: ["primary", "alt"]
						},
						"web:windows": {
							code: "KeyT",
							modifiers: ["primary", "alt"]
						}
					},
					regions: [
						"page",
						"editable",
						"terminal"
					],
					modals: [],
					resolve: ({ target: element }) => {
						const target = ctx.sidebarRight.commandTarget(element);
						if (target === void 0) return {
							status: "blocked",
							reason: t("shortcut.noSession")
						};
						return {
							status: "handled",
							run: () => {
								ctx.sidebarRight.openTabFromTarget("browser", target);
							}
						};
					}
				}), "ui-sidebar-browser: shortcut");
			});
			const store = createBrowserStore();
			const openTabs = ctx.sidebarRight.openTabs;
			const carrier = globalThis.dshDesktop;
			const desktop = carrier?.protocolVersion === 1 ? carrier.browser : void 0;
			ctx.effect(() => ctx.locale.register(namespace, {
				zh,
				en
			}), "ui-sidebar-browser.copy");
			ctx.effect(() => ctx.sidebarRightTabs.register({
				...browserDefinition(t),
				keepMounted: desktop !== void 0
			}), "ui-sidebar-browser.type");
			const registerAgentPage = kodeBrowserPage.installSidebarBrowserAgent(ctx, parseBrowserAddress);
			const installFrames = (scope, factory) => {
				const controllers = /* @__PURE__ */ new Map();
				scope.effect(() => async () => {
					const pending = [...controllers.values()].map((controller) => controller.dispose());
					controllers.clear();
					await Promise.all(pending);
				}, "ui-sidebar-browser.frames");
				scope.effect(() => scope.slots.inject("sidebar.right.pane.tab", () => scope.slots.register({
					name: "sidebar.right.pane.tab",
					key: BROWSER_ID,
					locale: namespace,
					store,
					inject: (sessionId, actions) => {
						const existing = controllers.get(sessionId);
						if (existing !== void 0) {
							existing.rebind(actions);
							return existing;
						}
						const controller = createBrowserControllers(actions, factory(sessionId), (tabId) => openTabs.getSnapshot().some((tab) => tab.sessionId === sessionId && tab.tabId === tabId));
						controller.sessionId = sessionId;
						controller.partnerAuthQueue = registerAgentPage.partnerAuthQueue;
						controllers.set(sessionId, controller);
						return controller;
					}
				}, BrowserBody)), "ui-sidebar-browser.body");
			};
			if (desktop === void 0) installFrames(ctx, kodeBrowserPage.createBrowserPageFactory(registerAgentPage));
			else ctx.inject(["workspaces"], (scope) => {
				installFrames(scope, (sessionId) => (options) => registerAgentPage(sessionId, options, createElectronPage(options, desktop, (signal) => browserWorkspace(scope.workspaces.list, sessionId, signal))));
			});
			ctx.effect(() => ctx.slots.inject("sidebar.right.pane.tab.title", () => ctx.slots.register({
				name: "sidebar.right.pane.tab.title",
				key: BROWSER_ID,
				store
			}, BrowserTitle)), "ui-sidebar-browser.title");
		}
		//#endregion
		exports.apply = apply;
		exports.inject = inject;
		return module.exports;
	}
});

//# sourceMappingURL=client.js.map