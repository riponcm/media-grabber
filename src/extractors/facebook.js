/**
 * Media Grabber - Dedicated Facebook & Instagram Extractor
 *
 * Inspired by Video DownloadHelper (injected/facebook.js).
 * Parses Facebook & Instagram DOM payloads, CometRelay GraphQL state,
 * embedded script tags, and video elements to extract direct HD/SD MP4 URLs.
 */

(function () {
  if (window.__media_grabber_fb_extractor__) return;
  window.__media_grabber_fb_extractor__ = true;

  const FOUND_URLS = new Set();

  /**
   * Announce a progressive (audio + video) file. Page-data URLs stay hidden in
   * the list until the page uses them; `confirmed` marks a URL a <video> element
   * is actually playing.
   */
  function reportMedia(url, quality, title = "", confirmed = false) {
    if (!url || typeof url !== "string") return;

    // Clean JSON escaped slashes and escaped ampersands
    let cleanUrl = url.replace(/\\\//g, "/").replace(/\\u0026/g, "&").replace(/&amp;/g, "&");
    if (!cleanUrl.startsWith("http")) return;

    // Filter out image URLs
    if (/\.(jpe?g|png|gif|webp|svg|ico)(\?|#|$)/i.test(cleanUrl)) return;
    if (cleanUrl.includes("fbcdn.net/") && /\/[ps]\d{2,4}x\d{2,4}\//i.test(cleanUrl)) return;

    if (FOUND_URLS.has(cleanUrl)) return;
    FOUND_URLS.add(cleanUrl);

    const label = title
      ? `${title} (${quality})`
      : quality
      ? `Facebook Video (${quality})`
      : "Facebook Video";

    // Send directly to background worker
    try {
      chrome.runtime.sendMessage({
        type: "hook-media",
        item: {
          url: cleanUrl,
          kind: "file",
          label: label,
          type: "video/mp4",
          quality: /^(HD|SD)$/.test(quality) ? quality : undefined,
          hasAudio: true,
          confirmed,
          source: "facebook-extractor",
        },
      }).catch(() => {});
    } catch (e) {
      /* extension context reloaded */
    }
  }

  /** Deep search an object for video URL properties */
  function findUrlsInObject(obj, depth = 0) {
    if (!obj || typeof obj !== "object" || depth > 10) return;

    try {
      if (Array.isArray(obj)) {
        for (const item of obj) findUrlsInObject(item, depth + 1);
        return;
      }

      for (const [key, val] of Object.entries(obj)) {
        if (typeof val === "string") {
          if (
            key === "playable_url_quality_hd" ||
            key === "browser_native_hd_url" ||
            key === "hd_src" ||
            key === "hd_src_no_ratelimit"
          ) {
            reportMedia(val, "HD");
          } else if (
            key === "playable_url" ||
            key === "browser_native_sd_url" ||
            key === "sd_src" ||
            key === "sd_src_no_ratelimit"
          ) {
            reportMedia(val, "SD");
          } else if (key === "video_url" && val.includes("fbcdn.net")) {
            reportMedia(val, "MP4");
          }
        } else if (typeof val === "object" && val !== null) {
          findUrlsInObject(val, depth + 1);
        }
      }
    } catch (e) {
      /* ignore traversal errors */
    }
  }

  /** Scan embedded script tags for JSON video data */
  function extractFromScriptTags() {
    const scripts = document.querySelectorAll("script");
    for (const script of scripts) {
      const text = script.textContent || "";
      if (!text || text.length < 50) continue;

      // Fast check if script contains video indicators
      if (
        !text.includes("playable_url") &&
        !text.includes("browser_native") &&
        !text.includes("video_versions") &&
        !text.includes("video_url")
      ) {
        continue;
      }

      // 1. Direct Regex matching on script text
      const hdMatches = text.matchAll(/(?:playable_url_quality_hd|browser_native_hd_url)"\s*:\s*"(https?:[^"]+)"/g);
      for (const m of hdMatches) {
        if (m[1]) reportMedia(m[1], "HD");
      }

      const sdMatches = text.matchAll(/(?:playable_url(?!_quality_hd)|browser_native_sd_url)"\s*:\s*"(https?:[^"]+)"/g);
      for (const m of sdMatches) {
        if (m[1]) reportMedia(m[1], "SD");
      }

      const instaMatches = text.matchAll(/"video_versions"\s*:\s*\[([^\]]+)\]/g);
      for (const m of instaMatches) {
        const urls = m[1].match(/https?:\\\/\\\/[^"]+/g);
        if (urls) {
          urls.forEach((u) => reportMedia(u, "Instagram HD"));
        }
      }

      // 2. Try JSON parsing if script contains structured JSON
      if (text.startsWith("{") || text.includes('require("CometRelay') || text.includes("__bbox")) {
        try {
          const jsonMatch = text.match(/(\{.*\})/s);
          if (jsonMatch) {
            const data = JSON.parse(jsonMatch[1]);
            findUrlsInObject(data);
          }
        } catch (e) {
          /* ignore JSON parse errors */
        }
      }
    }
  }

  /** Scan HTML5 video elements for active src */
  function extractFromDomElements() {
    const videos = document.querySelectorAll("video");
    for (const video of videos) {
      const src = video.currentSrc || video.src || video.getAttribute("src");
      if (src && src.startsWith("http") && !src.startsWith("blob:")) {
        reportMedia(src, "Direct MP4", "", true);
      }
    }
  }

  // Initial Extraction
  function runExtraction() {
    extractFromScriptTags();
    extractFromDomElements();
  }

  if (document.readyState === "complete" || document.readyState === "interactive") {
    runExtraction();
  } else {
    document.addEventListener("DOMContentLoaded", runExtraction);
  }

  // Re-run extraction on DOM mutations (when navigating Reels/Feed)
  let timer = null;
  const observer = new MutationObserver(() => {
    if (timer) return;
    timer = setTimeout(() => {
      timer = null;
      runExtraction();
    }, 1000);
  });

  if (document.documentElement) {
    observer.observe(document.documentElement, { childList: true, subtree: true });
  }

  // Also listen for play events
  document.addEventListener("play", runExtraction, true);

  console.log("[Media Grabber] Dedicated Facebook & Instagram Extractor Active.");
})();
