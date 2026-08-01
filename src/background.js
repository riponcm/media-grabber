/**
 * Media Grabber - background service worker (Manifest V3)
 *
 * Responsibilities:
 *   - Observe network responses and collect media URLs (audio, video, streams).
 *   - Receive DOM-detected media reported by the content script.
 *   - Maintain a per-tab list of unique media items.
 *   - Answer popup queries and keep the toolbar badge in sync.
 */

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

/** Directly downloadable media file extensions. */
const FILE_EXTENSIONS = /\.(mp3|m4a|aac|ogg|oga|opus|wav|flac|weba|mp4|m4v|webm|mov|mkv|avi|flv|3gp)(\?|#|$)/i;

/** Streaming playlist extensions (require FFmpeg to reassemble). */
const STREAM_EXTENSIONS = /\.(m3u8|mpd)(\?|#|$)/i;

/** Ignore "file" responses smaller than this (likely stream segments, not full media). */
const MIN_FILE_BYTES = 50 * 1024;

const BADGE_COLOR = "#4f46e5";

// ---------------------------------------------------------------------------
// State: tabId -> Map<url, MediaItem>
// ---------------------------------------------------------------------------

/**
 * @typedef {Object} MediaItem
 * @property {string} url
 * @property {"file"|"stream"|"blob"} kind
 * @property {string} type    Content-Type or element tag.
 * @property {?number} size   Bytes, if known.
 * @property {"network"|"dom"} source
 */

const mediaByTab = new Map();

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Determine the media kind for a URL + content type, or null if not media. */
function classify(url, contentType = "") {
  const ct = contentType.toLowerCase();
  if (STREAM_EXTENSIONS.test(url) || ct.includes("mpegurl") || ct.includes("dash+xml")) {
    return "stream";
  }
  if (FILE_EXTENSIONS.test(url) || ct.startsWith("audio/") || ct.startsWith("video/")) {
    return "file";
  }
  return null;
}

/** Add a media item to a tab's collection (deduplicated by URL). */
function addMedia(tabId, item) {
  if (tabId == null || tabId < 0) return;

  let collection = mediaByTab.get(tabId);
  if (!collection) {
    collection = new Map();
    mediaByTab.set(tabId, collection);
  }
  if (!collection.has(item.url)) {
    collection.set(item.url, item);
    updateBadge(tabId);
  }
}

/** Reflect the current media count on the toolbar badge. */
function updateBadge(tabId) {
  const count = mediaByTab.get(tabId)?.size ?? 0;
  chrome.action.setBadgeText({ tabId, text: count ? String(count) : "" });
  chrome.action.setBadgeBackgroundColor({ tabId, color: BADGE_COLOR });
}

/** Read a header value by (case-insensitive) name. */
function header(headers, name) {
  const lower = name.toLowerCase();
  return headers?.find((h) => h.name.toLowerCase() === lower)?.value ?? null;
}

// ---------------------------------------------------------------------------
// Network observation
// ---------------------------------------------------------------------------

chrome.webRequest.onHeadersReceived.addListener(
  (details) => {
    const contentType = header(details.responseHeaders, "content-type") ?? "";
    const contentLength = parseInt(header(details.responseHeaders, "content-length"), 10) || null;

    const kind = classify(details.url, contentType);
    if (!kind) return;

    // Skip tiny "file" responses that are really streaming segments.
    if (kind === "file" && contentLength != null && contentLength < MIN_FILE_BYTES) return;

    addMedia(details.tabId, {
      url: details.url,
      kind,
      type: contentType || "unknown",
      size: contentLength,
      source: "network",
    });
  },
  { urls: ["<all_urls>"] },
  ["responseHeaders"]
);

// ---------------------------------------------------------------------------
// Messaging (content script + popup)
// ---------------------------------------------------------------------------

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  switch (message.type) {
    case "dom-media": {
      if (!sender.tab) break;
      for (const item of message.items) {
        // Only surface DOM sources we can actually download (a real file/stream URL).
        // Skip blob:/MediaSource elements — they can't be downloaded, only recorded.
        const kind = classify(item.url);
        if (!kind) continue;
        addMedia(sender.tab.id, {
          url: item.url,
          kind,
          type: item.tag ?? "element",
          size: null,
          source: "dom",
        });
      }
      sendResponse({ ok: true });
      break;
    }

    case "get-media": {
      const collection = mediaByTab.get(message.tabId);
      sendResponse({ items: collection ? [...collection.values()] : [] });
      break;
    }

    case "clear-media": {
      mediaByTab.delete(message.tabId);
      updateBadge(message.tabId);
      sendResponse({ ok: true });
      break;
    }
  }
  return true; // keep the message channel open for async responses
});

// ---------------------------------------------------------------------------
// Tab lifecycle
// ---------------------------------------------------------------------------

chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
  // Reset on a new top-level navigation.
  if (changeInfo.status === "loading" && changeInfo.url) {
    mediaByTab.delete(tabId);
    updateBadge(tabId);
  }
});

chrome.tabs.onRemoved.addListener((tabId) => {
  mediaByTab.delete(tabId);
});

// Recording is handled entirely in the dedicated recorder window (src/recorder.*),
// which owns its own audio capture, UI, and lifecycle.
