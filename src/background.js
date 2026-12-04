/**
 * Media Grabber - background service worker (Manifest V3)
 *
 * Responsibilities:
 *   - Observe network responses, page-data announcements, MSE captures and
 *     <video> element reports, and fold them into one entry per video
 *     (grouping logic lives in src/lib/engine-*.js).
 *   - Persist per-tab state in storage.session: MV3 workers die when idle.
 *   - Answer popup queries, keep the toolbar badge and context menu in sync.
 */

importScripts("lib/engine-url.js", "lib/engine-grouping.js");

const E = self.MGEngine;

const BADGE_COLOR = "#4f46e5";
const SAVE_DELAY_MS = 1500;
const VIEW_DELAY_MS = 300;
// Give the page hook a moment to hand over manifest text before fetching it ourselves.
const FETCH_DELAY_MS = 1200;
const MAX_MANIFEST_CHARS = 4 * 1024 * 1024;
const STORE_PREFIX = "tab:";
const MENU_VIDEO = "mg-video";
const MENU_AUDIO = "mg-audio";
const SAVER_PAGE = "src/stream-download.html";

// ---------------------------------------------------------------------------
// State: tabId -> engine tab state (plain JSON object)
// ---------------------------------------------------------------------------

const tabs = new Map();
const ready = restore();

async function restore() {
  try {
    const all = await chrome.storage.session.get(null);
    for (const [k, v] of Object.entries(all)) {
      if (k.startsWith(STORE_PREFIX) && v && v.videos) tabs.set(Number(k.slice(STORE_PREFIX.length)), v);
    }
  } catch {
    /* start empty */
  }
}

function getTab(tabId, create) {
  let t = tabs.get(tabId);
  if (t || !create) return t;
  t = E.createTab("", "", Date.now());
  tabs.set(tabId, t);
  // First sighting of this tab in this worker: learn its page URL and title.
  chrome.tabs.get(tabId, (info) => {
    if (chrome.runtime.lastError || !info || tabs.get(tabId) !== t) return;
    if (!t.pageUrl && info.url) {
      t.pageUrl = info.url;
      if (E.isBlockedUrl(info.url)) {
        tabs.set(tabId, E.createTab(info.url, info.title, Date.now()));
        changed(tabId);
        return;
      }
    }
    if (!t.title && info.title) E.setTitle(t, info.title);
    changed(tabId);
  });
  return t;
}

const dirty = new Set();
let saveTimer = null;

/** Mark a tab's state as changed: persist (debounced) and refresh badge/menu. */
function changed(tabId) {
  dirty.add(tabId);
  if (!saveTimer) saveTimer = setTimeout(flush, SAVE_DELAY_MS);
  scheduleView(tabId);
}

function flush() {
  saveTimer = null;
  const set = {};
  const remove = [];
  for (const id of dirty) {
    const t = tabs.get(id);
    if (t) {
      E.prune(t);
      set[STORE_PREFIX + id] = t;
    } else {
      remove.push(STORE_PREFIX + id);
    }
  }
  dirty.clear();
  if (Object.keys(set).length) chrome.storage.session.set(set).catch(() => {});
  if (remove.length) chrome.storage.session.remove(remove).catch(() => {});
}

// ---------------------------------------------------------------------------
// Badge + context menu
// ---------------------------------------------------------------------------

const viewTimers = new Map();

function scheduleView(tabId) {
  if (viewTimers.has(tabId)) return;
  viewTimers.set(
    tabId,
    setTimeout(() => {
      viewTimers.delete(tabId);
      updateView(tabId);
    }, VIEW_DELAY_MS)
  );
}

function updateView(tabId) {
  const t = tabs.get(tabId);
  const count = t ? E.listVideos(t).length : 0;
  // Rejects for tabs that closed meanwhile.
  chrome.action.setBadgeText({ tabId, text: count ? String(count) : "" }).catch(() => {});
  chrome.action.setBadgeBackgroundColor({ tabId, color: BADGE_COLOR }).catch(() => {});
  refreshMenu(tabId);
}

function createMenus() {
  chrome.contextMenus.removeAll(() => {
    for (const [id, title] of [
      [MENU_VIDEO, "Download this video"],
      [MENU_AUDIO, "Download audio only"],
    ]) {
      chrome.contextMenus.create({ id, title, contexts: ["video", "page"], visible: false }, () => {
        void chrome.runtime.lastError;
      });
    }
    ready.then(() => refreshMenu(null));
  });
}

chrome.runtime.onInstalled.addListener(createMenus);
chrome.runtime.onStartup.addListener(createMenus);

/** Menu items are global, so they mirror the focused tab only. */
function refreshMenu(tabId) {
  chrome.tabs.query({ active: true, lastFocusedWindow: true }, ([tab]) => {
    if (chrome.runtime.lastError || !tab || (tabId != null && tab.id !== tabId)) return;
    const t = tabs.get(tab.id);
    const video = !!(t && E.planDownload(t, "video"));
    const audio = !!(t && E.planDownload(t, "audio"));
    chrome.contextMenus.update(MENU_VIDEO, { visible: video }, () => void chrome.runtime.lastError);
    chrome.contextMenus.update(MENU_AUDIO, { visible: audio }, () => void chrome.runtime.lastError);
  });
}

chrome.contextMenus.onClicked.addListener((info, tab) => {
  if (!tab || tab.id == null || tab.id < 0 || E.isBlockedUrl(tab.url)) return;
  ready.then(() => {
    const t = tabs.get(tab.id);
    if (!t) return;
    const mode = info.menuItemId === MENU_AUDIO ? "audio" : "video";
    runPlan(tab.id, E.planDownload(t, mode, { srcUrl: info.srcUrl }));
  });
});

/** Carry out a plan from E.planDownload. */
function runPlan(tabId, plan) {
  if (!plan) return;
  if (plan.action === "download") {
    // A filename Chrome rejects should not cost the download itself.
    chrome.downloads
      .download({ url: plan.url, filename: plan.filename })
      .catch(() => chrome.downloads.download({ url: plan.url }).catch(() => {}));
  } else if (plan.action === "saver") {
    const query = new URLSearchParams(plan.params).toString();
    chrome.tabs.create({ url: chrome.runtime.getURL(SAVER_PAGE) + "?" + query });
  } else if (plan.action === "capture") {
    // Captured bytes live in the page; the owning frame exports them.
    chrome.tabs.sendMessage(tabId, { type: "export-mse-stream", streamId: plan.streamId, name: plan.name, mode: plan.mode || "video" }, () => {
      void chrome.runtime.lastError;
    });
  }
}

// ---------------------------------------------------------------------------
// Network observation
// ---------------------------------------------------------------------------

/** Read a header value by (case-insensitive) name. */
function header(headers, name) {
  const lower = name.toLowerCase();
  return headers?.find((h) => h.name.toLowerCase() === lower)?.value ?? null;
}

chrome.webRequest.onHeadersReceived.addListener(
  (details) => {
    if (details.tabId < 0) return;
    if (E.isBlockedUrl(details.url) || E.isBlockedUrl(details.initiator)) return;
    const contentType = header(details.responseHeaders, "content-type") ?? "";
    if (!E.classify(details.url, contentType)) return; // cheap filter before touching state
    const request = {
      url: details.url,
      contentType,
      contentLength: parseInt(header(details.responseHeaders, "content-length"), 10),
      contentRange: header(details.responseHeaders, "content-range"),
      statusCode: details.statusCode,
    };
    ready.then(() => {
      const t = getTab(details.tabId, true);
      const r = E.observeRequest(t, request, Date.now());
      if (r.changed) changed(details.tabId);
      if (r.fetch) fetchManifest(details.tabId, r.fetch);
    });
  },
  { urls: ["<all_urls>"] },
  ["responseHeaders"]
);

const inflight = new Set();

/** Load a manifest the page itself loaded, so its renditions can be grouped. */
async function fetchManifest(tabId, url) {
  const key = tabId + " " + E.canonicalKey(url);
  if (inflight.has(key)) return;
  inflight.add(key);
  try {
    await new Promise((r) => setTimeout(r, FETCH_DELAY_MS));
    const t = tabs.get(tabId);
    if (!t || t.parsed[E.canonicalKey(url)]) return;
    const res = await fetch(url, { credentials: "include" });
    if (!res.ok) return;
    const text = (await res.text()).slice(0, MAX_MANIFEST_CHARS);
    // The tab may have navigated meanwhile; only apply to the same page state.
    if (tabs.get(tabId) === t && E.applyManifest(t, url, text, Date.now())) changed(tabId);
  } catch {
    /* cross-origin or auth-gated manifest: the page hook may still supply it */
  } finally {
    inflight.delete(key);
  }
}

// ---------------------------------------------------------------------------
// Messaging (content scripts + popup)
// ---------------------------------------------------------------------------

const PAGE_REPORTS = new Set(["dom-media", "hook-media", "mse-stream-update", "video-element"]);

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (!message || typeof message.type !== "string") return false;
  const fromTab = sender.tab && sender.tab.id != null ? sender.tab.id : null;

  if (PAGE_REPORTS.has(message.type)) {
    const blocked = fromTab == null || E.isBlockedUrl(sender.tab.url) || E.isBlockedUrl(sender.url);
    if (!blocked) ready.then(() => handlePageReport(fromTab, message));
    sendResponse({ ok: !blocked });
    return false;
  }

  switch (message.type) {
    case "get-media": {
      // The dev debug bridge asks from a content script without a tabId.
      const tabId = message.tabId ?? fromTab;
      ready.then(() => {
        const t = tabs.get(tabId);
        sendResponse({ videos: t ? E.listVideos(t) : [] });
      });
      return true;
    }

    case "clear-media": {
      const tabId = message.tabId ?? fromTab;
      ready.then(() => {
        const t = tabs.get(tabId);
        if (t) tabs.set(tabId, E.clearTab(t, Date.now()));
        changed(tabId);
        sendResponse({ ok: true });
      });
      return true;
    }
  }
  return false;
});

function handlePageReport(tabId, msg) {
  const t = getTab(tabId, true);
  if (t.blocked) return;
  const now = Date.now();
  let didChange = false;
  const fetches = [];
  const take = (r) => {
    if (r.changed) didChange = true;
    if (r.fetch) fetches.push(r.fetch);
  };

  if (msg.type === "dom-media") {
    // Elements present in the page; blob: sources are covered by MSE capture.
    for (const item of msg.items || []) {
      if (item && /^https?:/i.test(item.url) && E.classify(item.url, "")) {
        // Unused elements are recorded but stay hidden until played or seen loading.
        take(E.observeAnnounced(t, { url: item.url, kind: "file", confirmed: item.used !== false }, now));
      }
    }
  } else if (msg.type === "hook-media") {
    if (msg.item) take(E.observeAnnounced(t, msg.item, now));
  } else if (msg.type === "mse-stream-update") {
    didChange = E.observeCapture(t, msg.stream, now);
  } else if (msg.type === "video-element") {
    didChange = E.observeElement(t, msg.info, now);
  }

  if (didChange) changed(tabId);
  for (const url of fetches) fetchManifest(tabId, url);
}

// ---------------------------------------------------------------------------
// Page lifecycle
// ---------------------------------------------------------------------------

// A real main-frame navigation starts a fresh list.
chrome.webNavigation.onCommitted.addListener((d) => {
  if (d.frameId !== 0 || d.tabId < 0 || d.documentLifecycle === "prerender") return;
  ready.then(() => {
    const prev = tabs.get(d.tabId);
    const t = E.createTab(d.url, "", Date.now());
    if (prev) t.seq = prev.seq; // keep video ids unique across pages
    tabs.set(d.tabId, t);
    changed(d.tabId);
  });
});

// SPA route change: keep only what is still playing.
chrome.webNavigation.onHistoryStateUpdated.addListener((d) => {
  if (d.frameId !== 0 || d.tabId < 0) return;
  ready.then(() => {
    const t = tabs.get(d.tabId);
    if (!t) return;
    E.onHistoryChange(t, d.url, Date.now());
    changed(d.tabId);
  });
});

chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
  if (!changeInfo.title && !changeInfo.url) return;
  ready.then(() => {
    const t = tabs.get(tabId);
    if (!t) return;
    if (changeInfo.title) E.setTitle(t, changeInfo.title);
    // Fallback for URL changes webNavigation does not report (e.g. prerender activation).
    if (changeInfo.url && changeInfo.url !== t.pageUrl) E.onHistoryChange(t, changeInfo.url, Date.now());
    changed(tabId);
  });
});

chrome.tabs.onRemoved.addListener((tabId) => {
  ready.then(() => {
    tabs.delete(tabId);
    dirty.add(tabId);
    if (!saveTimer) saveTimer = setTimeout(flush, SAVE_DELAY_MS);
  });
});

chrome.tabs.onReplaced.addListener((addedTabId, removedTabId) => {
  ready.then(() => {
    tabs.delete(removedTabId);
    dirty.add(removedTabId);
    if (!saveTimer) saveTimer = setTimeout(flush, SAVE_DELAY_MS);
    scheduleView(addedTabId);
  });
});

chrome.tabs.onActivated.addListener(({ tabId }) => ready.then(() => refreshMenu(tabId)));
chrome.windows.onFocusChanged.addListener(() => ready.then(() => refreshMenu(null)));

// Recording is handled entirely in the dedicated recorder window (src/recorder.*),
// which owns its own audio capture, UI, and lifecycle.
