/**
 * Media Grabber - MAIN World Injection Script
 *
 * Runs inside the page context (world: "MAIN") at document_start.
 *
 * Detection strategy:
 *   1. MSE Buffer Capture — hooks MediaSource.addSourceBuffer / appendBuffer
 *      to capture the actual video bytes as they stream into the player.
 *   2. HLS/DASH Playlist Detection — intercepts fetch/XHR and checks if the
 *      RESPONSE BODY is an HLS manifest (#EXTM3U) or DASH manifest (</mpd>).
 *   3. Targeted Social Media API Parsing — for fetch/XHR responses to known
 *      API endpoints (GraphQL, etc.), extract playable video URLs from the
 *      JSON payloads using precise field-name matching.
 *
 * Key design decisions:
 *   - We do NOT scan page innerHTML — that catches profile pics, thumbnails, etc.
 *   - We do NOT regex-grep ALL response bodies for fbcdn URLs — too many false positives.
 *   - We ONLY parse API responses from specific endpoints (graphql, /api/).
 *   - Extracted URLs are validated (must be http, must not be an image).
 */

(function () {
  if (window.__media_grabber_hooked__) return;
  window.__media_grabber_hooked__ = true;

  const MESSAGE_SOURCE = "media-grabber-hook";

  function sendToContentScript(type, payload) {
    window.postMessage({ source: MESSAGE_SOURCE, type, payload }, "*");
  }

  // ---------------------------------------------------------------------------
  // Shared: URL validation
  // ---------------------------------------------------------------------------

  const FOUND_URLS = new Set();
  const IMAGE_EXT_RE = /\.(jpe?g|png|gif|webp|svg|ico|bmp|avif|heic)(\?|#|$)/i;

  function isImageUrl(url) {
    if (IMAGE_EXT_RE.test(url)) return true;
    // Facebook image-size path pattern like /p320x320/ or /s720x720/
    if (/fbcdn\.net\//.test(url) && /\/[ps]\d{2,4}x\d{2,4}\//i.test(url)) return true;
    return false;
  }

  /**
   * Report a URL found in page data. These are announcements only: the
   * background lists them once the page actually loads or plays them.
   * extra: {type, quality, height, isAudio, hasAudio, group}
   */
  function reportVideoUrl(url, label, extra) {
    if (!url || typeof url !== "string") return;
    extra = extra || {};

    // Unescape JSON-encoded forward slashes and XML-escaped ampersands
    let cleanUrl = url.replace(/\\\//g, "/").replace(/&amp;/g, "&");
    // Must be absolute http(s)
    if (!cleanUrl.startsWith("http")) return;
    // Must not be an image
    if (isImageUrl(cleanUrl)) return;
    // Deduplicate
    if (FOUND_URLS.has(cleanUrl)) return;
    FOUND_URLS.add(cleanUrl);

    const isStream = /\.(m3u8|mpd)(\?|#|$)/i.test(cleanUrl);
    sendToContentScript("social-media-url", {
      url: cleanUrl,
      kind: isStream ? "stream" : "file",
      label: label || "Social Media Video",
      type: isStream ? undefined : extra.type || "video/mp4",
      quality: extra.quality,
      height: extra.height,
      isAudio: extra.isAudio,
      hasAudio: extra.hasAudio,
      group: extra.group,
      source: "social-extractor",
    });
  }

  /** Path of a URL, used as a stable group id for one manifest's files. */
  function pathOnly(url) {
    try {
      return new URL(url).pathname;
    } catch (e) {
      return url;
    }
  }

  // ---------------------------------------------------------------------------
  // 1. Targeted Social Media API Response Parsing
  // ---------------------------------------------------------------------------
  // We ONLY inspect responses from known API endpoints. We look for specific
  // JSON field names that indicate a video URL (not generic CDN URL matching).

  /** Known API path patterns that may contain video metadata. */
  function isVideoApiEndpoint(url) {
    return (
      /\/graphql/i.test(url) ||
      /\/api\/graphql/i.test(url) ||
      /\/ajax\//i.test(url) ||
      /\/v\d+\.\d+\//i.test(url) // Versioned API paths like /v18.0/
    );
  }

  /**
   * Extract video URLs from a JSON API response body.
   * Uses specific field-name patterns — NOT generic CDN URL matching.
   */
  function extractVideoUrlsFromApiResponse(responseText) {
    if (!responseText || responseText.length < 50) return;

    // Unescape JSON forward slashes, and the < / \" escaping GraphQL applies
    // to markup embedded in strings, so the manifest XML below is matchable.
    const text = responseText
      .replace(/\\\//g, "/")
      .replace(/\\u003[cC]/g, "<")
      .replace(/\\u003[eE]/g, ">")
      .replace(/\\u0026/g, "&")
      .replace(/\\"/g, '"');

    // -------------------------------------------------------------------------
    // Facebook: playable_url fields in GraphQL responses
    // These are the ONLY fields that contain actual video playback URLs.
    // -------------------------------------------------------------------------
    const fbVideoRe = /(?:playable_url_quality_hd|playable_url|browser_native_hd_url|browser_native_sd_url)"\s*:\s*"(https?:[^"]+)"/g;
    for (const m of text.matchAll(fbVideoRe)) {
      const url = m[1];
      if (!url) continue;
      const isHd = m[0].includes("hd") || m[0].includes("_hd_");
      // Progressive files: audio and video in one.
      reportVideoUrl(url, isHd ? "Facebook Video (HD)" : "Facebook Video (SD)", {
        quality: isHd ? "HD" : "SD",
        hasAudio: true,
      });
    }

    // -------------------------------------------------------------------------
    // Facebook: BaseURL inside embedded DASH manifests in GraphQL
    // Facebook embeds DASH manifest XML containing direct CDN MP4 links in BaseURL tags.
    // -------------------------------------------------------------------------
    // Each <Representation> is one quality rendition; its <BaseURL> is a complete
    // file. Parsing the whole element (not just BaseURL) recovers the resolution,
    // so every available quality is offered instead of whatever the player chose.
    // Representations of one <MPD> share a group id so they form one video.
    const repRe = /<Representation\b([^>]*)>([\s\S]*?)<\/Representation>/gi;
    let sawRepresentation = false;
    const mpdBlocks = text.match(/<MPD\b[\s\S]*?<\/MPD>/gi) || [text];
    for (const block of mpdBlocks) {
      let group = null;
      for (const m of block.matchAll(repRe)) {
        const attrs = m[1];
        const inner = m[2];
        const base = /<BaseURL>([\s\S]*?)<\/BaseURL>/i.exec(inner);
        if (!base) continue;
        sawRepresentation = true;
        const url = base[1].trim().replace(/&amp;/g, "&");
        // Only a real <MPD> block is known to describe a single video.
        if (!group && block !== text) group = "mpd:" + pathOnly(url);
        const h = /\bheight="(\d+)"/i.exec(attrs);
        const mime = /mimeType="([^"]+)"/i.exec(attrs);
        const height = h ? parseInt(h[1], 10) : null;
        const isAudio = !!((mime && /audio/i.test(mime[1])) || (!height && /audio/i.test(attrs)));
        reportVideoUrl(url, isAudio ? "Facebook audio" : "Facebook video", {
          type: mime ? mime[1] : isAudio ? "audio/mp4" : "video/mp4",
          quality: isAudio ? "audio" : height ? `${height}p` : undefined,
          height,
          isAudio,
          hasAudio: isAudio ? true : false, // DASH representations carry one track
          group: group || undefined,
        });
      }
    }

    // Fall back to bare BaseURL tags when the payload has no Representation wrapper.
    if (!sawRepresentation) {
      const baseUrlRe = /<BaseURL>(https?:\/\/[^<]+)<\/BaseURL>/gi;
      for (const m of text.matchAll(baseUrlRe)) {
        const url = m[1]?.trim();
        if (url) reportVideoUrl(url, "Facebook Stream (BaseURL)");
      }
    }

    // -------------------------------------------------------------------------
    // Instagram: video_url inside video_versions or media JSON
    // -------------------------------------------------------------------------
    const instaRe = /"video_url"\s*:\s*"(https?:[^"]+)"/g;
    for (const m of text.matchAll(instaRe)) {
      reportVideoUrl(m[1], "Instagram Video", { hasAudio: true });
    }

    // -------------------------------------------------------------------------
    // TikTok: playAddr / downloadAddr in SSR hydration data
    // -------------------------------------------------------------------------
    const ttRe = /"(?:playAddr|downloadAddr)"\s*:\s*"(https?:[^"]+)"/g;
    for (const m of text.matchAll(ttRe)) {
      reportVideoUrl(m[1], "TikTok Video", { hasAudio: true });
    }

    // -------------------------------------------------------------------------
    // Twitter/X: video_info variants array (progressive mp4s plus the HLS master)
    // -------------------------------------------------------------------------
    const xRe = /"url"\s*:\s*"(https?:\/\/video\.twimg\.com\/[^"]+)"/g;
    for (const m of text.matchAll(xRe)) {
      // GIFs (tweet_video) are silent; other mp4 variants carry audio.
      reportVideoUrl(m[1], "X/Twitter Video", { hasAudio: !/\/tweet_video\//.test(m[1]) });
    }
  }

  // ---------------------------------------------------------------------------
  // 2. Fetch & XHR Interception
  // ---------------------------------------------------------------------------

  const REPORTED_PLAYLISTS = new Set();
  const MAX_PLAYLIST_CHARS = 1024 * 1024;

  function inspectResponse(url, responseText) {
    if (!url || typeof url !== "string" || !responseText) return;

    let absUrl = url;
    try {
      absUrl = new URL(url, window.location.href).href;
    } catch (e) {
      return;
    }

    // --- Check 1: Is the response itself an HLS/DASH playlist file (not an API endpoint)? ---
    const trimmed = responseText.trim();

    // The page loaded this playlist, so it is in use (confirmed). Passing its text
    // lets the background group renditions without fetching it a second time.
    const text = responseText.length <= MAX_PLAYLIST_CHARS ? responseText : undefined;

    if (!REPORTED_PLAYLISTS.has(absUrl) && !isVideoApiEndpoint(absUrl)) {
      // HLS
      if (trimmed.startsWith("#EXTM3U") || trimmed.includes("#EXTINF")) {
        REPORTED_PLAYLISTS.add(absUrl);
        sendToContentScript("stream-playlist", {
          url: absUrl,
          kind: "stream",
          format: "m3u8",
          type: "application/x-mpegurl",
          confirmed: true,
          text,
        });
        return;
      }
      // DASH
      const lower = trimmed.toLowerCase();
      if (
        lower.includes("mpeg:dash:schema:mpd") ||
        (lower.includes("<mpd") && lower.endsWith("</mpd>"))
      ) {
        REPORTED_PLAYLISTS.add(absUrl);
        sendToContentScript("stream-playlist", {
          url: absUrl,
          kind: "stream",
          format: "mpd",
          type: "application/dash+xml",
          confirmed: true,
          text,
        });
        return;
      }
    }

    // --- Check 2: Is this an API response that might contain video URLs? ---
    if (isVideoApiEndpoint(absUrl)) {
      extractVideoUrlsFromApiResponse(responseText);
    }
  }

  // Proxy window.fetch
  const origFetch = window.fetch;
  window.fetch = async function (...args) {
    const response = await origFetch.apply(this, args);
    try {
      const reqUrl = typeof args[0] === "string" ? args[0] : args[0]?.url || "";
      const contentType = response.headers.get("content-type") || "";

      // Inspect: playlists, API/JSON responses, text responses
      if (
        reqUrl.includes(".m3u8") ||
        reqUrl.includes(".mpd") ||
        contentType.includes("mpegurl") ||
        contentType.includes("dash+xml") ||
        contentType.includes("json") ||
        contentType.includes("text/") ||
        isVideoApiEndpoint(reqUrl)
      ) {
        const clone = response.clone();
        clone
          .text()
          .then((text) => inspectResponse(reqUrl, text))
          .catch(() => {});
      }
    } catch (e) {
      /* ignore fetch hook errors */
    }
    return response;
  };

  // Proxy XMLHttpRequest
  const origXhrOpen = XMLHttpRequest.prototype.open;
  const origXhrSend = XMLHttpRequest.prototype.send;

  XMLHttpRequest.prototype.open = function (method, url, ...rest) {
    this.__mg_url = typeof url === "string" ? url : url?.toString?.() || "";
    return origXhrOpen.call(this, method, url, ...rest);
  };

  XMLHttpRequest.prototype.send = function (...args) {
    this.addEventListener("load", function () {
      try {
        if (this.responseType === "" || this.responseType === "text") {
          inspectResponse(this.__mg_url || this.responseURL, this.responseText);
        }
      } catch (e) {
        /* ignore XHR hook errors */
      }
    });
    return origXhrSend.apply(this, args);
  };

  // ---------------------------------------------------------------------------
  // 3. MediaSource Extensions (MSE) Buffer Capture
  // ---------------------------------------------------------------------------

  const mseStreams = new Map();
  let mseGroupCounter = 0;
  const MSE_REPORT_MS = 1000;
  const MSE_PAGE_TOKEN = Math.random().toString(36).slice(2, 8);

  /**
   * Report buffer progress at most once a second per stream (players append many
   * small chunks). The first append is reported right away: its timing is how the
   * background pairs a capture with the manifest that preceded it.
   */
  function scheduleStreamReport(info) {
    if (info.reportTimer) return;
    const wait = Math.max(0, (info.lastReport || 0) + MSE_REPORT_MS - Date.now());
    info.reportTimer = setTimeout(() => {
      info.reportTimer = null;
      info.lastReport = Date.now();
      sendToContentScript("mse-stream-update", {
        streamId: info.id,
        group: info.group,
        mimeType: info.mimeType,
        totalBytes: info.totalBytes,
        chunkCount: info.chunks.length,
        isAudioOnly: info.isAudioOnly,
        capturedSeconds: Math.round(info.ranges.reduce((n, r) => n + (r[1] - r[0]), 0) * 10) / 10,
        duration: info.duration,
        fast: !!info.fast, // "Capture whole video" is running
        complete: !!info.frozen, // the whole video is in hand
      });
    }, wait);
  }

  /**
   * Add the player's currently buffered stretches to those already seen. The
   * player drops old data from its buffer but the captured copy keeps it, so
   * the union over time is what a saved file will cover.
   */
  function noteBuffered(info, sourceBuffer, mediaSource) {
    try {
      const b = sourceBuffer.buffered;
      const all = info.ranges.slice();
      for (let i = 0; i < b.length; i++) all.push([b.start(i), b.end(i)]);
      all.sort((x, y) => x[0] - y[0]);
      const merged = [];
      for (const r of all) {
        const last = merged[merged.length - 1];
        // Neighbouring segments leave gaps of a frame or two; treat as joined.
        if (last && r[0] <= last[1] + 0.25) last[1] = Math.max(last[1], r[1]);
        else merged.push([r[0], r[1]]);
      }
      info.ranges = merged;
      const d = mediaSource.duration;
      info.duration = Number.isFinite(d) && d > 0 ? Math.round(d * 10) / 10 : null; // live: unknown
    } catch (e) {
      /* buffer detached from its MediaSource */
    }
  }

  if (typeof window.MediaSource !== "undefined") {
    const origAddSourceBuffer = MediaSource.prototype.addSourceBuffer;
    const origEndOfStream = MediaSource.prototype.endOfStream;

    MediaSource.prototype.addSourceBuffer = function (mimeType) {
      const sourceBuffer = origAddSourceBuffer.call(this, mimeType);
      // Every SourceBuffer on one MediaSource is part of the same media (paired
      // audio + video), so tag them with a shared group id for muxing later.
      // The random part keeps ids unique across frames and page loads in one tab.
      if (!this.__mg_group) this.__mg_group = "grp_" + MSE_PAGE_TOKEN + "_" + ++mseGroupCounter;
      const streamId = "mse_" + Math.random().toString(36).substring(2, 11);

      const streamInfo = {
        id: streamId,
        group: this.__mg_group,
        mimeType: mimeType || "video/mp4",
        chunks: [],
        totalBytes: 0,
        isAudioOnly: (mimeType || "").includes("audio") && !(mimeType || "").includes("video"),
        ranges: [], // [start, end] seconds of the timeline captured so far
        duration: null,
      };
      mseStreams.set(streamId, streamInfo);
      const mediaSource = this;
      streamInfo.mediaSource = mediaSource;
      try {
        sourceBuffer.addEventListener("updateend", () => {
          noteBuffered(streamInfo, sourceBuffer, mediaSource);
          if (streamInfo.chunks.length) scheduleStreamReport(streamInfo);
        });
      } catch (e) {
        /* progress display is optional */
      }

      const origAppendBuffer = sourceBuffer.appendBuffer;
      sourceBuffer.appendBuffer = function (buffer) {
        try {
          // A fully captured video takes no more data: replays would add duplicates.
          if (buffer && buffer.byteLength > 0 && !streamInfo.frozen) {
            const chunkCopy = new Uint8Array(
              buffer instanceof ArrayBuffer
                ? buffer.slice(0)
                : buffer.buffer.slice(buffer.byteOffset, buffer.byteOffset + buffer.byteLength)
            );
            streamInfo.chunks.push(chunkCopy);
            streamInfo.totalBytes += chunkCopy.byteLength;
            scheduleStreamReport(streamInfo);
          }
        } catch (e) {
          /* ignore buffer capture errors */
        }
        return origAppendBuffer.call(this, buffer);
      };

      return sourceBuffer;
    };

    MediaSource.prototype.endOfStream = function () {
      sendToContentScript("mse-stream-ended", {});
      return origEndOfStream.call(this);
    };
  }

  // ---------------------------------------------------------------------------
  // 3b. "Capture whole video": play the video through, muted and at high speed,
  //     so the player loads all of it; then hand over to the normal export.
  //     Only the player's own speed control is used, so this works on any site.
  // ---------------------------------------------------------------------------

  const FAST_RATE = 16; // the highest speed Chrome allows
  const FAST_TICK_MS = 250;
  const FAST_STALL_MS = 30000;
  const mediaSourceUrls = new WeakMap(); // MediaSource -> its blob: URL
  let fast = null;

  try {
    const origCreateObjectURL = URL.createObjectURL;
    URL.createObjectURL = function (obj) {
      const url = origCreateObjectURL.apply(this, arguments);
      try {
        if (obj && typeof obj.addSourceBuffer === "function") mediaSourceUrls.set(obj, url);
      } catch (e) {
        /* ignore */
      }
      return url;
    };
  } catch (e) {
    /* fast capture is optional */
  }

  /** The <video> currently playing this MediaSource, if any. */
  function elementFor(mediaSource) {
    const url = mediaSourceUrls.get(mediaSource);
    for (const el of document.querySelectorAll("video, audio")) {
      if (el.srcObject === mediaSource || (url && (el.src === url || el.currentSrc === url))) return el;
    }
    return null;
  }

  function groupMembers(group) {
    return [...mseStreams.values()].filter((s) => s.group === group && s.chunks.length > 0);
  }

  function sendFast(streamId, state, error) {
    sendToContentScript("mse-fast-capture", { streamId, state, error: error || null });
  }

  /** Every track covers the video from the start to (nearly) the end. */
  function fullyCaptured(members, duration) {
    return (
      members.length > 0 &&
      members.every((m) => m.ranges.length && m.ranges[0][0] <= 1.5 && m.ranges[0][1] >= duration - 1.5)
    );
  }

  function endFast(state, error) {
    const f = fast;
    if (!f) return;
    fast = null;
    clearInterval(f.timer);
    const members = groupMembers(f.group);
    try {
      if (state === "done") f.el.pause();
      f.el.playbackRate = f.saved.rate;
      f.el.muted = f.saved.muted;
      // Back to where the viewer was; the capture is frozen, so nothing is added twice.
      if (state === "done") f.el.currentTime = f.saved.time;
    } catch (e) {
      /* the player is gone */
    }
    for (const m of members) {
      m.fast = false;
      if (state === "done") m.frozen = true;
      scheduleStreamReport(m);
    }
    sendFast(f.streamId, state, error);
  }

  function tickFast() {
    const f = fast;
    if (!f) return;
    const el = f.el;
    const now = Date.now();
    if (elementFor(f.mediaSource) !== el) {
      return endFast("error", "the player switched to something else (an advert or another video)");
    }
    const duration = f.mediaSource.duration;
    const members = groupMembers(f.group);
    const t = el.currentTime;
    // Stop just short of the end so the site does not move on to another video.
    if (fullyCaptured(members, duration) || el.ended || t >= duration - 1) return endFast("done");
    if (el.paused && !el.seeking && now - f.started > 2000) return endFast("stopped"); // the viewer paused it

    const captured = Math.min(...members.map((m) => m.ranges.reduce((n, r) => n + (r[1] - r[0]), 0)));
    if (captured > f.best + 0.5) {
      f.best = captured;
      f.progressAt = now;
    } else if (now - f.progressAt > FAST_STALL_MS) {
      return endFast("error", "the player stopped loading the video");
    }

    try {
      // Slow down for the last seconds so the end is not overshot.
      const rate = duration - t < 12 ? 1 : FAST_RATE;
      if (el.playbackRate !== rate) el.playbackRate = rate;
      if (!el.muted) el.muted = true;
      // Jump over a long stretch that was captured earlier.
      let end = Infinity;
      for (const m of members) {
        const r = m.ranges.find((x) => x[0] <= t + 0.3 && x[1] > t);
        end = r ? Math.min(end, r[1]) : -1;
      }
      if (end - t > 90 && end < duration - 12) el.currentTime = end - 1;
    } catch (e) {
      /* ignore */
    }
  }

  function startFast(streamId) {
    const target = mseStreams.get(streamId);
    if (!target) return; // another frame owns this stream
    if (fast) return sendFast(streamId, fast.group === target.group ? "started" : "error", "another capture is already running");
    const mediaSource = target.mediaSource;
    const el = mediaSource && elementFor(mediaSource);
    if (!el) return sendFast(streamId, "error", "this video is no longer in the player");
    const duration = mediaSource.duration;
    if (!Number.isFinite(duration) || duration <= 0) return sendFast(streamId, "error", "live video has no end to capture up to");
    const members = groupMembers(target.group);
    if (fullyCaptured(members, duration)) {
      for (const m of members) {
        m.frozen = true;
        scheduleStreamReport(m);
      }
      return sendFast(streamId, "done");
    }

    fast = {
      streamId,
      group: target.group,
      mediaSource,
      el,
      saved: { rate: el.playbackRate, muted: el.muted, time: el.currentTime },
      started: Date.now(),
      progressAt: Date.now(),
      best: 0,
      timer: null,
    };
    try {
      el.muted = true;
      // Begin where the capture stops being continuous from the start.
      const firstEnds = members.map((m) => (m.ranges.length && m.ranges[0][0] <= 1.5 ? m.ranges[0][1] : 0));
      el.currentTime = Math.max(0, Math.min(...firstEnds) - 1);
      el.playbackRate = FAST_RATE;
      const p = el.play();
      if (p && p.catch) p.catch(() => {});
    } catch (e) {
      /* tickFast reports a player that does not respond */
    }
    for (const m of members) {
      m.fast = true;
      scheduleStreamReport(m);
    }
    fast.timer = setInterval(tickFast, FAST_TICK_MS);
    sendFast(streamId, "started");
  }

  window.addEventListener("message", (event) => {
    if (event.source !== window || !event.data || event.data.source !== "media-grabber-content") return;
    if (event.data.type !== "fast-capture") return;
    if (event.data.on) startFast(event.data.streamId);
    else if (fast && mseStreams.get(event.data.streamId)) endFast("stopped");
  });

  // ---------------------------------------------------------------------------
  // 4. Handle export commands from content script
  // ---------------------------------------------------------------------------

  window.addEventListener("message", (event) => {
    if (event.source !== window || !event.data || event.data.source !== "media-grabber-content") return;

    const { type, streamId } = event.data;
    if (type === "export-mse-stream") {
      const target = mseStreams.get(streamId);
      // The export request is broadcast to every frame, but only one frame owns
      // this stream. Other frames stay silent instead of reporting a false error.
      if (!target) return;

      // Export every captured track in the same media group (audio + video).
      let members = [...mseStreams.values()].filter(
        (s) => s.group === target.group && s.chunks.length > 0
      );

      // A player that starts muted may create its audio buffer later — and often on
      // a separate MediaSource — so the group can be video-only. Pull in captured
      // audio so the export isn't silent.
      if (members.length && !members.some((s) => s.isAudioOnly)) {
        const audio = [...mseStreams.values()].filter(
          (s) => s.isAudioOnly && s.chunks.length > 0 && !members.includes(s)
        );
        // Most recent audio track is the one belonging to what is playing now.
        if (audio.length) members = members.concat(audio[audio.length - 1]);
      }
      if (!members.length) {
        sendToContentScript("mse-export-result", { streamId, success: false, error: "Stream buffer is empty" });
        return;
      }

      try {
        // Hand the tracks to the content script, which merges and saves them. Blobs
        // are passed by reference, so the bytes are not copied again; and the
        // content script's own DOM and module loading are out of the page's reach.
        const tracks = members.map((s) => ({
          blob: new Blob(s.chunks, { type: s.mimeType.split(";")[0] || "video/mp4" }),
          mimeType: s.mimeType,
          isAudioOnly: s.isAudioOnly,
        }));
        sendToContentScript("mse-export-tracks", { streamId, tracks });
      } catch (err) {
        sendToContentScript("mse-export-result", { streamId, success: false, error: err.message });
      }
    }
  });

  console.log("[Media Grabber] MAIN world injection active — MSE + playlist + targeted API parsing.");
})();
