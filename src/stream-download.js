/**
 * Media Grabber - stream saver page
 *
 * Opened in its own tab. Three ways in (the URL format is shared with the popup
 * and the background script, so keep it stable):
 *
 *   ?url=<m3u8>&name=<base>[&mode=video]  HLS: download the best rendition. When its
 *                                          sound lives in a separate audio rendition,
 *                                          download both and merge into <base>.mp4.
 *   ?url=<m3u8>&name=<base>&mode=audio    HLS: save only the audio, as <base>.m4a.
 *   ?video=<url>&audio=<url>&name=<base>  Two direct files: download both and merge
 *                                          into <base>.mp4.
 *   ?file=<url>&name=<base>&format=mp3    One direct file (audio, or video with
 *                                          sound): save its audio as <base>.mp3.
 *   &format=mp3 with mode=audio           HLS audio saved as <base>.mp3.
 *
 * Merging is a stream copy done in this page with the bundled Mediabunny library
 * (src/lib/mux-tracks.js); nothing is re-encoded. If merging fails, the two tracks
 * are saved as separate files, exactly as the downloader did before merging existed,
 * so downloaded data is never lost.
 *
 * Encrypted playlists are reported and refused. There is no DRM handling.
 */

import {
  mergeTracks,
  remuxToMp4,
  extractAudio,
  toMp3,
  cleanUpTemporaryFiles,
  MuxCancelledError,
  LARGE_OUTPUT_BYTES,
} from "./lib/mux-tracks.js";

const PARALLEL_FETCHES = 5;
const RETRY_DELAY_MS = 600;

const els = {
  status: document.getElementById("status"),
  fill: document.getElementById("fill"),
  detail: document.getElementById("detail"),
  warning: document.getElementById("warning"),
  cancel: document.getElementById("cancel"),
};

const params = new URLSearchParams(location.search);
const manifestUrl = params.get("url");
const directVideoUrl = params.get("video");
const directAudioUrl = params.get("audio");
const directFileUrl = params.get("file");
const mode = params.get("mode") === "audio" ? "audio" : "video";
const wantMp3 = params.get("format") === "mp3";
const baseName = (params.get("name") || "stream").replace(/\.[a-z0-9]{2,4}$/i, "") || "stream";

const controller = new AbortController();
let cancelled = false;
let totalDownloaded = 0;

els.cancel.addEventListener("click", () => {
  if (els.cancel.dataset.finished) return window.close();
  cancelled = true;
  controller.abort();
  setStatus("Cancelled.", "error");
  els.detail.textContent = "Nothing was saved.";
  els.cancel.disabled = true;
});

// ---------------------------------------------------------------------------
// UI helpers
// ---------------------------------------------------------------------------

function formatMB(bytes) {
  return `${(bytes / 1048576).toFixed(1)} MB`;
}

function setStatus(text, cls = "") {
  els.status.textContent = text;
  els.status.className = `status ${cls}`.trim();
}

function setBar(fraction) {
  const pct = Math.max(0, Math.min(100, Math.round(fraction * 100)));
  els.fill.style.width = `${pct}%`;
}

function setDetail(text) {
  els.detail.textContent = text || " ";
}

function showLargeWarning() {
  if (!els.warning.hidden) return;
  els.warning.hidden = false;
  els.warning.textContent =
    "This is a large download. Keep this tab open until it finishes. Merging needs free " +
    "memory or disk space of about the same size again, and can take a minute or two.";
}

function countBytes(n) {
  totalDownloaded += n;
  if (totalDownloaded > LARGE_OUTPUT_BYTES) showLargeWarning();
}

function finish() {
  setBar(1);
  els.cancel.textContent = "Close";
  els.cancel.dataset.finished = "1";
  els.cancel.disabled = false;
}

function checkCancelled() {
  if (cancelled) throw new MuxCancelledError();
}

// ---------------------------------------------------------------------------
// Saving
// ---------------------------------------------------------------------------

function saveBlob(blob, filename) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  // The download keeps its own reference to the data; the URL is only needed to start it.
  setTimeout(() => URL.revokeObjectURL(url), 60000);
}

/** Last-resort path: two files plus the FFmpeg command that joins them. */
function saveSeparately(video, audio, reason) {
  const videoFile = `${baseName}-video.${video.ext}`;
  const audioFile = `${baseName}-audio.${audio.ext}`;
  saveBlob(video.blob, videoFile);
  saveBlob(audio.blob, audioFile);

  const cmd = `ffmpeg -i "${videoFile}" -i "${audioFile}" -c copy "${baseName}.mp4"`;
  navigator.clipboard?.writeText(cmd).catch(() => {});
  setStatus(
    `Saved video and audio as two files — ${formatMB(video.blob.size + audio.blob.size)}`,
    "error"
  );
  setDetail(
    `Merging into one file failed (${reason}). Both tracks were saved separately. ` +
      `To join them, run this command (copied to the clipboard):  ${cmd}`
  );
}

// ---------------------------------------------------------------------------
// Network
// ---------------------------------------------------------------------------

async function fetchOk(url) {
  const res = await fetch(url, { credentials: "include", signal: controller.signal });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res;
}

/** Fetch with one retry. Cancelling is never retried. */
async function fetchWithRetry(url) {
  try {
    return await fetchOk(url);
  } catch (err) {
    if (cancelled) throw new MuxCancelledError();
    await new Promise((r) => setTimeout(r, RETRY_DELAY_MS));
    checkCancelled();
    return fetchOk(url);
  }
}

async function fetchText(url) {
  try {
    return await (await fetchWithRetry(url)).text();
  } catch (err) {
    if (cancelled) throw new MuxCancelledError();
    throw new Error(`could not read the playlist (${err.message})`);
  }
}

/**
 * Download every URL, PARALLEL_FETCHES at a time, keeping the original order.
 * Each part is held as a Blob so the browser can keep large data out of the
 * page's own memory.
 */
async function fetchAllInOrder(urls, onDone) {
  const parts = new Array(urls.length);
  let next = 0;
  let done = 0;

  async function worker() {
    while (next < urls.length) {
      const i = next++;
      checkCancelled();
      let blob;
      try {
        blob = await (await fetchWithRetry(urls[i])).blob();
      } catch (err) {
        if (cancelled) throw new MuxCancelledError();
        throw new Error(`segment ${i + 1} of ${urls.length} could not be downloaded (${err.message})`);
      }
      parts[i] = blob;
      countBytes(blob.size);
      done++;
      onDone(done, blob.size);
    }
  }

  const workers = [];
  for (let w = 0; w < Math.min(PARALLEL_FETCHES, urls.length); w++) workers.push(worker());
  try {
    await Promise.all(workers);
  } catch (err) {
    // Stop the other workers' requests; the first error is what we report.
    next = urls.length;
    throw err;
  }
  return parts;
}

/** Download one direct file, reporting progress from Content-Length when present. */
async function fetchFile(url, onBytes) {
  const res = await fetchWithRetry(url);
  const total = Number(res.headers.get("content-length")) || 0;
  const type = res.headers.get("content-type") || "";
  if (!res.body) {
    const blob = await res.blob();
    onBytes(blob.size, blob.size);
    countBytes(blob.size);
    return { blob, total: blob.size, type };
  }

  // Fold the stream into Blobs every few MB so the page never holds the whole
  // file as one buffer.
  const reader = res.body.getReader();
  const blobs = [];
  let pending = [];
  let pendingBytes = 0;
  let loaded = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    pending.push(value);
    pendingBytes += value.byteLength;
    loaded += value.byteLength;
    countBytes(value.byteLength);
    if (pendingBytes >= 8 * 1048576) {
      blobs.push(new Blob(pending));
      pending = [];
      pendingBytes = 0;
    }
    onBytes(loaded, total);
  }
  if (pending.length) blobs.push(new Blob(pending));
  return { blob: new Blob(blobs), total: total || loaded, type };
}

// ---------------------------------------------------------------------------
// HLS playlists
// ---------------------------------------------------------------------------

function absolute(candidate, base) {
  return new URL(candidate.trim(), base).toString();
}

/** Parse a playlist into either variants (master) or segments (media). */
function parsePlaylist(text, baseUrl) {
  const lines = text.split(/\r?\n/);
  const variants = [];
  const segments = [];
  const audioGroups = new Map(); // GROUP-ID -> audio playlist url
  let initUrl = null;
  let encrypted = false;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line) continue;

    if (line.startsWith("#EXT-X-KEY") || line.startsWith("#EXT-X-SESSION-KEY")) {
      if (!/METHOD=NONE/i.test(line)) encrypted = true;
    } else if (line.startsWith("#EXT-X-MAP:")) {
      const m = /URI="([^"]+)"/.exec(line);
      if (m) initUrl = absolute(m[1], baseUrl);
    } else if (line.startsWith("#EXT-X-MEDIA:") && /TYPE=AUDIO/i.test(line)) {
      // Renditions that keep audio in its own playlist. Prefer the DEFAULT one.
      const g = /GROUP-ID="([^"]+)"/i.exec(line);
      const u = /URI="([^"]+)"/i.exec(line);
      if (g && u && (!audioGroups.has(g[1]) || /DEFAULT=YES/i.test(line))) {
        audioGroups.set(g[1], absolute(u[1], baseUrl));
      }
    } else if (line.startsWith("#EXT-X-STREAM-INF:")) {
      const next = (lines[i + 1] || "").trim();
      if (next && !next.startsWith("#")) {
        const res = /RESOLUTION=(\d+)x(\d+)/i.exec(line);
        const bw = /BANDWIDTH=(\d+)/i.exec(line);
        const aud = /AUDIO="([^"]+)"/i.exec(line);
        const codecs = /CODECS="([^"]+)"/i.exec(line);
        variants.push({
          url: absolute(next, baseUrl),
          height: res ? parseInt(res[2], 10) : 0,
          bandwidth: bw ? parseInt(bw[1], 10) : 0,
          codecs: codecs ? codecs[1] : "",
          // No AUDIO attribute means the rendition already carries its own sound.
          audioGroup: aud ? aud[1] : null,
        });
        i++; // the URI line belongs to this variant, not to the segment list
      }
    } else if (!line.startsWith("#")) {
      segments.push(absolute(line, baseUrl));
    }
  }
  return { variants, segments, initUrl, encrypted, audioGroups };
}

const hasAudioCodec = (v) => !v.codecs || /mp4a|ac-3|ec-3|opus|mp3|flac/i.test(v.codecs);

/** File extension for joined segments that were not converted. */
function rawExtension(track, kind) {
  if (track.isFmp4) return kind === "audio" ? "m4a" : "mp4";
  if (/\.aac(\?|$)/i.test(track.firstSegment)) return "aac";
  return "ts";
}

/**
 * Download every segment of one media playlist and return the joined data.
 * `label` is used in the status line, e.g. "Downloading video — 42 of 118 segments".
 */
async function downloadTrack(playlistUrl, label) {
  const pl = parsePlaylist(await fetchText(playlistUrl), playlistUrl);
  if (pl.encrypted) throw new Error("this stream is encrypted, so it cannot be saved");
  if (!pl.segments.length) throw new Error("no segments found");

  const total = pl.segments.length;
  let bytes = 0;
  const show = (done) => {
    setStatus(`Downloading ${label} — ${done} of ${total} segments`);
    setBar(done / total);
    setDetail(`${done} / ${total} segments  ·  ${formatMB(bytes)}`);
  };
  show(0);

  const parts = [];
  if (pl.initUrl) {
    const init = await (await fetchWithRetry(pl.initUrl)).blob();
    countBytes(init.size);
    bytes += init.size;
    parts.push(init);
  }
  const segs = await fetchAllInOrder(pl.segments, (done, size) => {
    bytes += size;
    show(done);
  });
  parts.push(...segs);

  const isFmp4 = Boolean(pl.initUrl) || /\.(m4s|mp4|m4a|m4v)(\?|$)/i.test(pl.segments[0]);
  return {
    blob: new Blob(parts, { type: isFmp4 ? "video/mp4" : "video/mp2t" }),
    isFmp4,
    firstSegment: pl.segments[0],
  };
}

/** Read the playlist at `url` and decide what to download. */
async function resolveStream(url) {
  const top = parsePlaylist(await fetchText(url), url);
  if (top.encrypted) throw new Error("this stream is encrypted, so it cannot be saved");
  if (top.segments.length || !top.variants.length) {
    // A single rendition chosen by the user: `?url=<variant>&audio=<audio playlist>`
    // names its separate sound track, since a variant playlist cannot say so itself.
    return { videoUrl: url, audioUrl: directAudioUrl || null, muxedUrl: url, height: 0 };
  }

  const ranked = [...top.variants].sort(
    (a, b) => b.height - a.height || b.bandwidth - a.bandwidth
  );
  // Highest quality wins; among equals prefer a rendition that already contains
  // its own audio, since that needs no merge.
  const first = ranked[0];
  const best = ranked.find((v) => !v.audioGroup && v.height === first.height) || first;
  const audioUrl = best.audioGroup ? top.audioGroups.get(best.audioGroup) || null : null;

  // For audio-only saves from streams without a separate audio rendition, the
  // smallest rendition that carries sound saves the most bandwidth.
  const smallestWithSound = [...top.variants]
    .filter(hasAudioCodec)
    .sort((a, b) => a.bandwidth - b.bandwidth)[0];

  return {
    videoUrl: best.url,
    audioUrl,
    muxedUrl: (smallestWithSound || best).url,
    height: best.height,
  };
}

// ---------------------------------------------------------------------------
// Flows
// ---------------------------------------------------------------------------

function mergeProgress(label) {
  setStatus(label);
  setBar(0);
  setDetail("Copying tracks into one file. Nothing is re-encoded.");
  return (fraction) => setBar(fraction);
}

function savedNote(result, extra) {
  const disk =
    result.storage === "disk"
      ? " It was built in the browser's own storage to save memory; that temporary copy is cleared automatically on a later save."
      : "";
  return `${extra}${disk}`;
}

async function runVideo() {
  setStatus("Reading playlist…");
  const stream = await resolveStream(manifestUrl);

  if (stream.audioUrl) {
    const video = await downloadTrack(stream.videoUrl, "video");
    checkCancelled();
    const audio = await downloadTrack(stream.audioUrl, "audio");
    checkCancelled();

    try {
      const result = await mergeTracks(video.blob, audio.blob, {
        signal: controller.signal,
        onProgress: mergeProgress("Merging video and audio"),
      });
      saveBlob(result.blob, `${baseName}.mp4`);
      setStatus(`Saved — ${formatMB(result.blob.size)}`, "done");
      setDetail(savedNote(result, "Saved as one .mp4 with video and audio. Nothing was re-encoded."));
    } catch (err) {
      if (cancelled || err instanceof MuxCancelledError) throw err;
      console.error("Merge failed", err);
      saveSeparately(
        { blob: video.blob, ext: rawExtension(video, "video") },
        { blob: audio.blob, ext: rawExtension(audio, "audio") },
        err.message
      );
    }
    return;
  }

  const media = await downloadTrack(stream.videoUrl, "video");
  checkCancelled();

  if (media.isFmp4) {
    // An init segment followed by its fragments is already a playable MP4.
    saveBlob(media.blob, `${baseName}.mp4`);
    setStatus(`Saved — ${formatMB(media.blob.size)}`, "done");
    setDetail("Saved as .mp4 with audio included.");
    return;
  }

  try {
    const result = await remuxToMp4(media.blob, {
      signal: controller.signal,
      onProgress: mergeProgress("Converting to MP4"),
    });
    saveBlob(result.blob, `${baseName}.mp4`);
    setStatus(`Saved — ${formatMB(result.blob.size)}`, "done");
    setDetail(savedNote(result, "Saved as .mp4. Nothing was re-encoded."));
  } catch (err) {
    if (cancelled || err instanceof MuxCancelledError) throw err;
    console.error("Remux failed", err);
    const ext = rawExtension(media, "video");
    saveBlob(media.blob, `${baseName}.${ext}`);
    setStatus(`Saved — ${formatMB(media.blob.size)}`, "done");
    setDetail(
      `Saved as .${ext} because converting it to MP4 failed (${err.message}). It plays in VLC; ` +
        `ffmpeg -i "${baseName}.${ext}" -c copy "${baseName}.mp4" makes an MP4.`
    );
  }
}

async function runAudio() {
  setStatus("Reading playlist…");
  const stream = await resolveStream(manifestUrl);
  const separate = Boolean(stream.audioUrl);
  const track = await downloadTrack(separate ? stream.audioUrl : stream.muxedUrl, "audio");
  checkCancelled();

  if (wantMp3) {
    await saveAsMp3(track.blob, rawExtension(track, separate ? "audio" : "video"));
    return;
  }

  try {
    const result = await extractAudio(track.blob, {
      signal: controller.signal,
      onProgress: mergeProgress("Saving the audio track"),
    });
    saveBlob(result.blob, `${baseName}.m4a`);
    setStatus(`Saved — ${formatMB(result.blob.size)}`, "done");
    setDetail(savedNote(result, "Saved the audio as .m4a. Nothing was re-encoded."));
  } catch (err) {
    if (cancelled || err instanceof MuxCancelledError) throw err;
    console.error("Audio extraction failed", err);
    // Keep what was downloaded. For a separate audio rendition that is the audio
    // itself; for a muxed stream it still contains the video too.
    const ext = rawExtension(track, separate ? "audio" : "video");
    saveBlob(track.blob, `${baseName}.${ext}`);
    setStatus(`Saved — ${formatMB(track.blob.size)}`, "done");
    setDetail(
      separate
        ? `Saved the audio as .${ext} because converting it to .m4a failed (${err.message}).`
        : `Could not separate the audio (${err.message}), so the full stream was saved as .${ext}. ` +
          `ffmpeg -i "${baseName}.${ext}" -vn -c copy "${baseName}.m4a" extracts the audio.`
    );
  }
}

/** Convert to MP3 and save; if that fails, keep the original file. */
async function saveAsMp3(blob, originalExt) {
  try {
    const result = await toMp3(blob, {
      signal: controller.signal,
      onProgress: mergeProgress("Converting to MP3"),
    });
    saveBlob(result.blob, `${baseName}.mp3`);
    setStatus(`Saved — ${formatMB(result.blob.size)}`, "done");
    setDetail("Saved as .mp3 (192 kbps).");
  } catch (err) {
    if (cancelled || err instanceof MuxCancelledError) throw err;
    console.error("MP3 conversion failed", err);
    if (/unrecognizable format|unsupported or unrecognizable/i.test(err.message)) {
      // Not a media file at all (for example audio a site scrambles for its own
      // player): saving it would give a file nothing can open.
      setStatus("Could not save this audio", "error");
      setDetail("The site sends this file in a scrambled form that only its own player can decode, so nothing was saved. If the site has its own download button, use that.");
      return;
    }
    saveBlob(blob, `${baseName}.${originalExt}`);
    setStatus(`Saved — ${formatMB(blob.size)}`, "done");
    setDetail(`Could not convert to MP3 (${err.message}), so the original .${originalExt} file was saved.`);
  }
}

async function runFileToMp3() {
  setStatus("Downloading");
  const file = await fetchFile(directFileUrl, (loaded, total) => {
    setBar(total ? loaded / total : 0);
    setDetail(total ? `${formatMB(loaded)} of ${formatMB(total)}` : formatMB(loaded));
  });
  checkCancelled();
  await saveAsMp3(file.blob, extensionFor(directFileUrl, file.type, "audio"));
}

function extensionFor(url, type, kind) {
  const fromType = { "video/mp4": "mp4", "audio/mp4": "m4a", "video/webm": "webm", "audio/webm": "weba", "audio/mpeg": "mp3", "audio/aac": "aac" }[type.split(";")[0].trim()];
  if (fromType) return fromType;
  const m = /\.([a-z0-9]{2,4})(?:[?#]|$)/i.exec(new URL(url).pathname);
  return m ? m[1].toLowerCase() : kind === "audio" ? "m4a" : "mp4";
}

async function runDirect() {
  setStatus("Downloading video and audio");
  const progress = { video: [0, 0], audio: [0, 0] };
  const show = () => {
    const loaded = progress.video[0] + progress.audio[0];
    const total = progress.video[1] + progress.audio[1];
    const known = progress.video[1] > 0 && progress.audio[1] > 0;
    if (known && total > LARGE_OUTPUT_BYTES) showLargeWarning();
    setBar(known ? loaded / total : 0);
    setDetail(known ? `${formatMB(loaded)} of ${formatMB(total)}` : formatMB(loaded));
  };
  const track = (kind) => (loaded, total) => {
    progress[kind] = [loaded, total];
    show();
  };

  const [video, audio] = await Promise.all([
    fetchFile(directVideoUrl, track("video")),
    fetchFile(directAudioUrl, track("audio")),
  ]);
  checkCancelled();

  try {
    const result = await mergeTracks(video.blob, audio.blob, {
      signal: controller.signal,
      onProgress: mergeProgress("Merging video and audio"),
    });
    saveBlob(result.blob, `${baseName}.mp4`);
    setStatus(`Saved — ${formatMB(result.blob.size)}`, "done");
    setDetail(savedNote(result, "Saved as one .mp4 with video and audio. Nothing was re-encoded."));
  } catch (err) {
    if (cancelled || err instanceof MuxCancelledError) throw err;
    console.error("Merge failed", err);
    saveSeparately(
      { blob: video.blob, ext: extensionFor(directVideoUrl, video.type, "video") },
      { blob: audio.blob, ext: extensionFor(directAudioUrl, audio.type, "audio") },
      err.message
    );
  }
}

async function run() {
  cleanUpTemporaryFiles();

  let flow;
  if (directFileUrl) flow = runFileToMp3;
  else if (directVideoUrl && directAudioUrl) flow = runDirect;
  else if (manifestUrl) flow = mode === "audio" ? runAudio : runVideo;
  else {
    setStatus("No stream URL was provided.", "error");
    return;
  }

  try {
    await flow();
    finish();
  } catch (err) {
    if (cancelled || err instanceof MuxCancelledError) return;
    console.error(err);
    setStatus(`Failed: ${err.message}`, "error");
    setDetail(
      /encrypted/.test(err.message)
        ? "Encrypted streams are not supported."
        : "The stream may require site authentication or block direct access."
    );
    els.cancel.textContent = "Close";
    els.cancel.dataset.finished = "1";
  }
}

run();
