/**
 * Media Grabber - popup UI logic
 *
 * Requests the active tab's collected media from the background worker and
 * renders a list with per-item actions (download files, copy FFmpeg for streams).
 */

const muxBtn = document.getElementById("mux");
let muxTargets = [];

const listEl = document.getElementById("list");
const emptyEl = document.getElementById("empty");
const countEl = document.getElementById("count");

let activeTabId = null;

// ---------------------------------------------------------------------------
// Formatting helpers
// ---------------------------------------------------------------------------

// Map a content-type to a file extension, used when the URL has no usable one.
const MIME_EXT = {
  "video/mp4": "mp4",
  "video/webm": "webm",
  "video/x-matroska": "mkv",
  "video/quicktime": "mov",
  "video/x-msvideo": "avi",
  "video/x-flv": "flv",
  "video/3gpp": "3gp",
  "video/mpeg": "mpeg",
  "audio/mpeg": "mp3",
  "audio/mp4": "m4a",
  "audio/aac": "aac",
  "audio/ogg": "ogg",
  "audio/opus": "opus",
  "audio/wav": "wav",
  "audio/x-wav": "wav",
  "audio/webm": "weba",
  "audio/flac": "flac",
  "application/vnd.apple.mpegurl": "m3u8",
  "application/x-mpegurl": "m3u8",
  "application/dash+xml": "mpd",
};

function extFromMime(type) {
  if (!type) return "";
  return MIME_EXT[type.split(";")[0].trim().toLowerCase()] || "";
}

/** Build a download filename, deriving the extension from the content-type if the URL lacks one. */
function fileNameFromUrl(url, mimeType) {
  let name = "";
  try {
    const { pathname } = new URL(url);
    name = decodeURIComponent(pathname.split("/").pop() || "").split("?")[0];
  } catch {
    /* fall through */
  }
  if (!name) name = `media-${Date.now()}`;
  // Append an extension when the name has none (e.g. /download/abc123 served as video/mp4).
  if (!/\.[a-z0-9]{2,5}$/i.test(name)) {
    const ext = extFromMime(mimeType);
    if (ext) name += `.${ext}`;
  }
  return name;
}

/**
 * Readable label for a media item. CDN filenames are often opaque ids
 * (e.g. "AQP67bcpsVhBb_OwTyy..."), so fall back to "<site> video/audio".
 */
function friendlyName(item) {
  const raw = fileNameFromUrl(item.url, item.type);
  const base = raw.replace(/\.[a-z0-9]{2,5}$/i, "");
  const looksOpaque = base.length > 18 && !/[\s._-]/.test(base.slice(0, 18));
  if (!looksOpaque) return raw;

  let site = "Media";
  try {
    const host = new URL(item.url).hostname.replace(/^www\./, "");
    const parts = host.split(".").filter((p) => !/^(com|net|org|co|xx|video|cdn|scontent)$/i.test(p));
    const brand = parts[parts.length - 1] || parts[0];
    if (brand) site = brand.charAt(0).toUpperCase() + brand.slice(1);
  } catch {
    /* keep default */
  }
  const isAudio = (item.type || "").startsWith("audio/");
  return `${site} ${isAudio ? "audio" : "video"}`;
}

/** Short, readable container/codec label: MP4, WEBM, MP3, WAV, HLS, DASH... */
function formatLabel(item) {
  const t = (item.type || "").split(";")[0].trim().toLowerCase();
  const byMime = {
    "video/mp4": "MP4",
    "video/webm": "WEBM",
    "video/quicktime": "MOV",
    "video/x-matroska": "MKV",
    "audio/mpeg": "MP3",
    "audio/mp4": "M4A",
    "audio/aac": "AAC",
    "audio/ogg": "OGG",
    "audio/opus": "OPUS",
    "audio/wav": "WAV",
    "audio/x-wav": "WAV",
    "audio/flac": "FLAC",
    "audio/webm": "WEBA",
    "application/vnd.apple.mpegurl": "HLS",
    "application/x-mpegurl": "HLS",
    "application/dash+xml": "DASH",
  };
  if (byMime[t]) return byMime[t];

  // Fall back to the URL extension (e.g. .m3u8 / .mpd / .mp4).
  const ext = /\.([a-z0-9]{2,5})(?:\?|#|$)/i.exec(item.url || "");
  if (ext) {
    const e = ext[1].toLowerCase();
    if (e === "m3u8") return "HLS";
    if (e === "mpd") return "DASH";
    return e.toUpperCase();
  }
  return t.startsWith("audio/") ? "AUDIO" : "VIDEO";
}

function humanSize(bytes) {
  if (!bytes) return "";
  const units = ["B", "KB", "MB", "GB"];
  let value = bytes;
  let i = 0;
  while (value >= 1024 && i < units.length - 1) {
    value /= 1024;
    i += 1;
  }
  return `${value.toFixed(value < 10 ? 1 : 0)} ${units[i]}`;
}

function ffmpegCommand(url) {
  let fullUrl = url;
  try {
    if (!url.startsWith("http")) {
      fullUrl = new URL(url, window.location?.origin || "https://www.facebook.com").href;
    }
  } catch (e) {}
  const base = fileNameFromUrl(fullUrl).replace(/\.(m3u8|mpd)$/i, "") || "output";
  return `ffmpeg -i "${fullUrl}" -c copy "${base}.mp4"`;
}

// ---------------------------------------------------------------------------
// Rendering
// ---------------------------------------------------------------------------

function render(items) {
  listEl.innerHTML = "";
  emptyEl.style.display = items.length ? "none" : "block";
  countEl.textContent = `${items.length} item${items.length === 1 ? "" : "s"}`;

  // Biggest first: on sites that split media into separate video/audio tracks the
  // largest entry is the one the user actually wants.
  // Rank by resolution first (falling back to a "1080p"-style label, then size),
  // so the best available quality is always at the top.
  const rank = (i) => {
    if (i.height) return i.height;
    const q = /(\d{3,4})p/i.exec(i.quality || "");
    if (q) return parseInt(q[1], 10);
    const u = /[_/-](\d{3,4})p[_/.-]/i.exec(i.url || "");
    return u ? parseInt(u[1], 10) : 0;
  };
  const sorted = [...items].sort(
    (a, b) => rank(b) - rank(a) || (b.size ?? 0) - (a.size ?? 0)
  );
  for (const item of sorted) {
    listEl.appendChild(renderItem(item));
  }

  // Adaptive streaming (DASH) delivers picture and sound as separate files, so a
  // single download is silent. Offer the merge command when 2+ files are present.
  const files = sorted.filter((i) => i.kind === "file");
  muxBtn.hidden = files.length < 2;
  muxTargets = files.slice(0, 2);
}

function renderItem(item) {
  const isSocial = item.source === "social-extractor" || item.type?.includes("Facebook") || item.type?.includes("Instagram") || item.type?.includes("TikTok");
  const displayKind = item.kind === "mse_stream" ? "mse_stream" : isSocial ? "social" : item.kind;
  const name = isSocial && item.label
    ? item.label
    : item.kind === "mse_stream"
    ? `Streaming ${(item.type || "").includes("audio") ? "audio" : "video"} (captured${item.size ? " · " + humanSize(item.size) : ""})`
    : friendlyName(item);
  const li = document.createElement("li");

  const row = document.createElement("div");
  row.className = "row";

  const badge = document.createElement("span");
  badge.className = `badge ${displayKind}`;
  badge.textContent = displayKind === "mse_stream" ? "MSE Stream" : displayKind === "social" ? "Social Video" : item.kind;
  row.appendChild(badge);

  const nameCell = document.createElement("span");
  nameCell.className = "name-cell";
  nameCell.textContent = name;
  nameCell.title = item.url;
  row.appendChild(nameCell);

  // Container/format chip (MP4, WEBM, MP3, HLS, ...) so the file type is obvious.
  const fmt = document.createElement("span");
  fmt.className = "fmt";
  fmt.textContent = item.quality ? `${formatLabel(item)} · ${item.quality}` : formatLabel(item);
  row.appendChild(fmt);

  if (item.kind === "stream") {
    // HLS segments can be joined into a file directly; DASH needs FFmpeg.
    if (/\.m3u8(\?|#|$)/i.test(item.url) || formatLabel(item) === "HLS") {
      row.appendChild(saveStreamButton(item));
    }
    row.appendChild(streamButton(item));
  } else if (item.kind === "mse_stream") {
    row.appendChild(mseExportButton(item));
  } else {
    row.appendChild(downloadButton(item, fileNameFromUrl(item.url, item.type)));
  }
  li.appendChild(row);

  const meta = document.createElement("div");
  meta.className = "meta";
  // Format is shown as a chip above; keep the meta line to size + where it came from.
  meta.textContent = [humanSize(item.size) || "size unknown", item.source]
    .filter(Boolean)
    .join("  ·  ");
  li.appendChild(meta);

  if (item.kind === "stream") {
    const command = document.createElement("div");
    command.className = "command";
    command.textContent = ffmpegCommand(item.url);
    li.appendChild(command);
  }

  if (item.kind === "mse_stream") {
    const hint = document.createElement("div");
    hint.className = "command";
    hint.textContent =
      "Captured live from playback. Save downloads the video + audio tracks and copies an FFmpeg command to combine them.";
    li.appendChild(hint);
  }

  return li;
}

function downloadButton(item, name) {
  const btn = document.createElement("button");
  btn.className = "btn";
  btn.textContent = "Download";
  btn.addEventListener("click", () => downloadItem(item, name));
  return btn;
}

// The export request is broadcast to every frame and only the frame owning the
// stream replies, so track one pending export and fail only if nobody answers.
const EXPORT_TIMEOUT_MS = 10000;
let pendingExport = null;

function finishExport() {
  if (!pendingExport) return;
  clearTimeout(pendingExport.timer);
  pendingExport.btn.textContent = "Save MSE Video";
  pendingExport.btn.disabled = false;
  pendingExport = null;
}

function mseExportButton(item) {
  const btn = document.createElement("button");
  btn.className = "btn";
  btn.style.background = "#ec4899";
  btn.textContent = "Save MSE Video";
  btn.addEventListener("click", () => {
    if (pendingExport) return;
    btn.textContent = "Preparing...";
    btn.disabled = true;

    pendingExport = {
      streamId: item.streamId,
      btn,
      timer: setTimeout(() => {
        alert(
          "Could not export this stream — the captured buffer is no longer available.\n\n" +
            "Play the video again so it re-buffers, then try Save."
        );
        finishExport();
      }, EXPORT_TIMEOUT_MS),
    };

    // Ask the page to package the captured buffers.
    chrome.tabs.sendMessage(activeTabId, { type: "export-mse-stream", streamId: item.streamId }, () => {
      if (chrome.runtime.lastError) {
        alert("Failed to reach the page script: " + chrome.runtime.lastError.message);
        finishExport();
      }
    });
  });
  return btn;
}

// Listen for MSE export results relayed from the content script.
chrome.runtime.onMessage.addListener((message) => {
  if (message.type !== "mse-export-result-relay" || !message.result) return;

  const { success, error, muxCommand } = message.result;
  finishExport();

  if (!success) {
    alert("Failed to export MSE stream: " + (error || "Unknown error"));
    return;
  }
  // On success the page already saved the file(s) — the blob URLs are page-origin
  // scoped, so there is nothing for the extension to download here.
  if (muxCommand) {
    navigator.clipboard.writeText(muxCommand).catch(() => {});
    alert(
      "Saved the audio and video tracks separately.\n\n" +
        "To combine them into one playable file, run this " +
        "(already copied to your clipboard):\n\n" +
        muxCommand
    );
  }
});

/** Save an HLS stream by joining its segments (no FFmpeg needed). */
function saveStreamButton(item) {
  const btn = document.createElement("button");
  btn.className = "btn";
  btn.textContent = "Save";
  btn.title = "Download every segment and join them into one file";
  btn.addEventListener("click", () => {
    const name = friendlyName(item).replace(/\s+/g, "-").toLowerCase();
    const url =
      `${chrome.runtime.getURL("src/stream-download.html")}` +
      `?url=${encodeURIComponent(item.url)}&name=${encodeURIComponent(name)}`;
    chrome.tabs.create({ url });
  });
  return btn;
}

function streamButton(item) {
  const btn = document.createElement("button");
  btn.className = "btn secondary";
  btn.textContent = "Copy FFmpeg";
  btn.addEventListener("click", () => {
    navigator.clipboard.writeText(ffmpegCommand(item.url));
    btn.textContent = "Copied";
    setTimeout(() => (btn.textContent = "Copy FFmpeg"), 1200);
  });
  return btn;
}

// ---------------------------------------------------------------------------
// Actions
// ---------------------------------------------------------------------------

function downloadItem(item, name) {
  if (item.url.startsWith("blob:")) {
    downloadBlobViaPage(item.url, name);
    return;
  }
  chrome.downloads.download({ url: item.url, filename: name }, () => {
    if (chrome.runtime.lastError) {
      alert(`Download failed: ${chrome.runtime.lastError.message}`);
    }
  });
}

/** Blob URLs belong to the page context; fetch and save them from inside the tab. */
function downloadBlobViaPage(blobUrl, name) {
  chrome.scripting.executeScript(
    {
      target: { tabId: activeTabId },
      args: [blobUrl, name],
      func: async (url, fname) => {
        try {
          const blob = await (await fetch(url)).blob();
          const a = document.createElement("a");
          a.href = URL.createObjectURL(blob);
          a.download = fname;
          document.body.appendChild(a);
          a.click();
          a.remove();
          return "ok";
        } catch (e) {
          return `fail:${e.message}`;
        }
      },
    },
    (results) => {
      const result = results?.[0]?.result;
      if (result && result.startsWith("fail")) {
        alert(
          "This is a streamed blob (likely MSE) and cannot be saved directly.\n" +
            "If a stream (.m3u8 / .mpd) entry also appears, use its FFmpeg command instead."
        );
      }
    }
  );
}

// ---------------------------------------------------------------------------
// Data loading
// ---------------------------------------------------------------------------

function load() {
  chrome.tabs.query({ active: true, currentWindow: true }, ([tab]) => {
    if (!tab) return;
    activeTabId = tab.id;
    chrome.runtime.sendMessage({ type: "get-media", tabId: activeTabId }, (resp) => {
      render(resp?.items ?? []);
    });
  });
}

document.getElementById("refresh").addEventListener("click", () => {
  if (activeTabId == null) return load();
  // Reload the page so detection starts from scratch — the most reliable way to
  // pick up media that was already loaded before the extension was watching.
  chrome.tabs.reload(activeTabId, {}, () => {
    emptyEl.textContent = "Reloading page…";
    // Give the page a moment to start issuing media requests again.
    setTimeout(load, 2500);
  });
});

muxBtn.addEventListener("click", () => {
  if (muxTargets.length < 2) return;
  const [a, b] = muxTargets.map((i) => fileNameFromUrl(i.url, i.type));
  const cmd = `ffmpeg -i "${a}" -i "${b}" -c copy "output.mp4"`;
  navigator.clipboard.writeText(cmd).catch(() => {});
  muxBtn.textContent = "Command copied";
  setTimeout(() => (muxBtn.textContent = "Merge video + audio"), 1600);
});

document.getElementById("clear").addEventListener("click", () => {
  if (activeTabId == null) return;
  chrome.runtime.sendMessage({ type: "clear-media", tabId: activeTabId }, load);
});

// ---------------------------------------------------------------------------
// Recorder window
// ---------------------------------------------------------------------------

document.getElementById("record").addEventListener("click", () => {
  if (activeTabId == null) return;
  // Open the docked side panel (must be called within the user gesture).
  chrome.sidePanel.open({ tabId: activeTabId });
  window.close();
});

load();
