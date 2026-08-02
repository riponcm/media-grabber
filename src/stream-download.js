/**
 * Media Grabber - HLS stream saver
 *
 * Fetches an HLS playlist, downloads its segments in order, and joins them into
 * a single file. No re-encoding and no bundled codec library:
 *   - fMP4 playlists (an #EXT-X-MAP init segment + .m4s parts) concatenate
 *     directly into a valid .mp4
 *   - MPEG-TS playlists concatenate into a playable .ts
 *
 * Encrypted playlists are reported rather than processed.
 */

const els = {
  status: document.getElementById("status"),
  fill: document.getElementById("fill"),
  detail: document.getElementById("detail"),
  cancel: document.getElementById("cancel"),
};

const params = new URLSearchParams(location.search);
const manifestUrl = params.get("url");
const suggestedName = params.get("name") || "stream";

const controller = new AbortController();
let cancelled = false;

els.cancel.addEventListener("click", () => {
  cancelled = true;
  controller.abort();
  setStatus("Cancelled.", "error");
  els.cancel.disabled = true;
});

function setStatus(text, cls = "") {
  els.status.textContent = text;
  els.status.className = `status ${cls}`.trim();
}

function setProgress(done, total, bytes) {
  const pct = total ? Math.round((done / total) * 100) : 0;
  els.fill.style.width = `${pct}%`;
  els.detail.textContent = `${done} / ${total} segments  ·  ${(bytes / 1048576).toFixed(1)} MB`;
}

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

    if (line.startsWith("#EXT-X-KEY")) {
      if (!/METHOD=NONE/i.test(line)) encrypted = true;
    } else if (line.startsWith("#EXT-X-MAP:")) {
      const m = /URI="([^"]+)"/.exec(line);
      if (m) initUrl = absolute(m[1], baseUrl);
    } else if (line.startsWith("#EXT-X-MEDIA:") && /TYPE=AUDIO/i.test(line)) {
      // Renditions that keep audio in its own playlist.
      const g = /GROUP-ID="([^"]+)"/i.exec(line);
      const u = /URI="([^"]+)"/i.exec(line);
      if (g && u && !audioGroups.has(g[1])) audioGroups.set(g[1], absolute(u[1], baseUrl));
    } else if (line.startsWith("#EXT-X-STREAM-INF:")) {
      const next = (lines[i + 1] || "").trim();
      if (next && !next.startsWith("#")) {
        const res = /RESOLUTION=(\d+)x(\d+)/i.exec(line);
        const bw = /BANDWIDTH=(\d+)/i.exec(line);
        const aud = /AUDIO="([^"]+)"/i.exec(line);
        variants.push({
          url: absolute(next, baseUrl),
          height: res ? parseInt(res[2], 10) : 0,
          bandwidth: bw ? parseInt(bw[1], 10) : 0,
          // No AUDIO attribute means the rendition already carries its own sound.
          audioGroup: aud ? aud[1] : null,
        });
      }
    } else if (!line.startsWith("#")) {
      segments.push(absolute(line, baseUrl));
    }
  }
  return { variants, segments, initUrl, encrypted, audioGroups };
}

async function fetchText(url) {
  const res = await fetch(url, { credentials: "include", signal: controller.signal });
  if (!res.ok) throw new Error(`HTTP ${res.status} fetching playlist`);
  return res.text();
}

/** Download every segment of one media playlist and return the joined bytes. */
async function downloadTrack(playlistUrl, label) {
  const pl = parsePlaylist(await fetchText(playlistUrl), playlistUrl);
  if (pl.encrypted) throw new Error("stream is encrypted");
  if (!pl.segments.length) throw new Error("no segments found");

  const queue = pl.initUrl ? [pl.initUrl, ...pl.segments] : pl.segments;
  const parts = [];
  let bytes = 0;

  setStatus(`Downloading ${label} — ${pl.segments.length} segments…`);
  for (let i = 0; i < queue.length; i++) {
    if (cancelled) throw new Error("cancelled");
    const res = await fetch(queue[i], { credentials: "include", signal: controller.signal });
    if (!res.ok) throw new Error(`HTTP ${res.status} on segment ${i + 1}`);
    const buf = await res.arrayBuffer();
    parts.push(buf);
    bytes += buf.byteLength;
    setProgress(i + 1, queue.length, bytes);
  }

  const isFmp4 = Boolean(pl.initUrl) || /\.m4s(\?|$)/i.test(pl.segments[0]);
  return { parts, bytes, isFmp4 };
}

function saveBlob(parts, mime, filename) {
  const url = URL.createObjectURL(new Blob(parts, { type: mime }));
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 30000);
}

async function run() {
  if (!manifestUrl) {
    setStatus("No stream URL was provided.", "error");
    return;
  }

  try {
    setStatus("Reading playlist…");
    const baseName = suggestedName.replace(/\.[a-z0-9]+$/i, "");
    let videoUrl = manifestUrl;
    let audioUrl = null;

    const master = parsePlaylist(await fetchText(manifestUrl), manifestUrl);

    if (!master.segments.length && master.variants.length) {
      const ranked = master.variants.sort(
        (a, b) => b.height - a.height || b.bandwidth - a.bandwidth
      );
      // Highest quality wins; among equals prefer a rendition that already contains
      // its own audio, so the result is a single file instead of two.
      const top = ranked[0];
      const best = ranked.find((v) => !v.audioGroup && v.height === top.height) || top;

      videoUrl = best.url;
      if (best.audioGroup) audioUrl = master.audioGroups.get(best.audioGroup) || null;
      setStatus(`Selected ${best.height ? best.height + "p" : "best"} rendition…`);
    }

    const video = await downloadTrack(videoUrl, audioUrl ? "video" : "stream");
    const videoExt = video.isFmp4 ? "mp4" : "ts";
    saveBlob(
      video.parts,
      video.isFmp4 ? "video/mp4" : "video/mp2t",
      `${baseName}${audioUrl ? "-video" : ""}.${videoExt}`
    );

    if (!audioUrl) {
      setStatus(`Saved — ${(video.bytes / 1048576).toFixed(1)} MB`, "done");
      els.detail.textContent = video.isFmp4
        ? "Saved as .mp4 with audio included."
        : "Saved as .ts (plays in VLC; ffmpeg -i file.ts -c copy file.mp4 makes an MP4).";
    } else {
      // This rendition keeps sound in a separate playlist, so fetch it too.
      const audio = await downloadTrack(audioUrl, "audio");
      const audioExt = audio.isFmp4 ? "m4a" : "aac";
      saveBlob(audio.parts, audio.isFmp4 ? "audio/mp4" : "audio/aac", `${baseName}-audio.${audioExt}`);

      const cmd = `ffmpeg -i "${baseName}-video.${videoExt}" -i "${baseName}-audio.${audioExt}" -c copy "${baseName}.mp4"`;
      navigator.clipboard.writeText(cmd).catch(() => {});
      const total = ((video.bytes + audio.bytes) / 1048576).toFixed(1);
      setStatus(`Saved video + audio — ${total} MB`, "done");
      els.detail.textContent = `This stream stores sound separately. Command copied to clipboard:  ${cmd}`;
    }

    els.cancel.textContent = "Close";
    els.cancel.onclick = () => window.close();
  } catch (err) {
    if (cancelled) return;
    setStatus(`Failed: ${err.message}`, "error");
    els.detail.textContent = "The stream may require site authentication or block direct access.";
  }
}

run();
