/**
 * Media Grabber - popup UI logic
 *
 * Asks the background worker for the active tab's videos ({videos:[Video]}) and
 * renders one card per video with a single primary download action.
 */

const emptyEl = document.getElementById("empty");
const emptyMsgEl = document.getElementById("emptyMsg");
const appEl = document.getElementById("app");
const labelEl = document.getElementById("label");
const primaryEl = document.getElementById("primary");
const othersWrap = document.getElementById("othersWrap");
const othersToggle = document.getElementById("othersToggle");
const othersText = document.getElementById("othersText");
const othersList = document.getElementById("othersList");
const countEl = document.getElementById("count");
const advToggle = document.getElementById("advToggle");

const EMPTY_HTML_MSG = emptyMsgEl.innerHTML;
const MAX_OTHERS = 30;
const SAVER_PAGE = "src/stream-download.html";

let activeTabId = null;
let currentVideos = [];
let advanced = false;
try {
  advanced = localStorage.getItem("mg-advanced") === "1";
} catch {
  /* storage unavailable */
}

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


function fileNameFromUrl(url) {
  try {
    return decodeURIComponent(new URL(url).pathname.split("/").pop() || "");
  } catch {
    return "";
  }
}

function fmtDuration(sec) {
  if (typeof sec !== "number" || !isFinite(sec) || sec <= 0) return "";
  const t = Math.round(sec);
  const h = Math.floor(t / 3600);
  const m = Math.floor((t % 3600) / 60);
  const s = t % 60;
  const pad = (n) => String(n).padStart(2, "0");
  return h ? `${h}:${pad(m)}:${pad(s)}` : `${m}:${pad(s)}`;
}

function qualityOf(src) {
  if (src.quality) return src.quality;
  if (src.height) return `${src.height}p`;
  return "";
}

function plural(n, one, many) {
  return `${n} ${n === 1 ? one : many}`;
}

/** Title with characters invalid on Windows removed, max 80 chars, site fallback. */
function baseName(video) {
  let name = String(video.title || "")
    .replace(/[\\/:*?"<>|\u0000-\u001f]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 80)
    .trim()
    .replace(/[. ]+$/, "");
  if (!name) {
    const site = String(video.site || "").replace(/[^a-z0-9._-]+/gi, "-").replace(/^-+|-+$/g, "");
    name = `${site || "media"}-video`;
  }
  return name;
}

function extFor(src, fallback) {
  const byMime = extFromMime(src.type);
  if (byMime && byMime !== "m3u8" && byMime !== "mpd") return byMime;
  const m = /\.([a-z0-9]{2,5})$/i.exec(fileNameFromUrl(src.url));
  if (m && !/^(m3u8|mpd)$/i.test(m[1])) return m[1].toLowerCase();
  return fallback;
}

function isDirectDash(src) {
  const t = (src.type || "").toLowerCase();
  return !/dash\+xml/.test(t) && !/\.mpd(\?|#|$)/i.test(src.url || "");
}

/** Whether a source can be saved with a single click. */
function canDownload(src) {
  if (src.kind === "dash") return isDirectDash(src);
  return true;
}

function ffmpegCommand(url, base) {
  return `ffmpeg -i "${url}" -c copy "${base || "output"}.mp4"`;
}


// ---------------------------------------------------------------------------
// DOM helpers (all page-controlled text goes through textContent)
// ---------------------------------------------------------------------------

const SVG_NS = "http://www.w3.org/2000/svg";

function svgIcon(pathD, size) {
  const svg = document.createElementNS(SVG_NS, "svg");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("width", String(size));
  svg.setAttribute("height", String(size));
  svg.setAttribute("aria-hidden", "true");
  const path = document.createElementNS(SVG_NS, "path");
  path.setAttribute("fill", "currentColor");
  path.setAttribute("d", pathD);
  svg.appendChild(path);
  return svg;
}

const ICON_PLAY = "M8 5v14l11-7z";
const ICON_DOWN = "M5 20h14v-2H5v2zM19 9h-4V3H9v6H5l7 7 7-7z";
const ICON_CHEV = "M7 10l5 5 5-5z";

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text != null) node.textContent = text;
  return node;
}

/** Smallest directly playable file of a video: enough for a preview, cheap to load. */
function previewSource(video) {
  const files = (video.sources || []).filter(
    (s) => s.kind === "file" && /^https?:/i.test(s.url || "") && !(s.type || "").toLowerCase().startsWith("audio/")
  );
  if (!files.length) return null;
  return files.reduce((a, b) => ((b.height || 1e9) < (a.height || 1e9) ? b : a));
}

// Preview frames load only once their row scrolls into view, so opening a long
// list does not start dozens of requests.
const previewObserver = new IntersectionObserver((entries) => {
  for (const entry of entries) {
    if (!entry.isIntersecting) continue;
    previewObserver.unobserve(entry.target);
    entry.target.__loadPreview?.();
  }
});

/**
 * Thumbnail for a card: the page's poster image when known, otherwise the first
 * frame of the video itself. The large card plays the preview muted on hover.
 */
function makeThumb(video, size) {
  const box = el("div", `thumb ${size}`);
  const placeholder = () => {
    box.textContent = "";
    box.appendChild(svgIcon(ICON_PLAY, 24));
  };
  const src = previewSource(video);

  // Last resort for the main card: a still of the player as it looks on the page.
  const fallback = () => {
    placeholder();
    if (size !== "lg") return;
    pageFrame().then((dataUrl) => {
      if (!dataUrl || !box.isConnected) return;
      const img = document.createElement("img");
      img.alt = "";
      img.src = dataUrl;
      box.textContent = "";
      box.appendChild(img);
    });
  };

  const showFrame = () => {
    if (!src) return fallback();
    const v = document.createElement("video");
    v.muted = true;
    v.playsInline = true;
    v.preload = "metadata";
    // Some CDNs refuse or stall a request that does not come from their own
    // page, so give up on the file after a short wait as well as on an error.
    let settled = false;
    const giveUp = () => {
      if (settled) return;
      settled = true;
      fallback();
    };
    v.addEventListener("error", giveUp);
    v.addEventListener("loadeddata", () => (settled = true));
    setTimeout(giveUp, 2500);
    // A media fragment makes Chrome paint a real frame instead of a black one.
    v.src = `${src.url}#t=0.5`;
    box.textContent = "";
    box.appendChild(v);
    if (size === "lg") {
      box.title = "Hover to preview";
      box.addEventListener("mouseenter", () => v.play().catch(() => {}));
      box.addEventListener("mouseleave", () => v.pause());
    }
  };

  if (video.thumbnail) {
    const img = document.createElement("img");
    img.referrerPolicy = "no-referrer";
    img.alt = "";
    img.loading = "lazy";
    img.addEventListener("error", showFrame);
    img.src = video.thumbnail;
    box.appendChild(img);
    if (size === "lg" && src) {
      // Swap the still image for the moving preview on first hover.
      box.addEventListener("mouseenter", function swap() {
        box.removeEventListener("mouseenter", swap);
        showFrame();
        box.querySelector("video")?.play().catch(() => {});
      });
    }
    return box;
  }

  placeholder();
  if (src) {
    box.__loadPreview = showFrame;
    previewObserver.observe(box);
  } else {
    fallback();
  }
  return box;
}

/**
 * Ask the page which player is on screen. Resolves to its visible rectangle and
 * a title taken from the post around it, or null when no player is visible.
 */
let visibleVideoPromise = null;
function visibleVideoInfo() {
  if (visibleVideoPromise) return visibleVideoPromise;
  visibleVideoPromise = new Promise((resolve) => {
    if (activeTabId == null) return resolve(null);
    chrome.tabs.sendMessage(activeTabId, { type: "visible-video" }, { frameId: 0 }, (info) => {
      // No content script on this page (or it predates this message): no answer.
      void chrome.runtime.lastError;
      resolve(info || null);
    });
  });
  return visibleVideoPromise;
}

/**
 * Still image of the video the user is looking at: find the largest visible
 * player in the tab, take a picture of the visible page, and crop to the player.
 * Resolves to a data URL, or null when there is no visible player.
 */
let pageFramePromise = null;
function pageFrame() {
  if (pageFramePromise) return pageFramePromise;
  pageFramePromise = (async () => {
    try {
      if (activeTabId == null) return null;
      const rect = await visibleVideoInfo();
      if (!rect || !rect.w) return null;

      const shot = await chrome.tabs.captureVisibleTab({ format: "jpeg", quality: 80 });
      const image = new Image();
      image.src = shot;
      await image.decode();

      const canvas = document.createElement("canvas");
      canvas.width = 192;
      canvas.height = 108;
      const ctx = canvas.getContext("2d");
      // Cover the 16:9 box, cropping the longer side of the player.
      const sw = rect.w * rect.dpr;
      const sh = rect.h * rect.dpr;
      const scale = Math.max(canvas.width / sw, canvas.height / sh);
      const cw = canvas.width / scale;
      const ch = canvas.height / scale;
      ctx.drawImage(
        image,
        rect.x * rect.dpr + (sw - cw) / 2,
        rect.y * rect.dpr + (sh - ch) / 2,
        cw,
        ch,
        0,
        0,
        canvas.width,
        canvas.height
      );
      return canvas.toDataURL("image/jpeg", 0.8);
    } catch {
      return null;
    }
  })();
  return pageFramePromise;
}

function iconButton(label, pathD, onClick, small) {
  const btn = el("button", small ? "iconbtn small" : "iconbtn");
  btn.title = label;
  btn.setAttribute("aria-label", label);
  btn.appendChild(svgIcon(pathD, 16));
  btn.addEventListener("click", onClick);
  return btn;
}

function setNote(card, text, ok) {
  let note = card.querySelector(":scope > .status, :scope .status");
  if (!note) {
    note = el("div", "note status");
    note.setAttribute("role", "status");
    const anchor = card.querySelector(".btnrow, .crow");
    if (anchor) anchor.after(note);
    else card.appendChild(note);
  }
  note.textContent = text;
  note.classList.toggle("ok", !!ok);
}

function flash(btn, text) {
  const old = btn.textContent;
  btn.textContent = text;
  setTimeout(() => (btn.textContent = old), 1200);
}

// ---------------------------------------------------------------------------
// Actions
// ---------------------------------------------------------------------------

function openSaver(params) {
  const q = Object.entries(params)
    .map(([k, v]) => `${k}=${encodeURIComponent(v)}`)
    .join("&");
  chrome.tabs.create({ url: `${chrome.runtime.getURL(SAVER_PAGE)}?${q}` });
}

function directDownload(url, filename, card) {
  chrome.downloads.download({ url, filename }, () => {
    if (chrome.runtime.lastError) {
      setNote(card, `Download failed: ${chrome.runtime.lastError.message}`);
    }
  });
}

/** Start the right download flow for a video source. */
function downloadSource(video, src, card, btn) {
  const base = baseName(video);
  switch (src.kind) {
    case "capture":
      exportCapture(src, card, btn, base);
      return;
    case "hls": {
      // A rendition whose sound lives in its own playlist must name it, or the
      // saved file is silent.
      const p = { url: src.url, name: base, mode: "video" };
      if (src.hasAudio === false && src.audioUrl) p.audio = src.audioUrl;
      openSaver(p);
      return;
    }
    case "dash":
      if (!isDirectDash(src)) return;
    // fall through: a direct file
    default:
      if (src.hasAudio === false && src.audioUrl) {
        openSaver({ video: src.url, audio: src.audioUrl, name: base });
      } else {
        directDownload(src.url, `${base}.${extFor(src, "mp4")}`, card);
      }
  }
}

function isMp3(src) {
  return /^audio\/(mpeg|mp3)/i.test(src.type || "") || /\.mp3(?:[?#]|$)/i.test(src.url || "");
}

/** Sound as MP3, which every player opens; MP3 files are saved as they are. */
function downloadAudio(video, card, btn) {
  const base = baseName(video);
  const a = video.audio;
  if (!a && video.best.kind === "capture") {
    // Captured sound is saved inside the page, where the MP3 encoder cannot run.
    exportCapture(video.best, card, btn, base, "audio");
  } else if (a && a.kind === "hls") {
    openSaver({ url: a.url, name: base, mode: "audio", format: "mp3" });
  } else if (a && isMp3(a)) {
    directDownload(a.url, `${base}.mp3`, card);
  } else if (a) {
    openSaver({ file: a.url, name: base, format: "mp3" });
  } else if (video.best.kind === "hls") {
    openSaver({ url: video.best.url, name: base, mode: "audio", format: "mp3" });
  } else {
    openSaver({ file: video.best.url, name: base, format: "mp3" });
  }
}

/**
 * Read the first bytes of a direct file and check they start like a media file
 * the usual players open. Some sites send scrambled audio that only their own
 * player can decode; saving those bytes gives a file nothing can play.
 * Resolves to true (looks like media), false (does not), or null (could not tell).
 */
const sniffCache = new Map();
function looksLikeMedia(url) {
  if (sniffCache.has(url)) return sniffCache.get(url);
  const p = (async () => {
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), 5000);
    try {
      const res = await fetch(url, { headers: { Range: "bytes=0-63" }, signal: ctl.signal, credentials: "include" });
      if (!res.ok || !res.body) return null;
      // A server may ignore the range: read one chunk and stop.
      const reader = res.body.getReader();
      const { value } = await reader.read();
      reader.cancel().catch(() => {});
      if (!value || value.length < 12) return null;
      const b = value;
      const tag = (o, s) => String.fromCharCode(...b.slice(o, o + s.length)) === s;
      return (
        ["ftyp", "styp", "moov", "moof", "free", "mdat", "skip", "wide"].some((t) => tag(4, t)) || // MP4, M4A, MOV
        tag(0, "ID3") || (b[0] === 0xff && (b[1] & 0xe0) === 0xe0) || // MP3, AAC (ADTS)
        (b[0] === 0x1a && b[1] === 0x45 && b[2] === 0xdf && b[3] === 0xa3) || // WebM, MKV
        tag(0, "OggS") || tag(0, "fLaC") || tag(0, "RIFF") || tag(0, "FLV") || // Ogg, FLAC, WAV/AVI, FLV
        b[0] === 0x47 // MPEG-TS
      );
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
    }
  })();
  sniffCache.set(url, p);
  return p;
}

const PROTECTED_NOTE =
  "This site sends this file in a scrambled form that only its own player can decode, so it cannot be saved here. If the site has its own download button, use that.";

/** The file exactly as the site serves it (for an M4A song, no conversion). */
function downloadOriginal(video, card) {
  const a = video.best;
  directDownload(a.url, `${baseName(video)}.${extFor(a, "m4a")}`, card);
}

/** The entry is sound only (a song, a podcast): one download, no separate "Audio only". */
function isAudioEntry(video) {
  const b = video.best;
  if (!b || b.kind === "capture") return false;
  return (b.type || "").toLowerCase().startsWith("audio/") || (!!video.audio && video.audio.url === b.url);
}

function hasAudioAction(video) {
  if (isAudioEntry(video)) return false;
  if (video.audio && video.audio.url) return true;
  if (video.best.kind === "capture") return true;
  if (video.best.kind === "file") return video.best.hasAudio !== false;
  return video.best.kind === "hls" && video.best.hasAudio !== false;
}

// The export request is broadcast to every frame and only the frame owning the
// stream replies, so track one pending export and fail only if nobody answers.
// The timeout covers that first reply only: combining the tracks afterwards can
// take much longer, and the page finishes it even if the popup closes.
const EXPORT_TIMEOUT_MS = 10000;
let pendingExport = null;

function finishExport() {
  if (!pendingExport) return null;
  const done = pendingExport;
  clearTimeout(done.timer);
  done.btn.textContent = done.label;
  done.btn.disabled = false;
  pendingExport = null;
  return done;
}

function exportCapture(src, card, btn, name, mode) {
  if (pendingExport) return;
  const label = btn.textContent;
  btn.textContent = "Preparing...";
  btn.disabled = true;
  pendingExport = {
    btn,
    card,
    label,
    streamId: src.streamId,
    timer: setTimeout(() => {
      const p = finishExport();
      if (p) setNote(p.card, "Could not save this capture. Play the video again, then try once more.");
    }, EXPORT_TIMEOUT_MS),
  };
  chrome.tabs.sendMessage(activeTabId, { type: "export-mse-stream", streamId: src.streamId, name, mode: mode || "video" }, () => {
    if (chrome.runtime.lastError) {
      const p = finishExport();
      if (p) setNote(p.card, `Could not reach the page: ${chrome.runtime.lastError.message}`);
    }
  });
}

chrome.runtime.onMessage.addListener((message) => {
  if (!message || message.type !== "mse-export-result-relay" || !message.result) return;
  const { success, error, muxCommand, merged, pending, streamId } = message.result;
  if (!pendingExport && fastPending && fastPending.streamId === streamId) {
    // The save that follows "Capture whole video".
    if (pending) return;
    const card = fastPending.card;
    fastPending = null;
    if (!success) setNote(card, `Could not save this capture: ${error || "unknown error"}`);
    else setNote(card, merged ? "Saved as one file." : "Saved.", true);
    return;
  }
  if (pendingExport && streamId && pendingExport.streamId !== streamId) return;
  if (pending) {
    // The page has the request and is combining the tracks: stop the timeout.
    if (pendingExport) {
      clearTimeout(pendingExport.timer);
      pendingExport.btn.textContent = "Saving...";
    }
    return;
  }
  const p = finishExport();
  if (!p) return;
  if (!success) {
    setNote(p.card, `Could not save this capture: ${error || "unknown error"}`);
    return;
  }
  // The page already saved the file(s); blob URLs are page-scoped.
  if (merged) {
    setNote(p.card, "Saved as one file.", true);
  } else if (muxCommand) {
    navigator.clipboard.writeText(muxCommand).catch(() => {});
    setNote(p.card, "Saved as separate video and audio files. A command to combine them is on your clipboard.", true);
  } else {
    setNote(p.card, "Saved.", true);
  }
});

// ---------------------------------------------------------------------------
// Rendering
// ---------------------------------------------------------------------------

function metaLine(video) {
  const best = video.best;
  return [fmtDuration(video.duration), qualityOf(best), humanSize(best.size)].filter(Boolean).join(" · ");
}

/** How much of a captured video is in hand: null when the page did not say. */
function captureState(src) {
  if (!src || src.kind !== "capture" || typeof src.captured !== "number") return null;
  const total = typeof src.total === "number" && src.total > 0 ? src.total : null;
  const captured = total ? Math.min(src.captured, total) : src.captured;
  // The last segment often ends a moment before the stated length.
  const complete = !!src.complete || (!!total && captured >= total - 1.5);
  const capturing = !!src.capturing && !complete;
  return { captured, total, complete, capturing, fraction: total ? (complete ? 1 : captured / total) : null };
}

function captureText(st) {
  const got = fmtDuration(st.captured) || "0:00";
  if (st.complete) return "Whole video captured. Ready to save.";
  if (st.capturing) return `Capturing at high speed: ${got} of ${fmtDuration(st.total)}. Keep this tab in front.`;
  if (st.total) return `Captured ${got} of ${fmtDuration(st.total)}. Keep it playing to get the rest.`;
  return `Captured ${got} so far.`;
}

function primaryLabel(video) {
  if (isAudioEntry(video)) return "Download MP3";
  if (!(video.partial || video.best.kind === "capture")) return "Download video";
  const st = captureState(video.best);
  if (st && st.complete) return "Save video";
  return st && st.total ? "Save captured part" : "Save capture";
}

// Capture cards on screen, refreshed while the popup is open: id -> update(video).
const captureViews = new Map();
// The card whose "Capture whole video" this popup started: {streamId, card}.
let fastPending = null;

function setFastCapture(video, card, on) {
  const src = video.best;
  fastPending = { streamId: src.streamId, card };
  setNote(card, on ? "The video plays muted at high speed, then saves by itself." : "Stopped.");
  chrome.tabs.sendMessage(
    activeTabId,
    { type: "fast-capture", streamId: src.streamId, name: baseName(video), on },
    () => {
      if (chrome.runtime.lastError) setNote(card, `Could not reach the page: ${chrome.runtime.lastError.message}`);
    }
  );
}

chrome.runtime.onMessage.addListener((message) => {
  if (!message || message.type !== "fast-capture-state" || !message.result) return;
  const { streamId, state, error } = message.result;
  if (!fastPending || fastPending.streamId !== streamId) return;
  if (state === "error") setNote(fastPending.card, `Capture stopped: ${error || "unknown error"}. What was captured can still be saved.`);
  else if (state === "done") setNote(fastPending.card, "Whole video captured. Saving...");
});

function renderCaptureProgress(video, mainBtn, metaEl) {
  const wrap = el("div", "capture");
  const bar = el("div", "capbar");
  const fill = el("div", "capfill");
  bar.appendChild(fill);
  bar.setAttribute("role", "progressbar");
  bar.setAttribute("aria-valuemin", "0");
  bar.setAttribute("aria-valuemax", "100");
  const text = el("div", "captext");
  wrap.appendChild(bar);
  wrap.appendChild(text);
  // One click instead of waiting for the video to play through.
  const fastBtn = el("button", "btn secondary capfast", "Capture whole video");
  let shown = video;
  fastBtn.addEventListener("click", () => {
    const on = !shown.best.capturing;
    shown.best.capturing = on;
    setFastCapture(shown, wrap.closest(".card") || wrap, on);
    update(shown);
  });
  wrap.appendChild(fastBtn);
  const update = (v) => {
    shown = v;
    const st = captureState(v.best);
    wrap.hidden = !st;
    if (!st) return;
    fastBtn.hidden = !st.total || st.complete;
    fastBtn.textContent = st.capturing ? "Stop" : "Capture whole video";
    bar.hidden = st.fraction == null;
    const pct = Math.round((st.fraction || 0) * 100);
    fill.style.width = pct + "%";
    bar.setAttribute("aria-valuenow", String(pct));
    wrap.classList.toggle("done", st.complete);
    text.textContent = captureText(st);
    if (metaEl) metaEl.textContent = metaLine(v);
    // Leave the button alone while a save is running ("Saving...").
    if (mainBtn && !mainBtn.disabled) mainBtn.textContent = primaryLabel(v);
  };
  update(video);
  captureViews.set(video.id, update);
  return wrap;
}

const CAPTURE_POLL_MS = 1500;
setInterval(() => {
  if (!captureViews.size || activeTabId == null) return;
  chrome.runtime.sendMessage({ type: "get-media", tabId: activeTabId }, (resp) => {
    void chrome.runtime.lastError;
    for (const v of validVideos(resp)) {
      const update = captureViews.get(v.id);
      if (!update) continue;
      // Saving uses the video object the card was built with; keep it current.
      const shown = currentVideos.find((x) => x.id === v.id);
      if (shown) Object.assign(shown.best, v.best);
      update(v);
    }
  });
}, CAPTURE_POLL_MS);

function advancedRow(video, src) {
  const row = el("div", "adv");
  const kindNames = { file: "File", hls: "HLS stream", dash: "DASH stream", capture: "Captured" };
  row.appendChild(el("span", "kind", kindNames[src.kind] || String(src.kind)));
  if (src.kind !== "capture") {
    const copy = el("button", "linkbtn", "Copy URL");
    copy.addEventListener("click", () => {
      navigator.clipboard.writeText(src.url).catch(() => {});
      flash(copy, "Copied");
    });
    row.appendChild(copy);
  }
  if (src.kind === "hls" || src.kind === "dash") {
    const cmd = el("button", "linkbtn", "Copy FFmpeg command");
    cmd.addEventListener("click", () => {
      navigator.clipboard.writeText(ffmpegCommand(src.url, baseName(video))).catch(() => {});
      flash(cmd, "Copied");
    });
    row.appendChild(cmd);
  }
  return row;
}

function qualityLabel(src) {
  const parts = [qualityOf(src), formatLabel(src), humanSize(src.size)].filter(Boolean);
  return parts.join(" · ") || "Video";
}

function renderQualities(video, card) {
  const list = el("ul", "qualities");
  list.hidden = true;
  const others = (video.sources || []).filter((s) => s && s.url && s.url !== video.best.url && canDownload(s));
  for (const src of others) {
    const li = el("li");
    const label = el("span", "qlabel", qualityLabel(src));
    if (src.hasAudio === false && !src.audioUrl) {
      label.appendChild(el("small", null, " · Video only (no sound)"));
    }
    li.appendChild(label);
    li.appendChild(
      iconButton(`Download ${qualityOf(src) || "this quality"}`, ICON_DOWN, (e) => downloadSource(video, src, card, e.currentTarget), true)
    );
    list.appendChild(li);
  }
  return { list, count: others.length };
}

function renderPrimary(video) {
  const card = el("div", "card");
  const top = el("div", "card-top");
  top.appendChild(makeThumb(video, "lg"));
  const info = el("div", "card-info");
  const title = el("div", "title", video.title || "Untitled video");
  title.title = video.title || "";
  info.appendChild(title);
  // On a feed every video carries the same tab title, so name the card after the
  // post the on-screen player sits in. Only the playing video is known to be it.
  if (video.active) {
    visibleVideoInfo().then((page) => {
      if (!page) return;
      // A track name from the media controls beats post text, which beats the tab title.
      const m = page.media;
      const name = m ? (m.artist ? `${m.artist} - ${m.title}` : m.title) : page.title;
      if (name) {
        video.title = name;
        title.textContent = name;
        title.title = name;
      }
      // Cover art for songs, which have no picture of their own.
      if (m && m.artwork && isAudioEntry(video) && top.firstChild) {
        top.replaceChild(makeThumb({ ...video, thumbnail: m.artwork }, "lg"), top.firstChild);
      }
    });
  }
  const meta = metaLine(video);
  const metaEl = el("div", "meta", meta);
  if (meta || video.best.kind === "capture") info.appendChild(metaEl);
  top.appendChild(info);
  card.appendChild(top);

  const best = video.best;
  const row = el("div", "btnrow");
  const direct = canDownload(best);
  const main = el("button", "btn primary", primaryLabel(video));
  if (direct && isAudioEntry(video)) {
    main.addEventListener("click", () => (isMp3(best) ? downloadOriginal(video, card) : downloadAudio(video, card, main)));
    row.appendChild(main);
    if (!isMp3(best)) {
      const orig = el("button", "btn secondary", `Original .${extFor(best, "m4a")}`);
      orig.title = "The file as the site serves it, without conversion";
      orig.addEventListener("click", () => downloadOriginal(video, card));
      row.appendChild(orig);
    }
  } else if (direct) {
    main.addEventListener("click", () => downloadSource(video, best, card, main));
    row.appendChild(main);
  }
  if (hasAudioAction(video)) {
    const audioBtn = el("button", "btn secondary", "Audio only");
    audioBtn.addEventListener("click", () => downloadAudio(video, card, audioBtn));
    row.appendChild(audioBtn);
  }
  const q = renderQualities(video, card);
  if (q.count) {
    const chev = iconButton("Other qualities", ICON_CHEV, () => {
      const open = q.list.hidden;
      q.list.hidden = !open;
      chev.setAttribute("aria-expanded", String(open));
    });
    chev.setAttribute("aria-expanded", "false");
    chev.classList.add("chevbtn");
    row.appendChild(chev);
  }
  card.appendChild(row);
  if (best.kind === "file" && best.url) {
    looksLikeMedia(best.url).then((ok) => {
      if (ok !== false || !card.isConnected) return;
      row.remove();
      card.appendChild(el("div", "note", PROTECTED_NOTE));
    });
  }

  if (best.kind === "capture" && captureState(best)) {
    card.appendChild(renderCaptureProgress(video, main, metaEl));
  } else if (video.partial) {
    card.appendChild(el("div", "note", "Captured from the player. May be incomplete."));
  } else if (!direct) {
    card.appendChild(el("div", "note", "This stream needs FFmpeg. Turn on Advanced to copy the command."));
  } else if (best.hasAudio === false && !best.audioUrl) {
    card.appendChild(el("div", "note", "Video only (no sound)"));
  }
  if (q.count) {
    card.appendChild(q.list);
  }
  if (advanced) card.appendChild(advancedRow(video, best));
  return card;
}

function renderCompact(video) {
  const li = el("li", "compact");
  const row = el("div", "crow");
  row.appendChild(makeThumb(video, "sm"));
  const info = el("div", "card-info");
  const title = el("div", "title", video.title || "Untitled video");
  title.title = video.title || "";
  info.appendChild(title);
  const cst = captureState(video.best);
  const capLabel = !video.partial
    ? ""
    : !cst
      ? "Capture"
      : cst.complete
        ? "Captured in full"
        : cst.total
          ? `Captured ${fmtDuration(cst.captured) || "0:00"} of ${fmtDuration(cst.total)}`
          : `Captured ${fmtDuration(cst.captured) || "0:00"}`;
  const meta = [qualityOf(video.best), capLabel].filter(Boolean).join(" · ");
  if (meta) info.appendChild(el("div", "meta", meta));
  row.appendChild(info);
  if (canDownload(video.best)) {
    const audioEntry = isAudioEntry(video);
    const btn = el("button", "btn", audioEntry ? "MP3" : video.partial || video.best.kind === "capture" ? "Save capture" : "Download");
    btn.addEventListener("click", () =>
      audioEntry ? (isMp3(video.best) ? downloadOriginal(video, li) : downloadAudio(video, li, btn)) : downloadSource(video, video.best, li, btn)
    );
    row.appendChild(btn);
    // Checked when the list is opened, so a closed list costs no requests.
    if (video.best.kind === "file" && video.best.url) {
      li.checkMedia = () =>
        looksLikeMedia(video.best.url).then((ok) => {
          if (ok !== false || !btn.isConnected) return;
          const note = el("span", "locked", "Can't be saved");
          note.title = PROTECTED_NOTE;
          btn.replaceWith(note);
        });
    }
  }
  li.appendChild(row);
  if (advanced) {
    const adv = advancedRow(video, video.best);
    li.appendChild(adv);
  }
  return li;
}

function validVideos(resp) {
  if (!resp || !Array.isArray(resp.videos)) return [];
  return resp.videos.filter((v) => v && typeof v === "object" && v.best && (typeof v.best.url === "string" || v.best.kind === "capture"));
}

function render(videos) {
  currentVideos = videos;
  captureViews.clear();
  if (pendingExport) clearTimeout(pendingExport.timer);
  pendingExport = null;
  primaryEl.textContent = "";
  othersList.textContent = "";
  countEl.textContent = plural(videos.length, "video", "videos");
  emptyMsgEl.innerHTML = EMPTY_HTML_MSG;
  emptyEl.hidden = videos.length > 0;
  appEl.hidden = videos.length === 0;
  if (!videos.length) return;

  labelEl.textContent = videos[0].active ? "Playing now" : "Latest video";
  primaryEl.appendChild(renderPrimary(videos[0]));

  const others = videos.slice(1);
  othersWrap.hidden = others.length === 0;
  const wasOpen = othersToggle.getAttribute("aria-expanded") === "true";
  othersText.textContent = `${plural(others.length, "other video", "other videos")} on this page`;
  for (const v of others.slice(0, MAX_OTHERS)) othersList.appendChild(renderCompact(v));
  if (others.length > MAX_OTHERS) {
    othersList.appendChild(el("li", "more-note", `Showing the first ${MAX_OTHERS}.`));
  }
  othersList.hidden = !wasOpen;
  if (wasOpen) checkOtherRows();
}

/** Check the rows of the open "other videos" list for files that cannot be saved. */
function checkOtherRows() {
  for (const li of othersList.children) {
    if (li.checkMedia) {
      li.checkMedia();
      li.checkMedia = null;
    }
  }
}

othersToggle.addEventListener("click", () => {
  const open = othersList.hidden;
  othersList.hidden = !open;
  othersToggle.setAttribute("aria-expanded", String(open));
  if (open) checkOtherRows();
});

function syncAdvanced() {
  advToggle.setAttribute("aria-pressed", String(advanced));
}

advToggle.addEventListener("click", () => {
  advanced = !advanced;
  try {
    localStorage.setItem("mg-advanced", advanced ? "1" : "0");
  } catch {
    /* ignore */
  }
  syncAdvanced();
  render(currentVideos);
});

// ---------------------------------------------------------------------------
// Data loading and header actions
// ---------------------------------------------------------------------------

function load() {
  chrome.tabs.query({ active: true, currentWindow: true }, ([tab]) => {
    if (!tab) return;
    activeTabId = tab.id;
    chrome.runtime.sendMessage({ type: "get-media", tabId: activeTabId }, (resp) => {
      void chrome.runtime.lastError;
      render(validVideos(resp));
    });
  });
}

document.getElementById("refresh").addEventListener("click", () => {
  if (activeTabId == null) return load();
  // Reload the page so detection starts from scratch.
  chrome.tabs.reload(activeTabId, {}, () => {
    appEl.hidden = true;
    emptyEl.hidden = false;
    emptyMsgEl.textContent = "Reloading page…";
    setTimeout(load, 2500);
  });
});

document.getElementById("clear").addEventListener("click", () => {
  if (activeTabId == null) return;
  chrome.runtime.sendMessage({ type: "clear-media", tabId: activeTabId }, load);
});

document.getElementById("record").addEventListener("click", () => {
  if (activeTabId == null) return;
  // Open the docked side panel (must be called within the user gesture).
  chrome.sidePanel.open({ tabId: activeTabId });
  window.close();
});

syncAdvanced();
load();
