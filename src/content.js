/**
 * Media Grabber - content script
 *
 * Scans the page for <audio>, <video> and <source> elements and reports their
 * URLs to the background worker. Re-scans when the DOM changes or media starts
 * playing, since many players inject media late.
 */

(function () {
  const URL_PATTERN = /^(https?:|blob:)/;
  const RESCAN_DELAY_MS = 800;

  /** Collect media element URLs and report them to the background worker. */
  function collectMedia() {
    const items = [];

    for (const el of document.querySelectorAll("audio, video, source")) {
      // currentSrc is what is actually playing; fall back to declared src.
      for (const url of [el.currentSrc, el.src, el.getAttribute("src")]) {
        if (url && URL_PATTERN.test(url)) {
          items.push({ url, tag: el.tagName.toLowerCase() });
        }
      }
    }

    if (items.length) {
      chrome.runtime.sendMessage({ type: "dom-media", items }).catch(() => {});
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

  if (document.documentElement) {
    observer.observe(document.documentElement, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ["src"],
    });
  }

  // Re-scan when any media element begins playback.
  document.addEventListener("play", collectMedia, true);

  // ---------------------------------------------------------------------------
  // Listen for MAIN world injection messages (from src/inject-hook.js)
  // ---------------------------------------------------------------------------

  window.addEventListener("message", (event) => {
    if (event.source !== window || !event.data || event.data.source !== "media-grabber-hook") return;

    const { type, payload } = event.data;

    if (type === "social-media-url" || type === "stream-playlist") {
      // Video URL from targeted API parsing or HLS/DASH playlist — relay to background.
      chrome.runtime.sendMessage({
        type: "hook-media",
        item: payload,
      }).catch(() => {});
    } else if (type === "mse-stream-update") {
      chrome.runtime.sendMessage({
        type: "mse-stream-update",
        stream: payload,
      }).catch(() => {});
    } else if (type === "mse-export-result") {
      // Forward export result to runtime message listeners
      chrome.runtime.sendMessage({
        type: "mse-export-result-relay",
        result: payload,
      }).catch(() => {});
    }
  });

  // Handle export commands from popup UI
  chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    if (message.type === "export-mse-stream") {
      window.postMessage({
        source: "media-grabber-content",
        type: "export-mse-stream",
        streamId: message.streamId,
      }, "*");
      sendResponse({ ok: true });
    }
    // Respond synchronously above; returning false lets the channel close cleanly
    // (returning true here left it open for a reply that never came -> console error).
    return false;
  });
})();
