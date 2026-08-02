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

  function reportVideoUrl(url, label, extra) {
    if (!url || typeof url !== "string") return;

    // Unescape JSON-encoded forward slashes
    let cleanUrl = url.replace(/\\\//g, "/");
    // Must be absolute http(s)
    if (!cleanUrl.startsWith("http")) return;
    // Must not be an image
    if (isImageUrl(cleanUrl)) return;
    // Deduplicate
    if (FOUND_URLS.has(cleanUrl)) return;
    FOUND_URLS.add(cleanUrl);

    sendToContentScript("social-media-url", {
      url: cleanUrl,
      kind: "file",
      label: label || "Social Media Video",
      type: (extra && extra.type) || "video/mp4",
      quality: extra && extra.quality,
      height: extra && extra.height,
      source: "social-extractor",
    });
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

    // Unescape JSON forward slashes for easier matching
    const text = responseText.replace(/\\\//g, "/");

    // -------------------------------------------------------------------------
    // Facebook: playable_url fields in GraphQL responses
    // These are the ONLY fields that contain actual video playback URLs.
    // -------------------------------------------------------------------------
    const fbVideoRe = /(?:playable_url_quality_hd|playable_url|browser_native_hd_url|browser_native_sd_url)"\s*:\s*"(https?:[^"]+)"/g;
    for (const m of text.matchAll(fbVideoRe)) {
      const url = m[1];
      if (!url) continue;
      const isHd = m[0].includes("hd") || m[0].includes("_hd_");
      reportVideoUrl(url, isHd ? "Facebook Video (HD)" : "Facebook Video (SD)");
    }

    // -------------------------------------------------------------------------
    // Facebook: BaseURL inside embedded DASH manifests in GraphQL
    // Facebook embeds DASH manifest XML containing direct CDN MP4 links in BaseURL tags.
    // -------------------------------------------------------------------------
    // Each <Representation> is one quality rendition; its <BaseURL> is a complete
    // file. Parsing the whole element (not just BaseURL) recovers the resolution,
    // so every available quality is offered instead of whatever the player chose.
    const repRe = /<Representation\b([^>]*)>([\s\S]*?)<\/Representation>/gi;
    let sawRepresentation = false;
    for (const m of text.matchAll(repRe)) {
      const attrs = m[1];
      const inner = m[2];
      const base = /<BaseURL>([\s\S]*?)<\/BaseURL>/i.exec(inner);
      if (!base) continue;
      sawRepresentation = true;
      const h = /height="(\d+)"/i.exec(attrs);
      const mime = /mimeType="([^"]+)"/i.exec(attrs);
      const height = h ? parseInt(h[1], 10) : null;
      const isAudio = (mime && /audio/i.test(mime[1])) || (!height && /audio/i.test(attrs));
      reportVideoUrl(base[1].trim(), isAudio ? "Facebook audio" : "Facebook video", {
        type: mime ? mime[1] : isAudio ? "audio/mp4" : "video/mp4",
        quality: isAudio ? "audio" : height ? `${height}p` : undefined,
        height,
      });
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
      reportVideoUrl(m[1], "Instagram Video");
    }

    // -------------------------------------------------------------------------
    // TikTok: playAddr / downloadAddr in SSR hydration data
    // -------------------------------------------------------------------------
    const ttRe = /"(?:playAddr|downloadAddr)"\s*:\s*"(https?:[^"]+)"/g;
    for (const m of text.matchAll(ttRe)) {
      reportVideoUrl(m[1], "TikTok Video");
    }

    // -------------------------------------------------------------------------
    // Twitter/X: video_info variants array
    // -------------------------------------------------------------------------
    const xRe = /"url"\s*:\s*"(https?:\/\/video\.twimg\.com\/[^"]+)"/g;
    for (const m of text.matchAll(xRe)) {
      reportVideoUrl(m[1], "X/Twitter Video");
    }
  }

  // ---------------------------------------------------------------------------
  // 2. Fetch & XHR Interception
  // ---------------------------------------------------------------------------

  const REPORTED_PLAYLISTS = new Set();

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

    if (!REPORTED_PLAYLISTS.has(absUrl) && !isVideoApiEndpoint(absUrl)) {
      // HLS
      if (trimmed.startsWith("#EXTM3U") || trimmed.includes("#EXTINF")) {
        REPORTED_PLAYLISTS.add(absUrl);
        sendToContentScript("stream-playlist", {
          url: absUrl,
          kind: "stream",
          format: "m3u8",
          type: "application/x-mpegurl",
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

  if (typeof window.MediaSource !== "undefined") {
    const origAddSourceBuffer = MediaSource.prototype.addSourceBuffer;
    const origEndOfStream = MediaSource.prototype.endOfStream;

    MediaSource.prototype.addSourceBuffer = function (mimeType) {
      const sourceBuffer = origAddSourceBuffer.call(this, mimeType);
      // Every SourceBuffer on one MediaSource is part of the same media (paired
      // audio + video), so tag them with a shared group id for muxing later.
      if (!this.__mg_group) this.__mg_group = "grp_" + ++mseGroupCounter;
      const streamId = "mse_" + Math.random().toString(36).substring(2, 11);

      const streamInfo = {
        id: streamId,
        group: this.__mg_group,
        mimeType: mimeType || "video/mp4",
        chunks: [],
        totalBytes: 0,
        isAudioOnly: (mimeType || "").includes("audio") && !(mimeType || "").includes("video"),
      };
      mseStreams.set(streamId, streamInfo);

      const origAppendBuffer = sourceBuffer.appendBuffer;
      sourceBuffer.appendBuffer = function (buffer) {
        try {
          if (buffer && buffer.byteLength > 0) {
            const chunkCopy = new Uint8Array(
              buffer instanceof ArrayBuffer
                ? buffer.slice(0)
                : buffer.buffer.slice(buffer.byteOffset, buffer.byteOffset + buffer.byteLength)
            );
            streamInfo.chunks.push(chunkCopy);
            streamInfo.totalBytes += chunkCopy.byteLength;

            sendToContentScript("mse-stream-update", {
              streamId: streamInfo.id,
              mimeType: streamInfo.mimeType,
              totalBytes: streamInfo.totalBytes,
              chunkCount: streamInfo.chunks.length,
              isAudioOnly: streamInfo.isAudioOnly,
            });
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
        const stamp = Date.now();
        const saved = [];
        for (const s of members) {
          const baseType = s.mimeType.split(";")[0] || "video/mp4";
          const ext = baseType.includes("webm") ? "webm" : s.isAudioOnly ? "m4a" : "mp4";
          const label = s.isAudioOnly ? "audio" : "video";
          const blobUrl = URL.createObjectURL(new Blob(s.chunks, { type: baseType }));
          const fname = `mse-${label}-${stamp}.${ext}`;
          const a = document.createElement("a");
          a.href = blobUrl;
          a.download = fname;
          document.body.appendChild(a);
          a.click();
          a.remove();
          setTimeout(() => URL.revokeObjectURL(blobUrl), 20000);
          saved.push(fname);
        }

        // If audio and video came as separate tracks, hand over the one-line
        // FFmpeg command to combine them into a single playable file.
        const muxCommand =
          saved.length > 1
            ? `ffmpeg ${saved.map((f) => `-i "${f}"`).join(" ")} -c copy "output-${stamp}.mp4"`
            : null;

        sendToContentScript("mse-export-result", {
          streamId,
          success: true,
          savedInPage: true,
          savedFiles: saved,
          muxCommand,
        });
      } catch (err) {
        sendToContentScript("mse-export-result", { streamId, success: false, error: err.message });
      }
    }
  });

  console.log("[Media Grabber] MAIN world injection active — MSE + playlist + targeted API parsing.");
})();
