/**
 * Media Grabber - content script
 *
 * Scans the page for <audio>, <video> and <source> elements and reports their
 * URLs to the background worker. Re-scans when the DOM changes or media starts
 * playing, since many players inject media late.
 */

(function () {
  // blob: sources can't be downloaded; MSE capture covers them.
  const URL_PATTERN = /^https?:/;
  const RESCAN_DELAY_MS = 800;
  const MIN_REAL_SECONDS = 5; // shorter unplayed media is an interface sound or a preview

  // After the extension is reloaded or updated, this copy of the script keeps
  // running in pages that were already open, but can no longer reach the
  // extension: chrome.runtime calls then throw "Extension context invalidated"
  // before any promise exists, so .catch() does not help. Check first, and
  // stop listening once the connection is gone.
  const cleanups = [];
  let dead = false;
  function alive() {
    if (dead) return false;
    try {
      if (chrome.runtime && chrome.runtime.id) return true;
    } catch (e) {
      /* fall through */
    }
    dead = true;
    for (const fn of cleanups.splice(0)) {
      try {
        fn();
      } catch (e) {
        /* ignore */
      }
    }
    return false;
  }
  function send(message, callback) {
    if (!alive()) return;
    try {
      if (callback) {
        chrome.runtime.sendMessage(message, (resp) => {
          void chrome.runtime.lastError;
          callback(resp);
        });
      } else {
        chrome.runtime.sendMessage(message).catch(() => {});
      }
    } catch (e) {
      alive();
    }
  }
  function listen(target, type, fn, capture) {
    target.addEventListener(type, fn, capture);
    cleanups.push(() => target.removeEventListener(type, fn, capture));
  }

  /** Collect media element URLs and report them to the background worker. */
  function collectMedia() {
    const items = [];

    for (const el of document.querySelectorAll("audio, video, source")) {
      // Pages keep short interface sounds and unplayed previews in the DOM.
      // List an element only once it has played or is clearly a real recording;
      // the rest stay hidden until used (playing it triggers a rescan).
      const media = el.tagName === "SOURCE" ? el.parentElement : el;
      const known = !!media && media instanceof HTMLMediaElement && Number.isFinite(media.duration) && media.duration > 0;
      const used = !!media && media instanceof HTMLMediaElement && (
        known
          ? media.duration >= MIN_REAL_SECONDS // even when played: click and notification sounds play
          : !media.paused || media.currentTime > 0 || media.played.length > 0
      );
      // currentSrc is what is actually playing; fall back to declared src.
      for (const url of [el.currentSrc, el.src, el.getAttribute("src")]) {
        if (url && URL_PATTERN.test(url)) {
          items.push({ url, tag: el.tagName.toLowerCase(), used });
        }
      }
    }

    if (items.length) {
      send({ type: "dom-media", items });
    }
  }

  // Initial scan.
  collectMedia();

  // Prevent duplicate listener registration if re-executed by the popup refresh button
  if (window.__media_grabber_content_injected__) return;
  window.__media_grabber_content_injected__ = true;

  // Re-scan on DOM mutations (throttled).
  let rescanScheduled = false;
  const observer = new MutationObserver(() => {
    if (rescanScheduled) return;
    rescanScheduled = true;
    setTimeout(() => {
      rescanScheduled = false;
      collectMedia();
    }, RESCAN_DELAY_MS);
  });

  cleanups.push(() => observer.disconnect());
  if (document.documentElement) {
    observer.observe(document.documentElement, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ["src"],
    });
  }

  // Re-scan when any media element begins playback.
  listen(document, "play", collectMedia, true);
  listen(document, "loadedmetadata", collectMedia, true);

  // ---------------------------------------------------------------------------
  // Visible <video> reports: let the engine attach poster/duration and know
  // which video is actually playing.
  // ---------------------------------------------------------------------------

  const MIN_W = 200;
  const MIN_H = 110;
  const frameToken = Math.random().toString(36).slice(2, 8);
  const elementIds = new WeakMap();
  let elementCounter = 0;

  /**
   * A human title for a player, taken from the post around it. On a feed the tab
   * title is the same for every video ("Home"), so the surrounding text is the
   * only thing that tells them apart. Returns "" when nothing usable is found.
   */
  function contextTitle(el) {
    const clean = (s) => String(s || "").replace(/\s+/g, " ").trim();
    // Lines that are page furniture rather than a description of the video.
    const isNoise = (line) =>
      line.length < 12 ||
      /^[@#]\S+$/.test(line) ||
      /^https?:\/\//i.test(line) ||
      /^[\d\s.,:·•|/%+-]+[a-z]{0,3}$/i.test(line) ||
      /\b(ago|hrs?|hours?|mins?|minutes?|yesterday|sponsored|promoted)\b/i.test(line) && line.length < 28 ||
      !/\s/.test(line);

    const post = el.closest('article, [role="article"]');
    if (post) {
      const lines = String(post.innerText || "").split(/\n+/).map(clean).filter(Boolean);
      const text = lines.find((l) => !isNoise(l));
      // The first line of a post is normally its author.
      const author = lines[0] && lines[0].length <= 40 ? lines[0] : "";
      if (text) return (author && text !== author ? `${author} - ${text}` : text).slice(0, 90);
      if (author) return `${author} video`;
    }
    const label = clean(el.getAttribute("aria-label") || el.getAttribute("title"));
    if (label && !isNoise(label)) return label.slice(0, 90);
    return "";
  }

  /**
   * What the page tells the browser's media controls is playing (title, artist,
   * cover art). Music sites set this for every track, even when the page itself
   * only says "Library". Only trusted while something on the page is playing.
   */
  function nowPlaying() {
    try {
      const m = navigator.mediaSession && navigator.mediaSession.metadata;
      if (!m || !m.title) return null;
      const playing = [...document.querySelectorAll("audio, video")].some((el) => !el.paused && !el.ended);
      if (!playing) return null;
      const art = [...(m.artwork || [])]
        .filter((a) => a && /^https?:/i.test(a.src))
        .sort((a, b) => (parseInt(b.sizes, 10) || 0) - (parseInt(a.sizes, 10) || 0))[0];
      return {
        title: String(m.title).slice(0, 120),
        artist: String(m.artist || "").slice(0, 80),
        artwork: art ? art.src : "",
      };
    } catch (e) {
      return null;
    }
  }

  /** The player the user is looking at: largest on screen, playing ones first. */
  function visibleVideo() {
    let best = null;
    for (const v of document.querySelectorAll("video")) {
      const r = v.getBoundingClientRect();
      const x = Math.max(0, r.left);
      const y = Math.max(0, r.top);
      const w = Math.min(window.innerWidth, r.right) - x;
      const h = Math.min(window.innerHeight, r.bottom) - y;
      if (w < MIN_W || h < MIN_H) continue;
      const score = w * h * (v.paused ? 1 : 4);
      if (!best || score > best.score) best = { el: v, x, y, w, h, score };
    }
    return best;
  }

  function reportVideoElement(event) {
    const el = event.target;
    if (!(el instanceof HTMLVideoElement)) return;
    // Small or hidden players are previews/ads, not what the user is watching.
    const rect = el.getBoundingClientRect();
    if (rect.width < MIN_W || rect.height < MIN_H) return;
    // Metadata alone counts only for on-screen players (feeds preload off-screen ones).
    const onScreen =
      rect.bottom > 0 && rect.right > 0 && rect.top < window.innerHeight && rect.left < window.innerWidth;
    if (event.type !== "play" && !onScreen) return;
    if (!elementIds.has(el)) elementIds.set(el, `${frameToken}-${++elementCounter}`);
    send({
        type: "video-element",
        info: {
          elementId: elementIds.get(el),
          currentSrc: el.currentSrc || "",
          poster: el.poster || "",
          title: contextTitle(el),
          duration: Number.isFinite(el.duration) ? el.duration : null,
          videoWidth: el.videoWidth || 0,
          videoHeight: el.videoHeight || 0,
          time: Date.now(),
          event: event.type,
        },
      });
  }

  listen(document, "play", reportVideoElement, true);
  listen(document, "loadedmetadata", reportVideoElement, true);

  // ---------------------------------------------------------------------------
  // Dev-only debug bridge: automation can read this tab's grouped videos.
  // Store builds carry update_url in the manifest, which keeps this inert.
  // ---------------------------------------------------------------------------

  if (!("update_url" in chrome.runtime.getManifest()) && window === window.top) {
    window.addEventListener("message", (event) => {
      if (event.source !== window || !event.data || event.data.source !== "media-grabber-debug") return;
      if (event.data.type !== "dump") return;
      send({ type: "get-media" }, (resp) => {
        window.postMessage({ source: "media-grabber-debug-result", videos: (resp && resp.videos) || [] }, "*");
      });
    });
  }

  // ---------------------------------------------------------------------------
  // Capture export: inject-hook.js hands over the captured tracks as Blobs and
  // they are combined here into one file by a stream copy (no re-encoding).
  // This runs in the content script rather than an extension page because the
  // Blobs belong to the page's origin: an extension page cannot read them, and
  // runtime messages cannot carry hundreds of MB.
  // ---------------------------------------------------------------------------

  // The merge is built in memory (the site's own storage is not used), so very
  // large captures are saved as separate tracks instead.
  const MAX_MERGE_BYTES = 1.5 * 1024 * 1024 * 1024;
  // Tracks are only accepted shortly after this frame asked for them.
  const EXPORT_REQUEST_MS = 30000;
  const exportRequests = new Map(); // streamId -> {name, time}
  const fastRequests = new Map(); // streamId -> {name}: whole-video captures asked for here
  const exportsRunning = new Set();

  /** Tell the popup (if it is still open) how the export went. */
  function reportExport(result) {
    // If the extension was reloaded since this page loaded, the files are saved regardless.
    send({ type: "mse-export-result-relay", result });
  }

  /** A file name Windows accepts, or capture-<timestamp>. */
  function safeFileName(name) {
    let s = String(name || "")
      .replace(/[\\/:*?"<>|\u0000-\u001f\u007f]/g, " ")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, 100)
      .replace(/^[. ]+|[. ]+$/g, "");
    if (/^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(s)) s = "_" + s;
    return s || `capture-${Date.now()}`;
  }

  function saveBlob(blob, filename) {
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = filename;
    a.style.display = "none";
    (document.body || document.documentElement).appendChild(a);
    a.click();
    a.remove();
    // The download holds its own reference once it starts; free ours later.
    setTimeout(() => URL.revokeObjectURL(url), 60000);
  }

  function extensionFor(track) {
    if (/webm/i.test(track.blob.type)) return "webm";
    return track.isAudioOnly ? "m4a" : "mp4";
  }

  /** The old two-file save, plus the FFmpeg command that would combine them. */
  function saveSeparately(tracks) {
    const stamp = Date.now();
    const saved = [];
    for (const t of tracks) {
      const fname = `mse-${t.isAudioOnly ? "audio" : "video"}-${stamp}.${extensionFor(t)}`;
      saveBlob(t.blob, fname);
      saved.push(fname);
    }
    const muxCommand =
      saved.length > 1
        ? `ffmpeg ${saved.map((f) => `-i "${f}"`).join(" ")} -c copy "output-${stamp}.mp4"`
        : null;
    return { saved, muxCommand };
  }

  /** "Audio only": save just the sound of a capture, as .m4a (or .webm). */
  async function exportAudio(streamId, base, tracks) {
    const audio = tracks.filter((t) => t.isAudioOnly);
    // Sound normally has its own track; otherwise look inside the single track.
    const src = audio.length ? audio[audio.length - 1] : tracks[0];
    const webm = /webm/i.test(src.blob.type);
    const fname = `${base}.${webm ? "webm" : "m4a"}`;
    try {
      if (src.blob.size > MAX_MERGE_BYTES) throw new Error("too large to rewrite in the page");
      const { extractAudio } = await loadMux();
      const { blob } = await extractAudio(src.blob, { format: webm ? "webm" : "mp4", inPage: true });
      if (!blob.size || (audio.length && blob.size < src.blob.size * 0.85)) {
        throw new Error("the audio file came out incomplete");
      }
      saveBlob(blob, fname);
    } catch (err) {
      if (!audio.length) {
        reportExport({ streamId, success: false, error: "No sound was captured for this video yet" });
        return;
      }
      // The captured audio track is playable as it is; keep it untouched.
      console.warn(`[Media Grabber] Saving the captured audio as is: ${(err && err.message) || err}`);
      saveBlob(src.blob, fname);
    }
    reportExport({ streamId, success: true, merged: false, audioOnly: true, savedInPage: true, savedFiles: [fname] });
  }

  /** The merge library; unreachable once the extension was reloaded. */
  function loadMux() {
    if (!alive()) return Promise.reject(new Error("Media Grabber was updated. Reload this page and try again"));
    return import(chrome.runtime.getURL("src/lib/mux-tracks.js"));
  }

  async function exportTracks(streamId, name, tracks, mode) {
    // Tells the popup the owning frame has the request; merging can take a while.
    reportExport({ streamId, pending: true });
    const base = safeFileName(name);
    if (mode === "audio") return exportAudio(streamId, base, tracks);

    if (tracks.length === 1) {
      const fname = `${base}.${extensionFor(tracks[0])}`;
      saveBlob(tracks[0].blob, fname);
      reportExport({ streamId, success: true, merged: false, savedInPage: true, savedFiles: [fname] });
      return;
    }

    const video = tracks.filter((t) => !t.isAudioOnly);
    const audio = tracks.filter((t) => t.isAudioOnly);
    let reason = "";
    if (video.length !== 1 || audio.length !== 1) {
      reason = "more than one video or audio track";
    } else {
      const total = video[0].blob.size + audio[0].blob.size;
      const webm = /webm/i.test(video[0].blob.type) && /webm/i.test(audio[0].blob.type);
      if (total > MAX_MERGE_BYTES) {
        reason = "too large to combine in the page";
      } else {
        try {
          const { mergeTracks } = await loadMux();
          const { blob } = await mergeTracks(video[0].blob, audio[0].blob, {
            format: webm ? "webm" : "mp4",
            inPage: true,
          });
          // A stream copy keeps every sample, so a much smaller result means part
          // of the capture was not understood. Keep the original tracks instead.
          if (blob.size < total * 0.85) throw new Error("the combined file came out incomplete");
          const fname = `${base}.${webm ? "webm" : "mp4"}`;
          saveBlob(blob, fname);
          reportExport({ streamId, success: true, merged: true, savedInPage: true, savedFiles: [fname] });
          return;
        } catch (err) {
          reason = (err && err.message) || String(err);
        }
      }
    }

    console.warn(`[Media Grabber] Saving the capture as separate tracks: ${reason}`);
    const { saved, muxCommand } = saveSeparately(tracks);
    reportExport({
      streamId,
      success: true,
      merged: false,
      savedInPage: true,
      savedFiles: saved,
      muxCommand,
      error: reason,
    });
  }

  function onExportTracks(payload) {
    const { streamId, tracks } = payload || {};
    const request = exportRequests.get(streamId);
    // Only take tracks this frame asked for; the page can post messages too.
    if (!request || Date.now() - request.time > EXPORT_REQUEST_MS) return;
    exportRequests.delete(streamId);
    if (!Array.isArray(tracks) || !tracks.length || !tracks.every((t) => t && t.blob instanceof Blob)) {
      reportExport({ streamId, success: false, error: "The captured data could not be read" });
      return;
    }
    if (exportsRunning.has(streamId)) {
      reportExport({ streamId, pending: true });
      return;
    }
    exportsRunning.add(streamId);
    exportTracks(streamId, request.name, tracks, request.mode)
      .catch((err) => reportExport({ streamId, success: false, error: (err && err.message) || String(err) }))
      .finally(() => exportsRunning.delete(streamId));
  }

  // ---------------------------------------------------------------------------
  // Listen for MAIN world injection messages (from src/inject-hook.js)
  // ---------------------------------------------------------------------------

  window.addEventListener("message", (event) => {
    if (event.source !== window || !event.data || event.data.source !== "media-grabber-hook") return;

    const { type, payload } = event.data;

    if (type === "mse-export-tracks") {
      onExportTracks(payload);
    } else if (type === "mse-fast-capture") {
      // "Capture whole video" progress from the frame that owns the stream.
      const { streamId, state } = payload || {};
      const request = fastRequests.get(streamId);
      if (!request) return;
      send({ type: "fast-capture-state", result: payload });
      if (state === "started") return;
      fastRequests.delete(streamId);
      if (state === "done") {
        // The whole video is loaded: save it, as "Save capture" would.
        exportRequests.set(streamId, { name: request.name, mode: "video", time: Date.now() });
        window.postMessage({ source: "media-grabber-content", type: "export-mse-stream", streamId }, "*");
      }
    } else if (type === "social-media-url" || type === "stream-playlist") {
      // Video URL from targeted API parsing or HLS/DASH playlist — relay to background.
      send({ type: "hook-media", item: payload });
    } else if (type === "mse-stream-update") {
      send({ type: "mse-stream-update", stream: payload });
    } else if (type === "mse-export-result") {
      // Forward export result to runtime message listeners
      send({ type: "mse-export-result-relay", result: payload });
    }
  });

  // Handle export commands from popup UI
  chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    if (message.type === "export-mse-stream") {
      // Every frame gets the request but only one owns the stream; drop old ones.
      for (const [id, r] of exportRequests) {
        if (Date.now() - r.time > EXPORT_REQUEST_MS) exportRequests.delete(id);
      }
      exportRequests.set(message.streamId, { name: message.name, mode: message.mode, time: Date.now() });
      window.postMessage({
        source: "media-grabber-content",
        type: "export-mse-stream",
        streamId: message.streamId,
      }, "*");
      sendResponse({ ok: true });
    } else if (message.type === "fast-capture") {
      // Start or stop "Capture whole video"; only the frame owning the stream acts.
      if (message.on) fastRequests.set(message.streamId, { name: message.name });
      window.postMessage({
        source: "media-grabber-content",
        type: "fast-capture",
        streamId: message.streamId,
        on: !!message.on,
      }, "*");
      sendResponse({ ok: true });
    } else if (message.type === "visible-video" && window === window.top) {
      // The popup asks which player is on screen, for its card title and still.
      const v = visibleVideo();
      const media = nowPlaying();
      sendResponse(
        v
          ? { x: v.x, y: v.y, w: v.w, h: v.h, dpr: window.devicePixelRatio, title: contextTitle(v.el), media }
          : media
            ? { media }
            : null
      );
    }
    // Respond synchronously above; returning false lets the channel close cleanly
    // (returning true here left it open for a reply that never came -> console error).
    return false;
  });
})();
