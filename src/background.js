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

/**
 * Ignore "file" responses smaller than this.
 * Filters out streaming segments and tiny preview clips.
 * The false-positive problem was caused by inject-hook.js URL-fishing,
 * not by webRequest being too loose, so 100 KB is sufficient here.
 */
const MIN_FILE_BYTES = 100 * 1024;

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

/**
 * True when a media URL is a streaming *segment* rather than a standalone file —
 * byte-range/DASH chunk requests and adaptive-streaming endpoints. These are
 * fragments of a larger stream (never a complete, downloadable file), so listing
 * them just adds noise. The playlist/manifest (.m3u8/.mpd) is surfaced instead.
 */
function isStreamSegment(url) {
  return (
    /\.(ts|m4s)(\?|#|$)/i.test(url) ||                     // raw HLS/DASH segment files
    /\/videoplayback\b|googlevideo\.com\//i.test(url) ||   // streaming endpoints
    /[/_-](seg|segment|chunk|frag)[-_/.]?\d/i.test(url)    // numbered segment naming
  );
}

/**
 * Byte-range parameters that split one media file into many partial requests.
 * Sites like Facebook fetch a single .mp4 in chunks via `bytestart`/`byteend`;
 * dropping those requests loses the media entirely, so instead we strip the
 * range params to recover the canonical full-file URL and dedupe on it.
 */
const RANGE_PARAMS = ["bytestart", "byteend", "range", "rn", "rbuf"];

function normalizeMediaUrl(url) {
  try {
    const u = new URL(url);
    let stripped = false;
    for (const p of RANGE_PARAMS) {
      if (u.searchParams.has(p)) {
        u.searchParams.delete(p);
        stripped = true;
      }
    }
    return { url: u.toString(), wasRanged: stripped };
  } catch {
    return { url, wasRanged: false };
  }
}

/**
 * True when a URL looks like an image or social-media thumbnail rather than a
 * real video file. Social CDNs (fbcdn.net, cdninstagram.com, etc.) serve both
 * images and video from the same domains, so we must filter by path/extension.
 */
function isSocialMediaImage(url) {
  // Obvious image extensions
  if (/\.(jpe?g|png|gif|webp|svg|ico|bmp|avif|heic)(\?|#|$)/i.test(url)) return true;
  // Facebook: image-size path patterns like /p320x320/ or /s720x720/
  if (/fbcdn\.net\//.test(url) && /\/[ps]\d{2,4}x\d{2,4}\//i.test(url)) return true;
  return false;
}

/** Add a media item to a tab's collection (deduplicated by URL). */
function addMedia(tabId, item) {
  if (tabId == null || tabId < 0) return;

  let collection = mediaByTab.get(tabId);
  if (!collection) {
    collection = new Map();
    mediaByTab.set(tabId, collection);
  }
  const existing = collection.get(item.url);
  if (!existing) {
    collection.set(item.url, item);
    updateBadge(tabId);
  } else if (item.size && !existing.size) {
    // A later chunk revealed the real total size — fill it in.
    existing.size = item.size;
  }
}

/** Reflect the current media count on the toolbar badge. */
function updateBadge(tabId) {
  const count = mediaByTab.get(tabId)?.size ?? 0;
  chrome.action.setBadgeText({ tabId, text: count ? String(count) : "" });
  chrome.action.setBadgeBackgroundColor({ tabId, color: BADGE_COLOR });
  scheduleMenuRebuild(tabId);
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

    // Skip streaming segments — raw HLS/DASH segment files, or an ISO/DASH
    // media-segment content type (e.g. "video/iso.segment"). Not standalone files.
    if (kind === "file" && (isStreamSegment(details.url) || /segment/i.test(contentType))) return;

    // Skip URLs that are actually images/thumbnails served with video/* content-type
    if (kind === "file" && isSocialMediaImage(details.url)) return;

    // A byte-ranged media request is one chunk of a larger file: recover the full-file
    // URL so the many partial requests collapse into a single downloadable entry.
    const { url: mediaUrl, wasRanged } = kind === "file"
      ? normalizeMediaUrl(details.url)
      : { url: details.url, wasRanged: false };

    // Skip small "file" responses — thumbnails, preview clips, ad pre-rolls.
    // (A ranged chunk's length says nothing about the real file size, so don't judge it.)
    if (kind === "file" && !wasRanged && contentLength != null && contentLength < MIN_FILE_BYTES) return;

    // For a partial request, Content-Range ("bytes 0-1048575/12345678") carries the
    // real total size — recover it so chunked media still reports a useful size.
    let totalSize = wasRanged ? null : contentLength;
    if (wasRanged) {
      const range = header(details.responseHeaders, "content-range");
      const total = range && /\/(\d+)\s*$/.exec(range);
      if (total) totalSize = parseInt(total[1], 10) || null;
    }

    addMedia(details.tabId, {
      url: mediaUrl,
      kind,
      type: contentType || "unknown",
      size: totalSize,
      source: "network",
    });

    // A manifest lists every quality the site offers — pull them out so the user
    // isn't stuck with whatever low rendition the player happened to load.
    if (kind === "stream") inspectManifest(mediaUrl, details.tabId);
  },
  { urls: ["<all_urls>"] },
  ["responseHeaders"]
);

// ---------------------------------------------------------------------------
// Manifest inspection — enumerate the quality renditions a stream offers
// ---------------------------------------------------------------------------
// Adaptive streaming starts at a low bitrate and ramps up, so whatever the player
// happened to fetch is often the worst rendition. The manifest lists every
// available quality, so parse it and surface them all.

const inspectedManifests = new Set();

function qualityLabel(height, bandwidth) {
  if (height) return `${height}p`;
  if (bandwidth) return `${Math.round(bandwidth / 1000)}kbps`;
  return "variant";
}

function absoluteUrl(candidate, base) {
  try {
    return new URL(candidate.trim(), base).toString();
  } catch {
    return null;
  }
}

/** HLS master playlist: #EXT-X-STREAM-INF lines followed by a variant URI. */
function parseHlsVariants(text, baseUrl) {
  const variants = [];
  const re = /#EXT-X-STREAM-INF:([^\n\r]*)[\r\n]+([^\s#][^\r\n]*)/g;
  for (const m of text.matchAll(re)) {
    const attrs = m[1];
    const url = absoluteUrl(m[2], baseUrl);
    if (!url) continue;
    const res = /RESOLUTION=(\d+)x(\d+)/i.exec(attrs);
    const bw = /BANDWIDTH=(\d+)/i.exec(attrs);
    variants.push({
      url,
      kind: "stream",
      height: res ? parseInt(res[2], 10) : null,
      bandwidth: bw ? parseInt(bw[1], 10) : null,
    });
  }
  return variants;
}

/** DASH MPD: each <Representation> may carry width/height and a direct <BaseURL>. */
function parseDashVariants(text, baseUrl) {
  const variants = [];
  const re = /<Representation\b([^>]*)>([\s\S]*?)<\/Representation>/gi;
  for (const m of text.matchAll(re)) {
    const attrs = m[1];
    const body = m[2];
    const direct = /<BaseURL>([\s\S]*?)<\/BaseURL>/i.exec(body);
    if (!direct) continue; // segment-template reps aren't directly downloadable
    const url = absoluteUrl(direct[1], baseUrl);
    if (!url) continue;
    const h = /height="(\d+)"/i.exec(attrs);
    const bw = /bandwidth="(\d+)"/i.exec(attrs);
    const mime = /mimeType="([^"]+)"/i.exec(attrs);
    variants.push({
      url,
      kind: "file", // a BaseURL points at a complete file
      height: h ? parseInt(h[1], 10) : null,
      bandwidth: bw ? parseInt(bw[1], 10) : null,
      type: mime ? mime[1] : "video/mp4",
    });
  }
  return variants;
}

async function inspectManifest(manifestUrl, tabId) {
  if (inspectedManifests.has(manifestUrl)) return;
  inspectedManifests.add(manifestUrl);
  try {
    const res = await fetch(manifestUrl, { credentials: "include" });
    if (!res.ok) return;
    const text = await res.text();
    const variants = /^\s*#EXTM3U/.test(text)
      ? parseHlsVariants(text, manifestUrl)
      : /<MPD/i.test(text)
      ? parseDashVariants(text, manifestUrl)
      : [];

    for (const v of variants) {
      addMedia(tabId, {
        url: v.url,
        kind: v.kind,
        type: v.type || (v.kind === "stream" ? "application/x-mpegurl" : "video/mp4"),
        size: null,
        quality: qualityLabel(v.height, v.bandwidth),
        height: v.height || null,
        source: "manifest",
      });
    }
  } catch {
    /* cross-origin or auth-gated manifest — ignore */
  }
}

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

    case "hook-media": {
      if (!sender.tab) break;
      const item = message.item;
      if (item && item.url) {
        addMedia(sender.tab.id, {
          url: item.url,
          kind: item.kind || "file",
          type: item.type || "video/mp4",
          label: item.label,
          quality: item.quality,
          height: item.height || null,
          size: null,
          source: item.source || "hook",
        });
      }
      sendResponse({ ok: true });
      break;
    }

    case "mse-stream-update": {
      if (!sender.tab) break;
      const stream = message.stream;
      if (stream && stream.streamId) {
        const streamUrl = `mse://${stream.streamId}`;
        let collection = mediaByTab.get(sender.tab.id);
        if (!collection) {
          collection = new Map();
          mediaByTab.set(sender.tab.id, collection);
        }
        collection.set(streamUrl, {
          url: streamUrl,
          streamId: stream.streamId,
          kind: "mse_stream",
          type: stream.mimeType || "video/mp4",
          size: stream.totalBytes,
          source: "mse-buffer",
        });
        updateBadge(sender.tab.id);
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

chrome.tabs.onActivated.addListener(({ tabId }) => scheduleMenuRebuild(tabId));

// ---------------------------------------------------------------------------
// Right-click menu: download detected media straight from the page
// ---------------------------------------------------------------------------

const MENU_ROOT = "mg-root";
const MENU_MAX_ITEMS = 12;
const menuTargets = new Map(); // menu item id -> media item
let menuRebuildTimer = null;

/** Short container label (MP4, WEBM, HLS...) for menu captions. */
function shortFormat(item) {
  const t = (item.type || "").split(";")[0].trim().toLowerCase();
  if (t.startsWith("audio/") || t.startsWith("video/")) {
    const sub = t.split("/")[1];
    return (sub === "mpeg" ? "mp3" : sub === "quicktime" ? "mov" : sub).toUpperCase();
  }
  const ext = /\.([a-z0-9]{2,5})(?:\?|#|$)/i.exec(item.url || "");
  if (ext) {
    const e = ext[1].toLowerCase();
    return e === "m3u8" ? "HLS" : e === "mpd" ? "DASH" : e.toUpperCase();
  }
  return "MEDIA";
}

function shortSize(bytes) {
  if (!bytes) return null;
  const units = ["B", "KB", "MB", "GB"];
  let v = bytes;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i += 1;
  }
  return `${v.toFixed(v < 10 ? 1 : 0)} ${units[i]}`;
}

/** Site-based caption, since CDN filenames are usually opaque ids. */
function menuCaption(item) {
  let site = "Media";
  try {
    const host = new URL(item.url).hostname.replace(/^www\./, "");
    const parts = host
      .split(".")
      .filter((p) => !/^(com|net|org|co|xx|video|cdn|scontent)$/i.test(p));
    const brand = parts[parts.length - 1] || parts[0];
    if (brand) site = brand.charAt(0).toUpperCase() + brand.slice(1);
  } catch {
    /* keep default */
  }
  const track = (item.type || "").startsWith("audio/") ? "audio" : "video";
  const size = shortSize(item.size);
  return `${site} ${track} · ${shortFormat(item)}${size ? ` · ${size}` : ""}`;
}

function downloadName(item) {
  try {
    const path = new URL(item.url).pathname;
    let name = decodeURIComponent(path.split("/").pop() || "");
    if (name && /\.[a-z0-9]{2,5}$/i.test(name)) return name;
  } catch {
    /* fall through */
  }
  const ext = shortFormat(item).toLowerCase();
  return `media-${Date.now()}.${ext === "hls" || ext === "dash" ? "mp4" : ext}`;
}

/** Rebuild the menu for the active tab (debounced — media arrives in bursts). */
function scheduleMenuRebuild(tabId) {
  clearTimeout(menuRebuildTimer);
  menuRebuildTimer = setTimeout(() => {
    chrome.tabs.query({ active: true, lastFocusedWindow: true }, ([tab]) => {
      if (tab && (tabId == null || tab.id === tabId)) buildMenu(tab.id);
    });
  }, 400);
}

function buildMenu(tabId) {
  chrome.contextMenus.removeAll(() => {
    menuTargets.clear();

    // Only direct files can be saved from here; streams need FFmpeg and
    // MSE captures live in the page, so those stay in the popup.
    const items = [...(mediaByTab.get(tabId)?.values() ?? [])]
      .filter((i) => i.kind === "file")
      .sort((a, b) => (b.size ?? 0) - (a.size ?? 0))
      .slice(0, MENU_MAX_ITEMS);

    if (!items.length) return;

    chrome.contextMenus.create({
      id: MENU_ROOT,
      title: "Media Grabber",
      contexts: ["video", "audio", "page", "link"],
    });

    items.forEach((item, index) => {
      const id = `mg-item-${index}`;
      menuTargets.set(id, item);
      chrome.contextMenus.create({
        id,
        parentId: MENU_ROOT,
        title: `Download ${menuCaption(item)}`,
        contexts: ["video", "audio", "page", "link"],
      });
    });
  });
}

chrome.contextMenus.onClicked.addListener((info) => {
  const item = menuTargets.get(info.menuItemId);
  if (!item) return;
  chrome.downloads.download({ url: item.url, filename: downloadName(item) });
});

// Recording is handled entirely in the dedicated recorder window (src/recorder.*),
// which owns its own audio capture, UI, and lifecycle.
