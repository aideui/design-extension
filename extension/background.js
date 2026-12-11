/**
 * AideUI Design — background service worker
 *
 * Connects to a local control server over WebSocket and executes browser commands
 * inside the user's real Chrome (tabs + content scripts).
 *
 * Silent mode (default): ChatGPT-style — a background tab in the existing
 * window (`active: false`). Never activate that tab or focus a window unless
 * they explicitly asked to take over. A new window is last-resort only.
 */

const DEFAULT_PORT = 3847;
const RECONNECT_MS = 2000;
const AGENT_TAB_TITLE_MARK = '[grok-agent]';

let port = DEFAULT_PORT;
let token = null;
let ws = null;
let connected = false;
let reconnectTimer = null;
let lastError = null;
let actionLog = [];
/**
 * Dedicated background tab per agent (args.agent, default "default"), so two
 * agents driving Chrome at once do not navigate each other's page.
 */
const agentTabs = new Map();
const DEFAULT_AGENT = 'default';
/** Last element the user pointed at in picker mode */
let lastPick = null;
/** Last AideUI block the user placed onto the page */
let lastPlace = null;
/** After automation goes quiet, tear down page observers/cursor (Codex-style release). */
const AGENT_UI_IDLE_MS = 2500;
let agentUiReleaseTimer = null;
/** Tabs currently attached via chrome.debugger for CDP input. */
const debuggerTabs = new Set();
const READONLY_COMMANDS = new Set([
  'status',
  'tabs',
  'url',
  'title',
  'last-pick',
  'lastPick',
  'last-place',
  'lastPlace',
  'release',
  'release-agent-ui',
  'agent-idle',
  'releaseAgentUi',
]);

function noteAgentActivity() {
  if (agentUiReleaseTimer) {
    clearTimeout(agentUiReleaseTimer);
    agentUiReleaseTimer = null;
  }
}

function scheduleAgentUiRelease(delayMs = AGENT_UI_IDLE_MS) {
  if (agentUiReleaseTimer) clearTimeout(agentUiReleaseTimer);
  agentUiReleaseTimer = setTimeout(() => {
    agentUiReleaseTimer = null;
    for (const tabId of agentTabs.values()) {
      disableAgentUi(tabId).catch(() => {});
      detachDebugger(tabId).catch(() => {});
    }
  }, delayMs);
}

async function releaseAgentUiNow() {
  if (agentUiReleaseTimer) {
    clearTimeout(agentUiReleaseTimer);
    agentUiReleaseTimer = null;
  }
  for (const tabId of agentTabs.values()) {
    await disableAgentUi(tabId);
    await detachDebugger(tabId);
  }
}

function agentKey(args = {}) {
  const key = String(args.agent || '').trim().slice(0, 64);
  return key || DEFAULT_AGENT;
}

function getAgentTab(key = DEFAULT_AGENT) {
  return agentTabs.get(key) || null;
}

function isAgentTab(tabId) {
  if (!tabId) return false;
  for (const id of agentTabs.values()) if (id === tabId) return true;
  return false;
}

function agentKeyOfTab(tabId) {
  for (const [key, id] of agentTabs) if (id === tabId) return key;
  return null;
}

async function saveAgentTabs() {
  await chrome.storage.local.set({ agentTabs: Object.fromEntries(agentTabs) });
}

/** Last focused normal window — the one the user is already in. */
async function getLastFocusedWindowId() {
  try {
    const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
    if (tab?.windowId) return tab.windowId;
  } catch {}
  try {
    const windows = await chrome.windows.getAll({ windowTypes: ['normal'] });
    const focused = windows.find((w) => w.focused && w.id != null);
    if (focused?.id != null) return focused.id;
    return windows.find((w) => w.id != null)?.id ?? null;
  } catch {
    return null;
  }
}

/** True when this tab is the one currently on screen, including the agent tab. */
async function isUserLookingAtTab(tabId) {
  if (!tabId) return false;
  const user = await getUserFacingTab();
  return user?.id === tabId;
}

function wantsForeground(args = {}) {
  return !!(args.foreground || args.focus || args.useActive);
}

function logAction(entry) {
  actionLog.unshift({ ...entry, ts: Date.now() });
  if (actionLog.length > 50) actionLog.length = 50;
  chrome.runtime.sendMessage({ type: 'log', entry: actionLog[0] }).catch(() => {});
}

async function loadConfig() {
  const data = await chrome.storage.local.get(['port', 'token', 'agentTabs', 'agentTabId', 'lastPick', 'lastPlace']);
  port = data.port || DEFAULT_PORT;
  token = data.token || null;
  agentTabs.clear();
  for (const [key, id] of Object.entries(data.agentTabs || {})) if (id) agentTabs.set(key, id);
  // Before per-agent tabs there was a single agentTabId.
  if (!agentTabs.size && data.agentTabId) agentTabs.set(DEFAULT_AGENT, data.agentTabId);
  // Tabs closed while the extension was reloading never fired onRemoved here.
  for (const [key, id] of [...agentTabs]) if (!(await tabExists(id))) agentTabs.delete(key);
  lastPick = data.lastPick || null;
  lastPlace = data.lastPlace || null;
}

async function saveConfig(partial) {
  if (partial.port != null) port = partial.port;
  if (partial.token != null) token = partial.token;
  await chrome.storage.local.set({ port, token });
}

function broadcastStatus() {
  chrome.runtime
    .sendMessage({
      type: 'status',
      data: {
        connected,
        port,
        hasToken: !!token,
        lastError,
        lastPick,
        lastPlace,
        log: actionLog.slice(0, 20),
      },
    })
    .catch(() => {});
}

async function saveLastPick(pick) {
  lastPick = pick;
  await chrome.storage.local.set({ lastPick: pick });
  if (ws && ws.readyState === WebSocket.OPEN) {
    try {
      ws.send(JSON.stringify({ type: 'pick', pick }));
    } catch {}
  }
  chrome.runtime.sendMessage({ type: 'lastPick', pick }).catch(() => {});
}

async function saveLastPlace(place) {
  lastPlace = place;
  await chrome.storage.local.set({ lastPlace: place });
  const pick = place?.pick || place?.place?.pick || place?.places?.[0]?.pick;
  if (pick) await saveLastPick(pick);
  if (ws && ws.readyState === WebSocket.OPEN) {
    try {
      ws.send(JSON.stringify({ type: 'place', place }));
    } catch {}
  }
  chrome.runtime.sendMessage({ type: 'lastPlace', place }).catch(() => {});
}

function pageKey(url) {
  try {
    const parsed = new URL(url);
    return `${parsed.origin}${parsed.pathname}`;
  } catch {
    return url || '';
  }
}

async function savePendingPlaces(tabId, payload) {
  if (!tabId) return;
  try {
    const data = await chrome.storage.session.get('pendingPlacesByTab');
    const map = data.pendingPlacesByTab || {};
    if (payload?.places?.length) map[String(tabId)] = payload;
    else delete map[String(tabId)];
    await chrome.storage.session.set({ pendingPlacesByTab: map });
  } catch {}
}

async function loadPendingPlaces(tabId) {
  if (!tabId) return null;
  try {
    const data = await chrome.storage.session.get('pendingPlacesByTab');
    return data.pendingPlacesByTab?.[String(tabId)] || null;
  } catch {
    return null;
  }
}

function isRestrictedUrl(url) {
  return !url || /^(chrome|chrome-extension|edge|about|devtools|brave|opera):/i.test(url);
}

async function getUserFacingTab() {
  const [focused] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  if (focused && !isRestrictedUrl(focused.url)) return focused;
  return getActiveTab();
}

async function getPageContext(opts = {}) {
  const wantShot = opts.screenshot === true;
  const tab = await getUserFacingTab();
  if (!tab) return { url: '', title: '', screenshot: null };
  const page = { url: tab.url || '', title: tab.title || '', screenshot: null };
  if (isRestrictedUrl(tab.url) || tab.windowId == null) return page;
  // Full-page shots are expensive. Prefer element crops via captureElementCrop.
  if (!wantShot) return page;
  try {
    page.screenshot = await chrome.tabs.captureVisibleTab(tab.windowId, {
      format: 'jpeg',
      quality: 48,
    });
  } catch {}
  return page;
}

function blobToDataUrl(blob) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = () => reject(reader.error || new Error('FileReader failed'));
    reader.readAsDataURL(blob);
  });
}

/**
 * Crop the visible tab around a CSS-pixel rect (element pick).
 * Falls back to null if the pick page is not the visible tab.
 */
async function captureElementCrop(pick, opts = {}) {
  const rect = pick?.rect;
  if (!rect || !(rect.w > 0 && rect.h > 0)) return null;

  const tab = await getUserFacingTab();
  if (!tab?.windowId || isRestrictedUrl(tab.url)) return null;
  // Only crop when the user is still looking at the same page as the pick.
  if (pick.url) {
    try {
      const a = new URL(pick.url);
      const b = new URL(tab.url || '');
      if (a.origin !== b.origin || a.pathname !== b.pathname) return null;
    } catch {}
  }

  let full;
  try {
    full = await chrome.tabs.captureVisibleTab(tab.windowId, {
      format: 'jpeg',
      quality: 72,
    });
  } catch {
    return null;
  }
  if (!full) return null;

  const dpr = Number(pick.dpr) > 0 ? Number(pick.dpr) : 1;
  const padding = opts.padding != null ? opts.padding : 40;
  const maxSide = opts.maxSide != null ? opts.maxSide : 720;

  try {
    const res = await fetch(full);
    const blob = await res.blob();
    const bitmap = await createImageBitmap(blob);
    const pad = padding * dpr;
    const sx = Math.max(0, Math.floor(rect.x * dpr - pad));
    const sy = Math.max(0, Math.floor(rect.y * dpr - pad));
    const sw = Math.max(1, Math.min(bitmap.width - sx, Math.ceil(rect.w * dpr + pad * 2)));
    const sh = Math.max(1, Math.min(bitmap.height - sy, Math.ceil(rect.h * dpr + pad * 2)));

    let outW = sw;
    let outH = sh;
    const limit = maxSide * dpr;
    if (outW > limit || outH > limit) {
      const scale = limit / Math.max(outW, outH);
      outW = Math.max(1, Math.round(outW * scale));
      outH = Math.max(1, Math.round(outH * scale));
    }

    const canvas = new OffscreenCanvas(outW, outH);
    const ctx = canvas.getContext('2d');
    if (!ctx) return null;
    ctx.drawImage(bitmap, sx, sy, sw, sh, 0, 0, outW, outH);
    bitmap.close?.();
    const outBlob = await canvas.convertToBlob({ type: 'image/jpeg', quality: 0.78 });
    return await blobToDataUrl(outBlob);
  } catch {
    return null;
  }
}

// Chrome allows two captureVisibleTab calls per second.
const CAPTURE_INTERVAL_MS = 550;
const FULL_PAGE_MAX_SCREENS = 8;
let lastCaptureAt = 0;

/** One viewport frame: captureVisibleTab for a visible tab, CDP for a background one. */
async function captureTab(tab, format) {
  let dataUrl;
  if (tab.viaDebugger) {
    const params = format === 'jpeg' ? { format: 'jpeg', quality: 85 } : { format: 'png' };
    const res = await chrome.debugger.sendCommand({ tabId: tab.id }, 'Page.captureScreenshot', params);
    dataUrl = `data:image/${format === 'jpeg' ? 'jpeg' : 'png'};base64,${res.data}`;
  } else {
    const wait = lastCaptureAt + CAPTURE_INTERVAL_MS - Date.now();
    if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
    lastCaptureAt = Date.now();
    const options = format === 'jpeg' ? { format: 'jpeg', quality: 85 } : { format: 'png' };
    // It can stall while the screen is locked; fail with a reason instead of the 30 s bridge timeout.
    dataUrl = await Promise.race([
      chrome.tabs.captureVisibleTab(tab.windowId, options),
      new Promise((_, reject) =>
        setTimeout(() => reject(new Error('Chrome did not return the visible tab (screen locked or window hidden?)')), 5000)
      ),
    ]);
  }
  const bitmap = await createImageBitmap(await (await fetch(dataUrl)).blob());
  return { dataUrl, bitmap };
}

async function encodeCanvas(canvas, format) {
  const blob = await canvas.convertToBlob(
    format === 'jpeg' ? { type: 'image/jpeg', quality: 0.85 } : { type: 'image/png' }
  );
  return blobToDataUrl(blob);
}

async function measureTab(tabId, args = {}) {
  const result = await chrome.tabs.sendMessage(tabId, { type: 'measure', ...args }, TOP_FRAME);
  if (!result) throw new Error('Cannot measure this page');
  if (result.error) throw new Error(result.error);
  return result;
}

/**
 * captureVisibleTab only sees the selected tab of a window. A background tab
 * is shot through a short debugger session instead (Chrome shows its
 * "debugging this browser" bar meanwhile), or brought forward when asked.
 */
async function resolveScreenshotTab(args) {
  let tabId = args.tabId;
  if (!tabId && args.useActive) tabId = (await getUserFacingTab())?.id;
  if (!tabId) tabId = getAgentTab(agentKey(args));
  if (args.tabId && !(await tabExists(args.tabId))) return { error: `Tab ${args.tabId} not found. Run tabs.` };
  if (!tabId || !(await tabExists(tabId))) {
    return { error: 'No agent tab yet. Run goto first, or pass tabId of a visible tab.' };
  }
  let tab = await chrome.tabs.get(tabId);
  if (isRestrictedUrl(tab.url)) return { error: `Cannot capture ${tab.url}` };
  const win = await chrome.windows.get(tab.windowId);
  if (tab.active && win.state !== 'minimized') return { tab };
  if (!wantsForeground(args)) return { tab: { ...tab, viaDebugger: true }, background: true };
  tab = await chrome.tabs.update(tabId, { active: true });
  await chrome.windows.update(tab.windowId, { focused: true, ...(win.state === 'minimized' ? { state: 'normal' } : {}) });
  await waitTabComplete(tabId);
  await new Promise((resolve) => setTimeout(resolve, 300));
  return { tab, broughtToFront: true };
}

/**
 * Full-page shot of an app shell whose main panel scrolls: the first frame
 * gives everything around the panel, later frames only the panel's slice.
 * The area below the panel is shifted down by the extra panel height.
 */
async function stitchScroller(tab, format, start) {
  const panel = start.scroller;
  const viewportH = start.viewport.h;
  const maxScroll = panel.scrollHeight - panel.clientHeight;
  const extra = Math.min(maxScroll, viewportH * (FULL_PAGE_MAX_SCREENS - 1));
  let canvas = null;
  let ctx = null;
  let scale = 1;
  try {
    for (let top = 0; ; top = Math.min(top + panel.clientHeight, extra)) {
      const at = await measureTab(tab.id, {
        scroller: true,
        scrollTo: top,
        ...(top > 0 ? { hideFixed: true } : {}),
      });
      const shot = await captureTab(tab, format);
      const rect = at.scroller.rect;
      if (!canvas) {
        scale = shot.bitmap.width / at.viewport.w;
        canvas = new OffscreenCanvas(shot.bitmap.width, Math.ceil((viewportH + extra) * scale));
        ctx = canvas.getContext('2d');
        ctx.fillStyle = '#fff';
        ctx.fillRect(0, 0, canvas.width, canvas.height);
        const bottom = Math.round((rect.y + rect.h) * scale);
        ctx.drawImage(shot.bitmap, 0, 0, shot.bitmap.width, bottom, 0, 0, shot.bitmap.width, bottom);
        const below = shot.bitmap.height - bottom;
        if (below > 0) {
          const dest = Math.round(extra * scale) + bottom;
          ctx.drawImage(shot.bitmap, 0, bottom, shot.bitmap.width, below, 0, dest, shot.bitmap.width, below);
        }
      } else {
        const sx = Math.round(rect.x * scale);
        const sy = Math.round(rect.y * scale);
        const sw = Math.round(rect.w * scale);
        const sh = Math.round(rect.h * scale);
        const dy = Math.round((rect.y + at.scroller.scrollTop) * scale);
        ctx.drawImage(shot.bitmap, sx, sy, sw, sh, sx, dy, sw, sh);
      }
      shot.bitmap.close?.();
      if (at.scroller.scrollTop >= extra) break;
    }
  } finally {
    await measureTab(tab.id, { scroller: true, scrollTo: panel.scrollTop, hideFixed: false }).catch(() => {});
  }
  return {
    fullPage: true,
    scroller: true,
    width: canvas.width,
    height: canvas.height,
    truncated: maxScroll > extra,
    dataUrl: await encodeCanvas(canvas, format),
  };
}

/** Tabs being captured right now; the agent cursor stays off for them. */
const capturingTabs = new Set();

async function takeScreenshot(args = {}) {
  const resolved = await resolveScreenshotTab(args);
  if (resolved.error) return resolved;
  capturingTabs.add(resolved.tab.id);
  try {
    return await takeResolvedScreenshot(resolved, args);
  } finally {
    capturingTabs.delete(resolved.tab.id);
  }
}

async function takeResolvedScreenshot(resolved, args) {
  let { tab } = resolved;
  if (!tab.viaDebugger) {
    try {
      return await shootTab(tab, resolved, args);
    } catch (err) {
      if (!/did not return the visible tab/.test(err.message)) throw err;
      // Locked screen or hidden window: the debugger can still render the tab.
      tab = { ...tab, viaDebugger: true };
    }
  }
  try {
    await chrome.debugger.attach({ tabId: tab.id }, '1.3');
  } catch (err) {
    return { error: `Cannot shoot this background tab (${err.message || err}). Pass foreground:true instead.` };
  }
  try {
    return await shootTab(tab, resolved, args);
  } finally {
    await chrome.debugger.detach({ tabId: tab.id }).catch(() => {});
  }
}

async function shootTab(tab, resolved, args) {
  if (args.selector && frameIdFor(args)) {
    return { error: 'Element shots inside an iframe are not supported. Pass the <iframe> element itself as the selector.' };
  }
  const format = args.format === 'jpeg' ? 'jpeg' : 'png';
  const needsMeasure = !!(args.selector || args.fullPage);
  if (needsMeasure && !(await ensureContentScript(tab.id, { agentUi: false }))) {
    return { error: 'Cannot inject content script on this page' };
  }
  // The agent cursor is page DOM; keep it out of the picture.
  await disableAgentUi(tab.id);

  const base = {
    tabId: tab.id,
    url: tab.url,
    title: tab.title,
    format,
    ...(resolved.broughtToFront ? { broughtToFront: true } : {}),
    ...(resolved.background ? { background: true } : {}),
  };

  if (args.selector) {
    const metrics = await measureTab(tab.id, { selector: args.selector });
    const shot = await captureTab(tab, format);
    const scale = shot.bitmap.width / metrics.viewport.w;
    const pad = (args.padding ?? 8) * scale;
    const sx = Math.max(0, Math.floor(metrics.rect.x * scale - pad));
    const sy = Math.max(0, Math.floor(metrics.rect.y * scale - pad));
    const sw = Math.max(1, Math.min(shot.bitmap.width - sx, Math.ceil(metrics.rect.w * scale + pad * 2)));
    const sh = Math.max(1, Math.min(shot.bitmap.height - sy, Math.ceil(metrics.rect.h * scale + pad * 2)));
    const canvas = new OffscreenCanvas(sw, sh);
    canvas.getContext('2d').drawImage(shot.bitmap, sx, sy, sw, sh, 0, 0, sw, sh);
    shot.bitmap.close?.();
    return { ...base, selector: args.selector, width: sw, height: sh, dataUrl: await encodeCanvas(canvas, format) };
  }

  if (args.fullPage) {
    const start = await measureTab(tab.id, { detectScroller: true });
    if (start.scroller) return { ...base, ...(await stitchScroller(tab, format, start)) };
    const viewportH = start.viewport.h;
    const totalH = Math.min(start.scrollHeight, viewportH * FULL_PAGE_MAX_SCREENS);
    let canvas = null;
    let scale = 1;
    try {
      for (let y = 0; y < totalH; y += viewportH) {
        const at = await measureTab(tab.id, { scrollTo: y, ...(y > 0 ? { hideFixed: true } : {}) });
        const shot = await captureTab(tab, format);
        if (!canvas) {
          scale = shot.bitmap.width / at.viewport.w;
          canvas = new OffscreenCanvas(shot.bitmap.width, Math.ceil(totalH * scale));
        }
        canvas.getContext('2d').drawImage(shot.bitmap, 0, Math.round(at.scrollY * scale));
        shot.bitmap.close?.();
        if (at.scrollY + viewportH >= at.scrollHeight) break;
      }
    } finally {
      await measureTab(tab.id, { scrollTo: start.scrollY, hideFixed: false }).catch(() => {});
    }
    return {
      ...base,
      fullPage: true,
      width: canvas.width,
      height: canvas.height,
      truncated: start.scrollHeight > totalH,
      dataUrl: await encodeCanvas(canvas, format),
    };
  }

  const shot = await captureTab(tab, format);
  const result = { ...base, width: shot.bitmap.width, height: shot.bitmap.height, dataUrl: shot.dataUrl };
  shot.bitmap.close?.();
  return result;
}

/**
 * Runs in the page's MAIN world (serialized by executeScript — keep it
 * self-contained). Records console output, uncaught errors and fetch/XHR
 * results from now on.
 */
function installPageMonitor() {
  const key = Symbol.for('forge-design.monitor');
  if (window[key]) return { already: true };
  const limit = 300;
  const state = { installedAt: Date.now(), logs: [], requests: [] };
  Object.defineProperty(window, key, { value: state });
  const push = (list, entry) => {
    list.push(entry);
    if (list.length > limit) list.shift();
  };
  const format = (value) => {
    if (value instanceof Error) {
      const stack = (value.stack || '').split('\n').slice(1, 4).join('\n');
      return `${value.name}: ${value.message}${stack ? `\n${stack}` : ''}`;
    }
    if (typeof value === 'string') return value;
    try {
      return JSON.stringify(value);
    } catch {
      return String(value);
    }
  };
  const text = (values) => values.map(format).join(' ').slice(0, 2000);

  for (const level of ['log', 'info', 'warn', 'error', 'debug']) {
    const original = console[level];
    console[level] = function (...values) {
      push(state.logs, { level, text: text(values), at: Date.now() });
      return original.apply(this, values);
    };
  }
  window.addEventListener('error', (event) => {
    const target = event.target;
    if (target && target !== window) {
      const url = target.currentSrc || target.src || target.href;
      if (url) push(state.requests, { kind: target.tagName.toLowerCase(), url, error: 'failed to load', at: Date.now() });
      return;
    }
    push(state.logs, {
      level: 'error',
      kind: 'exception',
      text: event.error ? format(event.error) : `${event.message} (${event.filename}:${event.lineno})`,
      at: Date.now(),
    });
  }, true);
  window.addEventListener('unhandledrejection', (event) => {
    push(state.logs, { level: 'error', kind: 'unhandledrejection', text: format(event.reason), at: Date.now() });
  });

  const originalFetch = window.fetch;
  window.fetch = async function (input, init) {
    const at = Date.now();
    const method = String(init?.method || input?.method || 'GET').toUpperCase();
    const url = String(input?.url || input);
    try {
      const response = await originalFetch.apply(this, arguments);
      push(state.requests, { kind: 'fetch', method, url: response.url || url, status: response.status, ms: Date.now() - at, at });
      return response;
    } catch (err) {
      push(state.requests, { kind: 'fetch', method, url, error: String(err?.message || err), ms: Date.now() - at, at });
      throw err;
    }
  };
  const originalOpen = XMLHttpRequest.prototype.open;
  const originalSend = XMLHttpRequest.prototype.send;
  XMLHttpRequest.prototype.open = function (method, url) {
    this[key] = { method: String(method).toUpperCase(), url: String(url) };
    return originalOpen.apply(this, arguments);
  };
  XMLHttpRequest.prototype.send = function () {
    const info = this[key];
    if (info) {
      const at = Date.now();
      this.addEventListener('loadend', () => {
        push(state.requests, {
          kind: 'xhr',
          ...info,
          url: this.responseURL || info.url,
          status: this.status,
          ...(this.status === 0 ? { error: 'network error or aborted' } : {}),
          ms: Date.now() - at,
          at,
        });
      });
    }
    return originalSend.apply(this, arguments);
  };
  return { already: false };
}

/** MAIN world reader for installPageMonitor plus Resource Timing since page load. */
function readPageMonitor(kind, opts) {
  const state = window[Symbol.for('forge-design.monitor')];
  const iso = (ms) => new Date(ms).toISOString();
  const out = { url: location.href, capturingSince: iso(state.installedAt) };
  if (kind === 'console') {
    const logs = opts.level ? state.logs.filter((log) => log.level === opts.level) : state.logs;
    out.logs = logs.slice(-opts.limit).map((log) => ({ ...log, at: iso(log.at) }));
    if (opts.clear) state.logs.length = 0;
    return out;
  }
  const failed = (request) => request.error || request.status >= 400;
  const requests = opts.failed ? state.requests.filter(failed) : state.requests;
  out.requests = requests.slice(-opts.limit).map((request) => ({ ...request, at: iso(request.at) }));
  // fetch/XHR after the monitor started are already in requests, with method and status.
  const installedOffset = state.installedAt - performance.timeOrigin;
  let resources = performance
    .getEntriesByType('resource')
    .filter(
      (entry) =>
        !(['fetch', 'xmlhttprequest'].includes(entry.initiatorType) && entry.startTime >= installedOffset)
    )
    .map((entry) => ({
      kind: entry.initiatorType,
      url: entry.name,
      status: entry.responseStatus || null,
      ms: Math.round(entry.duration),
      bytes: entry.transferSize,
      at: iso(performance.timeOrigin + entry.startTime),
    }));
  if (opts.failed) resources = resources.filter((entry) => entry.status >= 400);
  out.resources = resources.slice(-opts.limit);
  const navigation = performance.getEntriesByType('navigation')[0];
  if (navigation) {
    out.document = {
      url: navigation.name,
      status: navigation.responseStatus || null,
      ms: Math.round(navigation.duration),
    };
  }
  if (opts.clear) {
    state.requests.length = 0;
    performance.clearResourceTimings();
  }
  return out;
}

function remoteValue(remote) {
  if (!remote || remote.type === 'undefined') return null;
  if ('value' in remote) return remote.value;
  return remote.description ?? remote.type;
}

/**
 * Run arbitrary JS in the page's main world through the debugger, so the
 * page's CSP (no unsafe-eval) cannot block it. Top-level await works.
 */
async function evaluateInPage(tabId, code) {
  const target = { tabId };
  let attachedHere = false;
  try {
    await chrome.debugger.attach(target, '1.3');
    attachedHere = true;
  } catch (err) {
    if (!/already attached/i.test(String(err?.message || err))) {
      return { error: `Cannot evaluate here: ${err?.message || err}` };
    }
  }
  try {
    const res = await chrome.debugger.sendCommand(target, 'Runtime.evaluate', {
      expression: code,
      replMode: true,
      awaitPromise: true,
      returnByValue: true,
      userGesture: true,
    });
    if (res.exceptionDetails) {
      const detail = res.exceptionDetails;
      return { error: detail.exception?.description || detail.text || 'Uncaught exception' };
    }
    return { value: remoteValue(res.result) };
  } finally {
    if (attachedHere) await chrome.debugger.detach(target).catch(() => {});
  }
}

/** Subframes: main-world eval via executeScript; a frame whose CSP forbids eval says so. */
async function evaluateInFrame(tabId, frameId, code) {
  const [injection] = await chrome.scripting.executeScript({
    target: { tabId, frameIds: [frameId] },
    world: 'MAIN',
    args: [code],
    func: async (source) => {
      try {
        const value = await (0, eval)(source);
        return { value: value === undefined ? null : JSON.parse(JSON.stringify(value)) };
      } catch (err) {
        return { error: String(err?.message || err) };
      }
    },
  });
  return injection?.result || { error: 'No result from frame' };
}

async function runInPage(tabId, frameId, func, args = []) {
  const [injection] = await chrome.scripting.executeScript({
    target: frameId ? { tabId, frameIds: [frameId] } : { tabId },
    world: 'MAIN',
    injectImmediately: true,
    func,
    args,
  });
  return injection?.result;
}

/** Refresh pick DOM metadata from the live page (html/styles may be stale). */
async function enrichPick(pick) {
  if (!pick?.selector) return pick;
  const tab = await getUserFacingTab();
  if (!tab?.id || isRestrictedUrl(tab.url)) return pick;
  try {
    await ensureContentScript(tab.id, { agentUi: false });
    const res = await chrome.tabs.sendMessage(tab.id, {
      type: 'describe-selector',
      selector: pick.selector,
    }, TOP_FRAME);
    if (res?.pick?.selector) {
      return {
        ...pick,
        ...res.pick,
        // Keep original pick time if present
        pickedAt: pick.pickedAt || res.pick.pickedAt,
      };
    }
  } catch {}
  return pick;
}

async function startPickerOnUserTab() {
  const tab = await getUserFacingTab();
  if (!tab?.id) return { error: 'No active tab' };
  if (isRestrictedUrl(tab.url)) {
    return { error: 'Cannot pick on this page (chrome:// or similar)' };
  }
  const ok = await ensureContentScript(tab.id, { agentUi: false });
  if (!ok) return { error: 'Cannot inject picker on this page' };
  // Overlay the visible page in place. Do not activate the tab or focus the
  // window — that yanks Chrome away from whatever the user is doing.
  try {
    const result = await chrome.tabs.sendMessage(tab.id, { type: 'picker-start' }, TOP_FRAME);
    if (result?.pick) await saveLastPick(result.pick);
    return { tabId: tab.id, url: tab.url, ...result };
  } catch (err) {
    return { error: err.message || 'Picker failed' };
  }
}

async function startAnnotateOnUserTab() {
  const tab = await getUserFacingTab();
  if (!tab?.id) return { error: 'No active tab' };
  if (isRestrictedUrl(tab.url)) {
    return { error: 'Cannot annotate on this page (chrome:// or similar)' };
  }
  const ok = await ensureContentScript(tab.id, { agentUi: false });
  if (!ok) return { error: 'Cannot inject annotator on this page' };
  try {
    await chrome.tabs.sendMessage(tab.id, { type: 'picker-cancel' }, TOP_FRAME);
  } catch {}
  await new Promise((resolve) => setTimeout(resolve, 40));
  let screenshot = null;
  try {
    screenshot = await chrome.tabs.captureVisibleTab(tab.windowId, {
      format: 'jpeg',
      quality: 84,
    });
  } catch (err) {
    return { error: err.message || 'Screenshot failed' };
  }
  if (!screenshot) return { error: 'Screenshot failed' };
  try {
    const result = await chrome.tabs.sendMessage(tab.id, {
      type: 'annotate-start',
      screenshot,
    }, TOP_FRAME);
    if (result?.screenshot) {
      chrome.runtime.sendMessage({ type: 'lastAnnotate', annotate: result }).catch(() => {});
    }
    return { tabId: tab.id, url: tab.url, ...result };
  } catch (err) {
    return { error: err.message || 'Annotate failed' };
  }
}

async function startPlaceOnUserTab(component) {
  const tab = await getUserFacingTab();
  if (!tab?.id) return { error: 'No active tab' };
  if (isRestrictedUrl(tab.url)) {
    return { error: 'Cannot place on this page (chrome:// or similar)' };
  }
  const ok = await ensureContentScript(tab.id, { agentUi: false });
  if (!ok) return { error: 'Cannot inject placer on this page' };
  try {
    const result = await chrome.tabs.sendMessage(tab.id, { type: 'place-start', component }, TOP_FRAME);
    if (result?.place && !result.preview) await saveLastPlace(result.place);
    return { tabId: tab.id, url: tab.url, ...result };
  } catch (err) {
    return { error: err.message || 'Place failed' };
  }
}

function scheduleReconnect() {
  if (reconnectTimer) return;
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    connect();
  }, RECONNECT_MS);
}

function connect() {
  if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) {
    return;
  }

  const url = `ws://127.0.0.1:${port}/ext`;
  try {
    ws = new WebSocket(url);
  } catch (err) {
    connected = false;
    lastError = err.message;

    broadcastStatus();
    scheduleReconnect();
    return;
  }

  ws.onopen = () => {
    connected = true;
    lastError = null;

    broadcastStatus();
    ws.send(
      JSON.stringify({
        type: 'hello',
        role: 'extension',
        token: token || null,
        version: chrome.runtime.getManifest().version,
      })
    );
  };

  ws.onmessage = async (event) => {
    let msg;
    try {
      msg = JSON.parse(event.data);
    } catch {
      return;
    }

    if (msg.type === 'auth_required') {
      lastError = 'Need token from local server. Start server and reopen the side panel.';
      broadcastStatus();
      return;
    }

    if (msg.type === 'auth_ok') {
      if (msg.token) await saveConfig({ token: msg.token });
      lastError = null;
      broadcastStatus();
      return;
    }

    if (msg.type === 'auth_fail') {
      lastError = msg.error || 'Auth failed';
      broadcastStatus();
      return;
    }

    if (msg.type === 'command') {
      // Always answer: a dropped reply leaves the CLI waiting for the 30 s timeout.
      let result;
      try {
        result = await handleCommand(msg.command, msg.args || {});
      } catch (err) {
        result = { error: err?.message || String(err) };
      }
      if (ws && ws.readyState === WebSocket.OPEN) {
        ws.send(
          JSON.stringify({
            type: 'result',
            id: msg.id,
            ok: !result.error,
            result,
          })
        );
      }
    }
  };

  ws.onclose = () => {
    connected = false;

    broadcastStatus();
    scheduleReconnect();
  };

  ws.onerror = () => {
    lastError = 'WebSocket error (is local server running?)';
    connected = false;

    broadcastStatus();
  };
}

async function getActiveTab() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  return tab || null;
}

async function tabExists(tabId) {
  if (!tabId) return false;
  try {
    await chrome.tabs.get(tabId);
    return true;
  } catch {
    return false;
  }
}

async function disableAgentUi(tabId) {
  if (!tabId) return;
  try {
    await chrome.tabs.sendMessage(tabId, { type: 'agent-ui-enable', enabled: false, trusted: true }, TOP_FRAME);
  } catch {}
}

/** agent key → { tabId, url } of the tab the user took over, until reported. */
const takeovers = new Map();

async function tellTab(tabId, message) {
  try {
    await chrome.tabs.sendMessage(tabId, message, TOP_FRAME);
  } catch {}
}

async function releaseToUser(tabId, url) {
  const key = agentKeyOfTab(tabId);
  if (!key) return;
  agentTabs.delete(key);
  takeovers.set(key, { tabId, url: url && !isRestrictedUrl(url) ? url : undefined });
  await saveAgentTabs();
  await disableAgentUi(tabId);
  await tellTab(tabId, { type: 'agent-tab', agent: false });
  logAction({ command: 'user-took-over', args: { tabId, agent: key } });
}

async function setAgentTab(key, nextId) {
  const prev = getAgentTab(key);
  if (prev === nextId) {
    if (nextId) await enableAgentUi(nextId);
    return nextId;
  }
  if (nextId) {
    // One tab belongs to one agent.
    const owner = agentKeyOfTab(nextId);
    if (owner) agentTabs.delete(owner);
    agentTabs.set(key, nextId);
  } else {
    agentTabs.delete(key);
  }
  await saveAgentTabs();
  if (prev && !isAgentTab(prev)) {
    await disableAgentUi(prev);
    await tellTab(prev, { type: 'agent-tab', agent: false });
  }
  if (nextId) await enableAgentUi(nextId);
  return nextId;
}

async function getTabWindowId(tabId) {
  if (!tabId) return null;
  try {
    const tab = await chrome.tabs.get(tabId);
    return tab?.windowId ?? null;
  } catch {
    return null;
  }
}

/**
 * ChatGPT-style: prefer a background tab in an existing window.
 * `windows.create` only when Chrome has no normal window at all.
 */
async function pickExistingWindowId(preferWindowId) {
  const windows = await chrome.windows.getAll({ windowTypes: ['normal'] });
  if (preferWindowId && windows.some((w) => w.id === preferWindowId)) {
    return preferWindowId;
  }
  const focused = windows.find((w) => w.focused && w.id != null);
  if (focused?.id != null) return focused.id;
  return windows.find((w) => w.id != null)?.id ?? null;
}

async function createBackgroundTab(url, windowId) {
  const targetUrl = url || 'about:blank';
  const existing = await pickExistingWindowId(windowId);
  if (existing) {
    return chrome.tabs.create({
      url: targetUrl,
      active: false,
      windowId: existing,
    });
  }
  const win = await chrome.windows.create({
    focused: false,
    type: 'normal',
    url: targetUrl,
  });
  const tab = win?.tabs?.find((t) => t?.id != null);
  if (tab) return tab;
  if (win?.id) {
    return chrome.tabs.create({ url: targetUrl, active: false, windowId: win.id });
  }
  return chrome.tabs.create({ url: targetUrl, active: false });
}

async function closeAbandonedAgentWindow(oldTabId) {
  if (!oldTabId) return;
  try {
    const tab = await chrome.tabs.get(oldTabId);
    const siblings = await chrome.tabs.query({ windowId: tab.windowId });
    if (siblings.length === 1 && siblings[0].id === oldTabId) {
      await chrome.windows.remove(tab.windowId);
    }
  } catch {}
}

async function createAgentWorkspaceTab(url) {
  return createBackgroundTab(url, await getLastFocusedWindowId());
}

/**
 * Open a background tab. `active` only when the caller asked for foreground.
 */
async function createSilentTab(url, { active = false } = {}) {
  const tab = await createAgentWorkspaceTab(url);
  if (active && tab?.id) {
    await chrome.tabs.update(tab.id, { active: true });
    if (tab.windowId) {
      await chrome.windows.update(tab.windowId, { focused: true });
    }
  }
  return tab;
}

async function relocateAgentIfNeeded(key, preferUrl) {
  const current = getAgentTab(key);
  if (!current || !(await tabExists(current))) return null;
  const userWindowId = await getLastFocusedWindowId();
  const agentWindowId = await getTabWindowId(current);

  // Leftover isolated window from 0.3.39: move work back into the user's window.
  if (userWindowId && agentWindowId && agentWindowId !== userWindowId) {
    const created = await createBackgroundTab(preferUrl, userWindowId);
    await setAgentTab(key, created.id);
    waitTabComplete(created.id).then(() => markAgentTabTitle(created.id));
    await closeAbandonedAgentWindow(current);
    return created.id;
  }

  return current;
}

/**
 * Resolve the dedicated silent agent tab (background tab in the user's window).
 */
async function ensureAgentTab(key, preferUrl) {
  const relocated = await relocateAgentIfNeeded(key, preferUrl);
  if (relocated) return relocated;
  // The user took this agent's last tab; pick up where the agent left off.
  const resume = takeovers.get(key);
  if (resume && !preferUrl) preferUrl = resume.url;

  if (key === DEFAULT_AGENT) {
    const user = await getUserFacingTab();
    const userWindowId = await getLastFocusedWindowId();
    const all = await chrome.tabs.query({});
    const found = all.find(
      (t) =>
        t.id &&
        t.id !== user?.id &&
        !isAgentTab(t.id) &&
        t.title &&
        t.title.includes(AGENT_TAB_TITLE_MARK) &&
        (userWindowId == null || t.windowId === userWindowId)
    );
    if (found?.id) {
      await setAgentTab(key, found.id);
      return found.id;
    }
  }

  const tab = await createAgentWorkspaceTab(preferUrl);
  await setAgentTab(key, tab.id);
  waitTabComplete(tab.id).then(() => markAgentTabTitle(tab.id));
  return tab.id;
}

/**
 * Pin a tab as the agent workspace. If it is a tab the user is looking at,
 * clone to a background tab in the same window instead of taking theirs.
 */
async function adoptAgentTab(key, tabId, preferUrl) {
  // The agent's own tab stays its own even while the user watches it.
  if (tabId && getAgentTab(key) === tabId) return tabId;
  if (tabId && (await isUserLookingAtTab(tabId))) {
    let url = preferUrl;
    if (!url) {
      try {
        const tab = await chrome.tabs.get(tabId);
        if (tab.url && !isRestrictedUrl(tab.url)) url = tab.url;
      } catch {}
    }
    const created = await createAgentWorkspaceTab(url);
    await setAgentTab(key, created.id);
    if (url) await waitTabComplete(created.id);
    waitTabComplete(created.id).then(() => markAgentTabTitle(created.id));
    return created.id;
  }
  if (tabId && (await tabExists(tabId))) {
    await setAgentTab(key, tabId);
    return tabId;
  }
  return ensureAgentTab(key, preferUrl);
}

/** Resolve work tab: explicit tabId > this agent's tab. Never defaults to user active tab. */
async function resolveWorkTabId(args = {}) {
  // useActive: true only if caller explicitly wants current tab (rare).
  if (args.useActive) {
    const active = await getActiveTab();
    if (active?.id) return active.id;
  }
  if (args.tabId && (await tabExists(args.tabId))) {
    if (!(await isUserLookingAtTab(args.tabId))) return args.tabId;
  }
  return ensureAgentTab(agentKey(args), args.url);
}

async function enableAgentUi(tabId) {
  // Visible cursor + favicon overlay belong only on the dedicated agent tab.
  // Enabling them on the user's browsing tab steals the pointer and favicon.
  if (!isAgentTab(tabId) || capturingTabs.has(tabId)) return;
  try {
    await chrome.tabs.sendMessage(tabId, { type: 'agent-ui-enable', enabled: true, trusted: true }, TOP_FRAME);
  } catch {}
}

// tabs.sendMessage without frameId reaches every frame; subframes may run content.js too.
const TOP_FRAME = { frameId: 0 };
const CONTENT_SCRIPTS = ['agent-ui.js', 'vendor/aideui-palette.js', 'content.js'];
const CONTENT_SCRIPT_VERSION = chrome.runtime.getManifest().version;

async function ensureContentScript(tabId, opts = {}) {
  const agentUi = opts.agentUi !== false && isAgentTab(tabId);
  // Prefer ping-first so we do NOT re-inject content.js on every command.
  // Re-injection stacks message listeners and races cursor movement on SPA sites
  // like x.com. Stale builds (version mismatch) force a tab reload once.
  try {
    const ping = await chrome.tabs.sendMessage(tabId, { type: 'ping' }, TOP_FRAME);
    if (ping?.ok && ping.version && ping.version !== CONTENT_SCRIPT_VERSION) {
      try {
        await chrome.tabs.reload(tabId);
        await waitTabComplete(tabId);
      } catch {}
    } else {
      if (ping?.ok && !ping.palette) {
        try {
          await chrome.scripting.executeScript({
            target: { tabId },
            files: ['vendor/aideui-palette.js'],
          });
        } catch {}
      }
      if (ping?.ok) {
        if (agentUi) await enableAgentUi(tabId);
        return true;
      }
    }
  } catch {
    // not injected yet (or context invalidated after navigation)
  }

  try {
    await chrome.scripting.insertCSS({
      target: { tabId },
      files: ['agent-ui.css'],
    });
  } catch {}
  try {
    await chrome.scripting.executeScript({
      target: { tabId },
      files: CONTENT_SCRIPTS,
    });
  } catch {
    // page may block scripting
  }

  try {
    await chrome.tabs.sendMessage(tabId, { type: 'ping' }, TOP_FRAME);
    if (agentUi) await enableAgentUi(tabId);
    return true;
  } catch {
    return false;
  }
}

async function markAgentTabTitle(tabId) {
  // Enable agent UI via extension messaging (isolated world), not MAIN world.
  try {
    await ensureContentScript(tabId);
    await enableAgentUi(tabId);
  } catch {}
}

/** Snapshot refs from a subframe carry their frame: f3e12 → frameId 3. */
function frameIdFor(args = {}) {
  if (args.frameId != null && Number(args.frameId) > 0) return Number(args.frameId);
  const match = typeof args.selector === 'string' && args.selector.trim().match(/^@?f(\d+)e\d+$/);
  return match ? Number(match[1]) : 0;
}

async function pingFrame(tabId, frameId) {
  try {
    const ping = await chrome.tabs.sendMessage(tabId, { type: 'ping' }, { frameId });
    return !!ping?.ok;
  } catch {
    return false;
  }
}

/** Subframes get content.js only — no agent overlay or palette inside iframes. */
async function sendToFrame(tabId, frameId, message) {
  if (!(await pingFrame(tabId, frameId))) {
    try {
      await chrome.scripting.executeScript({
        target: { tabId, frameIds: [frameId] },
        files: ['content.js'],
      });
    } catch (err) {
      return { error: `Cannot inject into frame ${frameId}: ${err.message || err}` };
    }
    if (!(await pingFrame(tabId, frameId))) {
      return { error: `Frame ${frameId} did not answer. Run frames to list current frames.` };
    }
  }
  try {
    const result = await chrome.tabs.sendMessage(
      tabId,
      { ...message, args: { ...(message.args || {}), frameId } },
      { frameId }
    );
    return { frameId, ...(result || {}) };
  } catch (err) {
    return { error: err.message || `Frame ${frameId} message failed` };
  }
}

/** Every subframe (same- or cross-origin) with its url and, optionally, its text. */
async function listFrames(tabId, { textChars = 0 } = {}) {
  let results = [];
  try {
    results = await chrome.scripting.executeScript({
      target: { tabId, allFrames: true },
      args: [textChars],
      func: (maxChars) => {
        const text = (document.body && document.body.innerText) || '';
        return {
          url: location.href,
          title: document.title,
          textLength: text.length,
          ...(maxChars ? { text: text.slice(0, maxChars) } : {}),
        };
      },
    });
  } catch {
    return [];
  }
  return results
    .filter((item) => item.frameId !== 0 && item.result)
    .map((item) => ({ frameId: item.frameId, ...item.result }));
}

async function sendToTab(tabId, message) {
  const frameId = frameIdFor(message.args);
  if (frameId) return sendToFrame(tabId, frameId, message);
  const ok = await ensureContentScript(tabId, { agentUi: isAgentTab(tabId) });
  if (!ok) return { error: 'Cannot inject content script on this page (chrome:// or blocked)' };
  // Cursor overlay only on the dedicated agent tab — never the user's page.
  if (isAgentTab(tabId)) await enableAgentUi(tabId);
  try {
    return await chrome.tabs.sendMessage(tabId, message, TOP_FRAME);
  } catch (err) {
    // One retry after re-inject (common after x.com full navigations).
    try {
      await chrome.scripting.insertCSS({
        target: { tabId },
        files: ['agent-ui.css'],
      });
    } catch {}
    try {
      await chrome.scripting.executeScript({
        target: { tabId },
        files: CONTENT_SCRIPTS,
      });
    } catch {}
    try {
      await enableAgentUi(tabId);
      return await chrome.tabs.sendMessage(tabId, message, TOP_FRAME);
    } catch (err2) {
      return { error: err2.message || err.message || 'Content script message failed' };
    }
  }
}

async function attachDebugger(tabId, { allowFocusSteal = false } = {}) {
  // Attaching the debugger activates the tab and brings Chrome forward on macOS.
  if (!allowFocusSteal) return false;
  if (!tabId || !chrome.debugger?.attach) return false;
  if (debuggerTabs.has(tabId)) return true;
  try {
    await chrome.debugger.attach({ tabId }, '1.3');
    debuggerTabs.add(tabId);
    return true;
  } catch (err) {
    const msg = String(err?.message || err);
    if (/already attached/i.test(msg)) {
      debuggerTabs.add(tabId);
      return true;
    }
    return false;
  }
}

async function detachDebugger(tabId) {
  if (!tabId || !debuggerTabs.has(tabId)) return;
  try {
    await chrome.debugger.detach({ tabId });
  } catch {}
  debuggerTabs.delete(tabId);
}

if (chrome.debugger?.onDetach) {
  chrome.debugger.onDetach.addListener((source) => {
    if (source?.tabId != null) debuggerTabs.delete(source.tabId);
  });
}

async function cdpSend(tabId, method, params) {
  return chrome.debugger.sendCommand({ tabId }, method, params || {});
}

/** tabId → time of the agent's last CDP input; those events are trusted too. */
const agentTrustedInputAt = new Map();

async function cdpClick(tabId, x, y) {
  agentTrustedInputAt.set(tabId, Date.now());
  const point = { x: Math.round(x), y: Math.round(y) };
  await cdpSend(tabId, 'Input.dispatchMouseEvent', { type: 'mouseMoved', ...point });
  await cdpSend(tabId, 'Input.dispatchMouseEvent', {
    type: 'mousePressed',
    button: 'left',
    clickCount: 1,
    ...point,
  });
  await cdpSend(tabId, 'Input.dispatchMouseEvent', {
    type: 'mouseReleased',
    button: 'left',
    clickCount: 1,
    ...point,
  });
}

async function clickViaCdpOrDom(tabId, args) {
  const prepared = await sendToTab(tabId, {
    type: 'dom',
    command: 'prepareClick',
    args,
  });
  if (prepared?.error) return prepared;
  // prepareClick coordinates are relative to the subframe; CDP needs top-level ones.
  if (prepared?.x == null || prepared?.y == null || frameIdFor(args)) {
    return sendToTab(tabId, { type: 'dom', command: 'click', args });
  }
  // debugger.attach + CDP mouse events activate the target tab and bring
  // Chrome to the front on macOS. Only use them when the user asked to
  // take over (foreground / focus / useActive).
  if (wantsForeground(args)) {
    const attached = await attachDebugger(tabId, { allowFocusSteal: true });
    if (attached) {
      try {
        await cdpClick(tabId, prepared.x, prepared.y);
        return {
          ok: true,
          via: 'cdp',
          selector: args.selector,
          tag: prepared.tag,
          x: prepared.x,
          y: prepared.y,
        };
      } catch {}
    }
  }
  const result = await sendToTab(tabId, { type: 'dom', command: 'click', args });
  return { ...result, via: 'dom' };
}

async function handleCommand(command, args) {
  const result = await runBridgeCommand(command, args);
  // Tell the agent once that its old tab is gone, so it knows refs and page state reset.
  const key = agentKey(args);
  const takeover = takeovers.get(key);
  if (takeover && result && typeof result === 'object' && getAgentTab(key) && getAgentTab(key) !== takeover.tabId) {
    takeovers.delete(key);
    result.tookOver = {
      tabId: takeover.tabId,
      note: 'The user started using your previous tab, so it is theirs now. You are on a new tab; page state and refs start fresh.',
    };
  }
  return result;
}

async function runBridgeCommand(command, args) {
  // Keep upload payloads out of the side-panel log.
  logAction({
    command,
    args: Array.isArray(args.files) ? { ...args, files: args.files.map((file) => file.name) } : args,
  });
  if (
    command === 'release' ||
    command === 'release-agent-ui' ||
    command === 'releaseAgentUi' ||
    command === 'agent-idle'
  ) {
    await releaseAgentUiNow();
    return { ok: true, released: true };
  }

  const keepAlive = !READONLY_COMMANDS.has(command);
  if (keepAlive) noteAgentActivity();
  // Isolation model: never attach debugger or restore tabs after a silent
  // command. Correcting focus with tabs.update({ active: true }) is itself a steal.
  const silent = keepAlive && !wantsForeground(args);
  const key = agentKey(args);
  if (silent && getAgentTab(key)) {
    await detachDebugger(getAgentTab(key));
  }
  try {
    switch (command) {
      case 'status': {
        const userTab = await getActiveTab();
        const agentTabId = getAgentTab(key);
        let agent = null;
        if (agentTabId && (await tabExists(agentTabId))) {
          try {
            agent = await chrome.tabs.get(agentTabId);
          } catch {}
        }
        return {
          connected,
          port,
          silent: true,
          lastPick,
          lastPlace,
          agent: key,
          agentTabId: agentTabId || null,
          agentTabs: Object.fromEntries(agentTabs),
          agentTab: agent
            ? { id: agent.id, url: agent.url, title: agent.title, active: agent.active }
            : null,
          // activeTab kept for compatibility = user-facing tab (NOT work target)
          activeTab: userTab
            ? { id: userTab.id, url: userTab.url, title: userTab.title }
            : null,
          userTab: userTab
            ? { id: userTab.id, url: userTab.url, title: userTab.title }
            : null,
        };
      }

      case 'tabs': {
        const tabs = await chrome.tabs.query({});
        return {
          agentTabId: getAgentTab(key),
          tabs: tabs.map((t) => ({
            id: t.id,
            url: t.url,
            title: t.title,
            active: t.active,
            windowId: t.windowId,
            isAgent: isAgentTab(t.id),
            ...(isAgentTab(t.id) ? { agent: agentKeyOfTab(t.id) } : {}),
          })),
        };
      }

      case 'goto': {
        const url = args.url;
        if (!url) return { error: 'url required' };
        // foreground only when explicitly requested
        const foreground = !!args.foreground || !!args.focus;
        const tabId = await resolveWorkTabId({ ...args, url });
        const navigated = waitNavigation(tabId);
        // Never force active:true unless foreground
        const tab = await chrome.tabs.update(tabId, {
          url,
          ...(foreground ? { active: true } : {}),
        });
        // Only adopt as dedicated agent tab when not a one-off useActive target.
        // useActive means "operate user's current tab this once" — do not permanently
        // hijack that tab as the silent agent workspace.
        if (!args.useActive) {
          const adopted = await adoptAgentTab(key, tab.id, url);
          if (adopted !== tab.id) {
            await chrome.tabs.update(adopted, { url });
            await waitTabComplete(adopted);
            await markAgentTabTitle(adopted);
            await ensureContentScript(adopted);
            return {
              tabId: adopted,
              url,
              silent: !foreground,
              agent: true,
              useActive: false,
            };
          }
          await navigated;
          await markAgentTabTitle(tab.id);
        } else {
          await navigated;
        }
        await ensureContentScript(tab.id);
        const landed = await chrome.tabs.get(tab.id).catch(() => tab);
        return {
          tabId: tab.id,
          url: landed.url || url,
          silent: !foreground,
          agent: !args.useActive,
          useActive: !!args.useActive,
        };
      }

      case 'newtab': {
        // Default silent tab: background tab in the existing window.
        const foreground = !!args.foreground || !!args.focus;
        const tab = await createSilentTab(args.url, { active: foreground });
        await setAgentTab(key, tab.id);
        if (args.url) await waitTabComplete(tab.id);
        await markAgentTabTitle(tab.id);
        await ensureContentScript(tab.id);
        return {
          tabId: tab.id,
          url: tab.url,
          silent: !foreground,
          agent: true,
        };
      }

      case 'activate': {
        // By default: pin agentTabId only, do NOT steal UI focus.
        // Pass focus:true / foreground:true to actually bring tab to front.
        const wantFocus = !!args.focus || !!args.foreground;
        const requested = args.tabId || (await ensureAgentTab(key));
        let tabId;
        if (wantFocus || args.adopt) {
          await setAgentTab(key, requested);
          tabId = requested;
        } else {
          tabId = await adoptAgentTab(key, requested);
        }
        if (wantFocus) {
          const tab = await chrome.tabs.update(tabId, { active: true });
          if (tab.windowId) {
            await chrome.windows.update(tab.windowId, { focused: true });
          }
          return {
            tabId: tab.id,
            url: tab.url,
            title: tab.title,
            focused: true,
          };
        }
        const tab = await chrome.tabs.get(tabId);
        return {
          tabId: tab.id,
          url: tab.url,
          title: tab.title,
          focused: false,
          note: 'agent tab selected without stealing focus',
        };
      }

      case 'reload-extension': {
        // Unpacked dev installs: pick up a new build without chrome://extensions.
        setTimeout(() => chrome.runtime.reload(), 100);
        return { ok: true, reloading: true, version: chrome.runtime.getManifest().version };
      }

      case 'forget-agent': {
        // The bridge says this agent is gone: close its tab unless the user is on it.
        const tabId = getAgentTab(key);
        if (!tabId || args.agent == null) return { ok: true, closed: false };
        agentTabs.delete(key);
        takeovers.delete(key);
        await saveAgentTabs();
        if (await isUserLookingAtTab(tabId)) {
          await disableAgentUi(tabId);
          await tellTab(tabId, { type: 'agent-tab', agent: false });
          return { ok: true, closed: false, tabId };
        }
        await chrome.tabs.remove(tabId).catch(() => {});
        return { ok: true, closed: true, tabId };
      }

      case 'close-tab': {
        const tabId = Number(args.tabId) || getAgentTab(key);
        if (!tabId || !(await tabExists(tabId))) return { error: 'No such tab' };
        await chrome.tabs.remove(tabId);
        return { ok: true, closed: tabId };
      }

      case 'focus': {
        // Explicit focus only
        const tabId = args.tabId || getAgentTab(key);
        if (!tabId) return { error: 'no tab to focus' };
        const tab = await chrome.tabs.update(tabId, { active: true });
        if (tab.windowId) {
          await chrome.windows.update(tab.windowId, { focused: true });
        }
        return { tabId: tab.id, url: tab.url, focused: true };
      }

      case 'reload': {
        const tabId = await resolveWorkTabId(args);
        await chrome.tabs.reload(tabId);
        await waitTabComplete(tabId);
        return { tabId };
      }

      case 'url':
      case 'title': {
        const tabId = await resolveWorkTabId(args);
        const tab = await chrome.tabs.get(tabId);
        return { tabId: tab.id, url: tab.url, title: tab.title };
      }

      case 'paste': {
        // Robust text entry for React/contenteditable (e.g. X compose)
        const tabId = await resolveWorkTabId(args);
        const tab = { id: tabId };
        if (!tab?.id) return { error: 'No tab' };
        const text = args.text ?? '';
        let selector = args.selector || 'div[role=textbox]';
        if (frameIdFor(args)) return { tabId, error: 'paste does not reach iframes. Use fill with the frame ref.' };
        await ensureContentScript(tabId);
        // The MAIN-world paste below only understands CSS; turn a snapshot ref into one.
        if (/^@?(f\d+)?e\d+$/.test(selector)) {
          const resolved = await sendToTab(tabId, { type: 'dom', command: 'resolve', args: { selector } });
          if (resolved?.error) return { tabId, ...resolved };
          selector = resolved.selector;
        }
        // Contract: always move the visible cursor onto the field and click
        // it via the content-script path before any paste side-effects.
        try {
          await sendToTab(tabId, {
            type: 'dom',
            command: 'click',
            args: { selector },
          });
        } catch {}
        try {
          const [{ result }] = await chrome.scripting.executeScript({
            target: { tabId: tab.id },
            world: 'MAIN',
            args: [selector, text],
            func: async (sel, value) => {
              const el = document.querySelector(sel);
              if (!el) return { error: `Element not found: ${sel}` };
              // Field was already clicked by content-script humanClick.
              // Skip focus() unless this window is frontmost — otherwise macOS
              // brings Chrome to the front (hidden tabs AND unfocused windows).
              if (
                document.hasFocus() &&
                !document.hidden &&
                document.visibilityState !== 'hidden'
              ) {
                try {
                  el.focus({ preventScroll: true });
                } catch {
                  try { el.focus(); } catch {}
                }
              }
              await new Promise((r) => setTimeout(r, 40));
              try {
                document.execCommand('selectAll', false, null);
                document.execCommand('delete', false, null);
              } catch {}
              // Prefer paste into page main world so React picks it up
              try {
                const dt = new DataTransfer();
                dt.setData('text/plain', value);
                el.dispatchEvent(
                  new ClipboardEvent('paste', {
                    bubbles: true,
                    cancelable: true,
                    clipboardData: dt,
                  })
                );
              } catch {}
              // insertText fallback
              const current = (el.innerText || el.value || '').trim();
              if (!current) {
                try {
                  document.execCommand('insertText', false, value);
                } catch {
                  if ('value' in el) el.value = value;
                  else el.textContent = value;
                }
                el.dispatchEvent(
                  new InputEvent('input', {
                    bubbles: true,
                    data: value,
                    inputType: 'insertText',
                  })
                );
              }
              await new Promise((r) => setTimeout(r, 80));
              const out = el.innerText || el.value || '';
              return { ok: true, value: out.slice(0, 500), len: out.length };
            },
          });
          return { tabId: tab.id, ...(result || {}) };
        } catch (err) {
          return { tabId: tab.id, error: err.message || String(err) };
        }
      }

      case 'click': {
        const tabId = await resolveWorkTabId(args);
        if (!tabId) return { error: 'No tab' };
        const result = await clickViaCdpOrDom(tabId, args);
        return { tabId, ...result };
      }

      case 'fill':
      case 'type': {
        const tabId = await resolveWorkTabId(args);
        if (!tabId) return { error: 'No tab' };
        if (args.selector || (args.x != null && args.y != null)) {
          const clicked = await clickViaCdpOrDom(tabId, args);
          if (clicked?.error) return { tabId, ...clicked };
        }
        const result = await sendToTab(tabId, {
          type: 'dom',
          command,
          args: { ...args, skipClick: true },
        });
        return { tabId, ...result };
      }

      case 'text':
      case 'snapshot':
      case 'press':
      case 'scroll':
      case 'wait':
      case 'exists':
      case 'select':
      case 'upload':
      case 'resolve':
      case 'getValue': {
        // DOM ops always use agent/work tab — never user's active tab by default
        const tabId = await resolveWorkTabId(args);
        if (!tabId) return { error: 'No tab' };
        if (command === 'wait' && args.urlIncludes) {
          await waitTabUrl(tabId, args.urlIncludes, args.timeoutMs || 15000);
        }
        const result = await sendToTab(tabId, {
          type: 'dom',
          command,
          args,
        });
        // Top-frame reads point at iframes so their content is not silently missed.
        if ((command === 'text' || command === 'snapshot') && !frameIdFor(args) && !result.error) {
          const frames = await listFrames(tabId, { textChars: command === 'text' ? 4000 : 0 });
          if (frames.length) {
            result.frames = frames;
            result.framesHint =
              command === 'snapshot'
                ? 'Elements inside iframes are not listed. Run snapshot with frameId to get their refs.'
                : 'iframe text is listed per frame (first 4000 chars). Pass frameId for the full text.';
          }
        }
        return { tabId, ...result };
      }

      case 'console':
      case 'network': {
        const tabId = await resolveWorkTabId(args);
        if (!tabId) return { error: 'No tab' };
        const frameId = frameIdFor(args);
        const install = await runInPage(tabId, frameId, installPageMonitor);
        const data = await runInPage(tabId, frameId, readPageMonitor, [
          command,
          {
            clear: !!args.clear,
            failed: !!args.failed,
            level: args.level || null,
            limit: Number(args.limit) || 100,
          },
        ]);
        return {
          tabId,
          ...(frameId ? { frameId } : {}),
          ...data,
          ...(install?.already
            ? {}
            : { note: 'Capture started just now. Run reload to record the page load as well.' }),
        };
      }

      case 'eval': {
        const tabId = await resolveWorkTabId(args);
        if (!tabId) return { error: 'No tab' };
        const code = String(args.expression ?? args.code ?? '');
        if (!code.trim()) return { error: 'expression required' };
        const frameId = frameIdFor(args);
        const result = frameId ? await evaluateInFrame(tabId, frameId, code) : await evaluateInPage(tabId, code);
        return { tabId, ...(frameId ? { frameId } : {}), ...result };
      }

      case 'frames': {
        const tabId = await resolveWorkTabId(args);
        if (!tabId) return { error: 'No tab' };
        return { tabId, frames: await listFrames(tabId) };
      }

      case 'screenshot': {
        // await so a rejection lands in the catch below instead of dropping the reply.
        return await takeScreenshot(args);
      }

      case 'start-pick':
      case 'startPick': {
        return startPickerOnUserTab();
      }

      case 'start-annotate':
      case 'startAnnotate': {
        return startAnnotateOnUserTab();
      }

      case 'start-place':
      case 'startPlace': {
        return startPlaceOnUserTab(args.component || args);
      }

      case 'cancel-pick':
      case 'cancelPick':
      case 'cancel-place':
      case 'cancelPlace': {
        const tab = await getUserFacingTab();
        if (!tab?.id) return { cancelled: true };
        try {
          await chrome.tabs.sendMessage(tab.id, { type: 'place-cancel' }, TOP_FRAME);
        } catch {}
        await savePendingPlaces(tab.id, null);
        return { cancelled: true };
      }

      case 'last-pick':
      case 'lastPick': {
        return { pick: lastPick };
      }

      case 'last-place':
      case 'lastPlace': {
        const places = Array.isArray(lastPlace?.places)
          ? lastPlace.places
          : lastPlace?.component
            ? [lastPlace]
            : [];
        return {
          place: lastPlace?.place || lastPlace,
          places,
          layout: lastPlace?.layout || null,
        };
      }

      // focus element inside page (not browser tab focus)
      case 'focusElement': {
        const tabId = await resolveWorkTabId(args);
        const result = await sendToTab(tabId, {
          type: 'dom',
          command: 'focus',
          args,
        });
        return { tabId, ...result };
      }

      default:
        return { error: `Unknown command: ${command}` };
    }
  } catch (err) {
    return { error: err.message || String(err) };
  } finally {
    // Drop cursor + MutationObservers once the tool burst is over.
    if (keepAlive) scheduleAgentUiRelease();
  }
}

/**
 * Resolve once the tab has started a new load and finished it. Plain
 * waitTabComplete can return at once on the old page's "complete" status,
 * before a background tab even begins navigating.
 */
function waitNavigation(tabId, timeoutMs = 30000) {
  return new Promise((resolve) => {
    let started = false;
    const finish = () => {
      clearTimeout(timer);
      chrome.tabs.onUpdated.removeListener(listener);
      resolve();
    };
    const timer = setTimeout(finish, timeoutMs);
    const listener = (id, info) => {
      if (id !== tabId) return;
      if (info.status === 'loading') started = true;
      else if (info.status === 'complete' && started) finish();
    };
    chrome.tabs.onUpdated.addListener(listener);
  });
}

function waitTabComplete(tabId, timeoutMs = 30000) {
  return new Promise((resolve) => {
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      chrome.tabs.onUpdated.removeListener(listener);
      resolve();
    };
    const timer = setTimeout(finish, timeoutMs);
    const listener = (id, info) => {
      if (id === tabId && info.status === 'complete') {
        clearTimeout(timer);
        finish();
      }
    };
    chrome.tabs.onUpdated.addListener(listener);
    chrome.tabs.get(tabId).then((t) => {
      if (t.status === 'complete') {
        clearTimeout(timer);
        finish();
      }
    }).catch(finish);
  });
}

function waitTabUrl(tabId, includes, timeoutMs) {
  return new Promise((resolve, reject) => {
    const start = Date.now();
    const tick = async () => {
      try {
        const tab = await chrome.tabs.get(tabId);
        if (tab.url && tab.url.includes(includes)) return resolve(tab.url);
      } catch {}
      if (Date.now() - start > timeoutMs) return reject(new Error('wait url timeout'));
      setTimeout(tick, 300);
    };
    tick();
  });
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (sender.id !== chrome.runtime.id) return;

  // Content script asks if this tab is the silent agent tab
  if (msg.type === 'amIAgentTab') {
    // While a screenshot runs, say no, so a late re-enable cannot put the cursor back in the shot.
    const isAgent = isAgentTab(sender.tab?.id) && !capturingTabs.has(sender.tab?.id);
    sendResponse({ isAgent, agentTabId: isAgent ? sender.tab.id : null });
    return true;
  }

  if (msg.type === 'user-took-over') {
    const tabId = sender.tab?.id;
    const ownInput = Date.now() - (agentTrustedInputAt.get(tabId) || 0) < 1500;
    if (tabId && isAgentTab(tabId) && !ownInput) releaseToUser(tabId, msg.url).catch(() => {});
    sendResponse({ ok: true });
    return true;
  }

  if (msg.type === 'getStatus') {
    sendResponse({
      connected,
      port,
      hasToken: !!token,
      lastError,
      lastPick,
      lastPlace,
      agentTabId: getAgentTab(),
      silent: true,
      log: actionLog.slice(0, 20),
    });
    return true;
  }

  if (msg.type === 'pageContext') {
    getPageContext({ screenshot: msg.screenshot === true }).then(sendResponse);
    return true;
  }

  if (msg.type === 'elementCrop') {
    (async () => {
      let pick = msg.pick || null;
      if (msg.enrich !== false && pick?.selector) {
        pick = await enrichPick(pick);
      }
      const screenshot = pick ? await captureElementCrop(pick, msg.opts || {}) : null;
      sendResponse({ pick, screenshot });
    })().catch(() => sendResponse({ pick: msg.pick || null, screenshot: null }));
    return true;
  }

  if (msg.type === 'startPick') {
    startPickerOnUserTab().then(sendResponse);
    return true;
  }

  if (msg.type === 'startAnnotate') {
    startAnnotateOnUserTab().then(sendResponse);
    return true;
  }

  if (msg.type === 'startPlace') {
    startPlaceOnUserTab(msg.component).then(sendResponse);
    return true;
  }

  if (msg.type === 'cancelPick' || msg.type === 'cancelPlace') {
    handleCommand('cancel-pick', {}).then(sendResponse);
    return true;
  }

  if (msg.type === 'releaseAgentUi') {
    releaseAgentUiNow().then(() => sendResponse({ ok: true })).catch(() => sendResponse({ ok: false }));
    return true;
  }

  if (msg.type === 'getLastPick') {
    sendResponse({ pick: lastPick });
    return true;
  }

  if (msg.type === 'getLastPlace') {
    sendResponse({ place: lastPlace });
    return true;
  }

  if (msg.type === 'picker-result' && msg.pick) {
    saveLastPick(msg.pick).then(() => sendResponse({ ok: true }));
    return true;
  }

  if (msg.type === 'place-preview' && (msg.place || msg.places?.length)) {
    const tabId = sender.tab?.id;
    const place = msg.place ? { ...msg.place, tabId } : null;
    const places = Array.isArray(msg.places)
      ? msg.places.map((item) => ({ ...item, tabId }))
      : place
        ? [place]
        : [];
    savePendingPlaces(tabId, {
      url: sender.tab?.url || places[0]?.url || '',
      places,
      layout: msg.layout || null,
    }).catch(() => {});
    chrome.runtime.sendMessage({
      type: 'placePreview',
      place: places[places.length - 1] || place,
      places,
      layout: msg.layout || null,
    }).catch(() => {});
    sendResponse({ ok: true, place, places });
    return true;
  }

  if (msg.type === 'place-dismiss') {
    savePendingPlaces(sender.tab?.id, null).catch(() => {});
    chrome.runtime.sendMessage({ type: 'placeDismiss' }).catch(() => {});
    sendResponse({ ok: true });
    return true;
  }

  if (msg.type === 'place-restore-request') {
    loadPendingPlaces(sender.tab?.id).then((saved) => {
      const same = saved?.url && pageKey(saved.url) === pageKey(msg.url || sender.tab?.url || '');
      sendResponse({ places: same ? saved.places : [] });
    }).catch(() => sendResponse({ places: [] }));
    return true;
  }

  if (msg.type === 'getPendingPlaces') {
    (async () => {
      const tab = await getUserFacingTab();
      const saved = tab?.id ? await loadPendingPlaces(tab.id) : null;
      sendResponse({ places: saved?.places || [], layout: saved?.layout || null });
    })();
    return true;
  }

  if (msg.type === 'place-result' && msg.place) {
    saveLastPlace(msg.place).then(() => sendResponse({ ok: true }));
    return true;
  }

  if (msg.type === 'commitPlace' && (msg.places?.length || msg.place)) {
    (async () => {
      let places = Array.isArray(msg.places) && msg.places.length ? msg.places : [msg.place];
      let layout = msg.layout || null;
      const tabId = places[0]?.tabId || msg.place?.tabId || (await getUserFacingTab())?.id;
      if (tabId) {
        try {
          const snap = await chrome.tabs.sendMessage(tabId, { type: 'place-commit' }, TOP_FRAME);
          if (snap?.places?.length) places = snap.places;
          if (snap?.layout) layout = snap.layout;
        } catch {}
        await savePendingPlaces(tabId, null);
      }
      await saveLastPlace({
        places,
        place: places[0],
        layout,
        placedAt: new Date().toISOString(),
      });
      sendResponse({ ok: true, places, layout });
    })();
    return true;
  }

  if (msg.type === 'setConfig') {
    saveConfig({
      port: msg.port != null ? Number(msg.port) : undefined,
      token: msg.token != null ? msg.token : undefined,
    }).then(() => {
      if (ws) {
        try {
          ws.close();
        } catch {}
      }
      connect();
      sendResponse({ ok: true });
    });
    return true;
  }

  if (msg.type === 'reconnect') {
    if (ws) {
      try {
        ws.close();
      } catch {}
    }
    connect();
    sendResponse({ ok: true });
    return true;
  }
});

if (chrome.sidePanel?.setPanelBehavior) {
  chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }).catch(() => {});
}

const USER_TRANSITIONS = new Set(['typed', 'auto_bookmark', 'keyword', 'generated']);

// Start console/network capture as soon as the agent tab commits a new page.
chrome.webNavigation?.onCommitted.addListener((details) => {
  if (!isAgentTab(details.tabId) || details.frameId !== 0) return;
  const qualifiers = details.transitionQualifiers || [];
  // Address bar, bookmarks and back/forward are the user, not the agent.
  if (USER_TRANSITIONS.has(details.transitionType) || qualifiers.includes('forward_back') || qualifiers.includes('from_address_bar')) {
    releaseToUser(details.tabId, null).catch(() => {});
    return;
  }
  if (isRestrictedUrl(details.url)) return;
  runInPage(details.tabId, 0, installPageMonitor).catch(() => {});
});

chrome.tabs.onRemoved.addListener((tabId) => {
  savePendingPlaces(tabId, null).catch(() => {});
  const owner = agentKeyOfTab(tabId);
  if (owner) {
    agentTabs.delete(owner);
    saveAgentTabs().catch(() => {});
  }
});

// Keep service worker from dying forever without reconnect attempts
chrome.alarms.create('bridge-keepalive', { periodInMinutes: 0.5 });
chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === 'bridge-keepalive') {
    if (!ws || ws.readyState === WebSocket.CLOSED || ws.readyState === WebSocket.CLOSING) {
      connect();
    } else if (ws.readyState === WebSocket.OPEN) {
      try {
        ws.send(JSON.stringify({ type: 'ping' }));
      } catch {}
    }
  }
});

loadConfig().then(() => {
  chrome.action.setBadgeText({ text: '' }).catch(() => {});
  connect();
});
