// Test player for tests/capture-run.mjs (not shipped).
//
// Plays fixture media through MediaSource the way a site player does: one
// SourceBuffer per track, init segment then media segments, appended in order.
// ?case= picks the fixture set (see CASES). Progress is left in window.__state
// for the test runner, including the stream ids the extension's hook announced.

const CASES = {
  mp4: { video: ["a", "pl_720.m3u8"], audio: ["a", "pl_audio.m3u8"] },
  videoonly: { video: ["a", "pl_720.m3u8"] },
  // Audio "track" of random bytes: the player rejects it, the capture keeps it,
  // and merging it must fail and fall back to separate files.
  garbage: { video: ["a", "pl_720.m3u8"], garbageAudio: true },
  webm: { videoFile: ["webm", "video.webm"], audioFile: ["webm", "audio.webm"] },
  big: { video: ["big", "pl_720.m3u8"], audio: ["big", "pl_audio.m3u8"] },
  huge: { video: ["huge", "pl_720.m3u8"], audio: ["huge", "pl_audio.m3u8"] },
};

const MP4_VIDEO = 'video/mp4; codecs="avc1.64001f"';
const MP4_AUDIO = 'audio/mp4; codecs="mp4a.40.2"';
const WEBM_VIDEO = 'video/webm; codecs="vp9"';
const WEBM_AUDIO = 'audio/webm; codecs="opus"';
const SLICE = 512 * 1024;

const state = (window.__state = { done: false, streams: [], errors: [], appended: 0 });

window.addEventListener("message", (e) => {
  const d = e.data;
  if (!d || d.source !== "media-grabber-hook" || d.type !== "mse-stream-update") return;
  const p = d.payload;
  if (!state.streams.some((s) => s.streamId === p.streamId)) {
    state.streams.push({ streamId: p.streamId, mimeType: p.mimeType, isAudioOnly: p.isAudioOnly });
  }
  // Latest capture progress, as the popup's progress bar will see it.
  const s = state.streams.find((x) => x.streamId === p.streamId);
  s.capturedSeconds = p.capturedSeconds;
  s.duration = p.duration;
});

async function playlistUrls(dir, name) {
  const text = await (await fetch(`/media/${dir}/${name}`)).text();
  const urls = [];
  const map = /#EXT-X-MAP:URI="([^"]+)"/.exec(text);
  if (map) urls.push(map[1]);
  for (const line of text.split(/\r?\n/)) {
    if (line && !line.startsWith("#")) urls.push(line.trim());
  }
  return urls.map((u) => `/media/${dir}/${u}`);
}

function waitUpdate(sb) {
  return new Promise((resolve) => {
    const done = () => {
      sb.removeEventListener("updateend", done);
      sb.removeEventListener("error", done);
      resolve();
    };
    sb.addEventListener("updateend", done);
    sb.addEventListener("error", done);
  });
}

async function append(sb, data) {
  // Keep the buffer small so long fixtures stay within the SourceBuffer quota.
  try {
    const b = sb.buffered;
    if (b.length && b.end(b.length - 1) - b.start(0) > 60 && !sb.updating) {
      sb.remove(b.start(0), b.end(b.length - 1) - 20);
      await waitUpdate(sb);
    }
  } catch (e) {
    /* buffer gone after an error: keep appending for the capture */
  }
  try {
    sb.appendBuffer(data);
    state.appended += data.byteLength;
    await waitUpdate(sb);
  } catch (e) {
    state.appended += data.byteLength;
    if (state.errors.length < 5) state.errors.push(String(e && e.name));
  }
}

async function feedSegments(sb, urls) {
  for (const u of urls) await append(sb, await (await fetch(u)).arrayBuffer());
}

async function feedFile(sb, url) {
  const buf = await (await fetch(url)).arrayBuffer();
  for (let i = 0; i < buf.byteLength; i += SLICE) await append(sb, buf.slice(i, i + SLICE));
}

async function main() {
  const c = CASES[new URLSearchParams(location.search).get("case")];
  if (!c) throw new Error("unknown case");
  const video = document.getElementById("v");
  const ms = new MediaSource();
  video.src = URL.createObjectURL(ms);
  await new Promise((r) => ms.addEventListener("sourceopen", r, { once: true }));

  const jobs = [];
  if (c.video) {
    const sb = ms.addSourceBuffer(MP4_VIDEO);
    jobs.push(playlistUrls(...c.video).then((urls) => feedSegments(sb, urls)));
  }
  if (c.audio) {
    const sb = ms.addSourceBuffer(MP4_AUDIO);
    jobs.push(playlistUrls(...c.audio).then((urls) => feedSegments(sb, urls)));
  }
  if (c.garbageAudio) {
    const sb = ms.addSourceBuffer(MP4_AUDIO);
    jobs.push((async () => {
      for (let i = 0; i < 3; i++) {
        const junk = new Uint8Array(200 * 1024);
        for (let j = 0; j < junk.length; j += 65536) crypto.getRandomValues(junk.subarray(j, j + 65536));
        await append(sb, junk.buffer);
      }
    })());
  }
  if (c.videoFile) {
    const sb = ms.addSourceBuffer(WEBM_VIDEO);
    jobs.push(feedFile(sb, `/media/${c.videoFile.join("/")}`));
  }
  if (c.audioFile) {
    const sb = ms.addSourceBuffer(WEBM_AUDIO);
    jobs.push(feedFile(sb, `/media/${c.audioFile.join("/")}`));
  }
  await Promise.all(jobs);
}

main()
  .catch((e) => state.errors.push("main: " + (e && e.message)))
  .finally(() => {
    // Give the hook's once-a-second progress report time to announce every track.
    setTimeout(() => {
      state.done = true;
      // Inside host.html the runner reads the state from the top page.
      if (window.parent !== window) window.parent.postMessage({ capturePlayerState: state }, "*");
    }, 1500);
  });
