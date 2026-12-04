// End-to-end test of "Save capture" with the real extension (not shipped).
//
// Serves tests/capture-page/ with a strict page CSP (no extension origin, no blob:
// workers, frames from 'self' only), loads a snapshot of the extension unpacked
// into headless Chrome through the DevTools protocol, lets the page play fixture
// media through MediaSource so src/inject-hook.js captures it, then asks the tab
// to export the capture exactly as the popup does (chrome.tabs.sendMessage from
// the service worker). Chrome saves the download; ffprobe/ffmpeg check it.
//
// Usage: node tests/capture-run.mjs <fixturesDir> <outDir> [case ...]
//   cases: mp4 videoonly garbage webm xframe big huge   (default: the first five)
//   fixturesDir needs a/, big/ and huge/ (fMP4 HLS fixtures, see merge-run.mjs) and
//   webm/video.webm + webm/audio.webm (VP9 and Opus; created here with FFmpeg if
//   missing). Pass native Windows paths: Browser.setDownloadBehavior silently
//   ignores forward-slash paths.

import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const [fixturesDir, outDir, ...caseArgs] = process.argv.slice(2);
if (!fixturesDir || !outDir) {
  console.error("usage: node tests/capture-run.mjs <fixturesDir> <outDir> [case ...]");
  process.exit(2);
}
// CAPTURE_MODE=audio exercises "Audio only" (cases: mp4 webm videoonly).
const AUDIO = process.env.CAPTURE_MODE === "audio";
// CAPTURE_MODE=fast starts "Capture whole video", which must end in the usual single-file save.
const FAST = process.env.CAPTURE_MODE === "fast";
const CASES = caseArgs.length ? caseArgs : ["mp4", "videoonly", "garbage", "webm", "xframe"];
const CHROME = process.env.CHROME || "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe";
const PORT = 8581;
const STRICT_CSP =
  "default-src 'self'; script-src 'self'; worker-src 'self'; frame-src 'self'; media-src 'self' blob:; connect-src 'self'";
const FRAME_ORIGIN = `http://localhost:${PORT + 1}`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const TITLE = 'Test: clip "one" / <capture>?';

// --- fixtures -----------------------------------------------------------------

const webmDir = path.join(fixturesDir, "webm");
if (CASES.includes("webm") && !fs.existsSync(path.join(webmDir, "audio.webm"))) {
  fs.mkdirSync(webmDir, { recursive: true });
  spawnSync("ffmpeg", ["-v", "error", "-y", "-f", "lavfi", "-i", "testsrc2=size=640x360:rate=30", "-t", "20",
    "-c:v", "libvpx-vp9", "-b:v", "800k", "-deadline", "realtime", "-cpu-used", "8", "-g", "60", "-an",
    path.join(webmDir, "video.webm")], { stdio: "inherit" });
  spawnSync("ffmpeg", ["-v", "error", "-y", "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000", "-t", "20",
    "-c:a", "libopus", "-b:a", "96k", "-vn", path.join(webmDir, "audio.webm")], { stdio: "inherit" });
}

function playlistFiles(dir, name) {
  const text = fs.readFileSync(path.join(fixturesDir, dir, name), "utf8");
  const files = [];
  const map = /#EXT-X-MAP:URI="([^"]+)"/.exec(text);
  if (map) files.push(map[1]);
  let duration = 0;
  for (const line of text.split(/\r?\n/)) {
    const inf = /^#EXTINF:([\d.]+)/.exec(line);
    if (inf) duration += Number(inf[1]);
    else if (line && !line.startsWith("#")) files.push(line.trim());
  }
  return { files: files.map((f) => path.join(fixturesDir, dir, f)), duration };
}

/** What the capture of one track should contain: the bytes appended, in order. */
function sourceFile(name, files) {
  const file = path.join(outDir, "_src", name);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, "");
  for (const f of files) fs.appendFileSync(file, fs.readFileSync(f));
  return file;
}

function probe(file) {
  const r = spawnSync("ffprobe", ["-v", "error", "-count_packets", "-show_entries",
    "stream=codec_type,codec_name,nb_read_packets,duration:format=duration,format_name", "-of", "json", file], { encoding: "utf8" });
  try {
    return JSON.parse(r.stdout);
  } catch {
    return { error: r.stderr };
  }
}

function decodeErrors(file) {
  return spawnSync("ffmpeg", ["-v", "error", "-i", file, "-f", "null", "-"], { encoding: "utf8" }).stderr.trim();
}

const packets = (p, type) => Number(p.streams?.find((s) => s.codec_type === type)?.nb_read_packets || 0);

// --- page server ----------------------------------------------------------------

const TYPES = { ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".m3u8": "application/vnd.apple.mpegurl",
  ".mp4": "video/mp4", ".m4s": "video/iso.segment", ".webm": "video/webm" };
const pageDir = path.join(repo, "tests", "capture-page");
const server = http.createServer((req, res) => {
  const p = decodeURIComponent(new URL(req.url, "http://x").pathname);
  const [root, rel] = p.startsWith("/media/") ? [fixturesDir, p.slice(7)] : [pageDir, p.slice(1)];
  const file = path.resolve(root, rel);
  if (!file.startsWith(path.resolve(root)) || !fs.existsSync(file) || !fs.statSync(file).isFile()) {
    res.writeHead(404).end();
    return;
  }
  res.writeHead(200, {
    "Content-Type": TYPES[path.extname(file)] || "application/octet-stream",
    "Content-Length": fs.statSync(file).size,
    "Cache-Control": "no-store",
    // host.html may also frame the player from the second (cross-site) server.
    ...(file.endsWith(".html")
      ? { "Content-Security-Policy": file.endsWith("host.html") ? STRICT_CSP.replace("frame-src 'self'", `frame-src 'self' ${FRAME_ORIGIN}`) : STRICT_CSP }
      : {}),
  });
  fs.createReadStream(file).pipe(res);
});
await new Promise((r) => server.listen(PORT, "127.0.0.1", r));
// Same content on a second port, reached as "localhost": a different site from 127.0.0.1.
const frameServer = http.createServer((req, res) => server.emit("request", req, res));
await new Promise((r) => frameServer.listen(PORT + 1, "127.0.0.1", r));

// --- Chrome over the DevTools pipe ------------------------------------------------

const ext = fs.mkdtempSync(path.join(os.tmpdir(), "mg-capture-ext-"));
for (const p of ["manifest.json", "src", "icons"]) fs.cpSync(path.join(repo, p), path.join(ext, p), { recursive: true });
// FORCE_MERGE_ERROR=1 makes the snapshot's mergeTracks throw, to test the fallback.
const FORCED = !!process.env.FORCE_MERGE_ERROR;
if (FORCED) {
  const lib = path.join(ext, "src", "lib", "mux-tracks.js");
  const marker = "export function mergeTracks(videoBlob, audioBlob, options) {";
  const code = fs.readFileSync(lib, "utf8");
  if (!code.includes(marker)) throw new Error("mergeTracks not found in snapshot");
  fs.writeFileSync(lib, code.replace(marker, marker + ' throw new Error("forced failure for testing");'));
}
const fallbackCase = (name) => name === "garbage" || (FORCED && name !== "videoonly");
fs.rmSync(outDir, { recursive: true, force: true });
fs.mkdirSync(outDir, { recursive: true });

const profile = fs.mkdtempSync(path.join(os.tmpdir(), "mg-capture-chrome-"));
const chrome = spawn(CHROME, [
  "--headless=new", "--remote-debugging-pipe", "--enable-unsafe-extension-debugging",
  `--user-data-dir=${profile}`, "--no-first-run", "--no-default-browser-check", "about:blank",
], { stdio: ["ignore", "ignore", "ignore", "pipe", "pipe"] });

let msgId = 0;
const waiting = new Map();
const events = [];
let pending = "";
chrome.stdio[4].on("data", (d) => {
  pending += d.toString("utf8");
  let i;
  while ((i = pending.indexOf("\0")) >= 0) {
    const msg = JSON.parse(pending.slice(0, i));
    pending = pending.slice(i + 1);
    if (msg.id && waiting.has(msg.id)) {
      const { resolve, reject } = waiting.get(msg.id);
      waiting.delete(msg.id);
      msg.error ? reject(new Error(`${msg.error.message} ${msg.error.data || ""}`)) : resolve(msg.result);
    } else if (msg.method) events.push({ ...msg, at: Date.now() });
  }
});
const send = (method, params = {}, sessionId) => {
  const n = ++msgId;
  chrome.stdio[3].write(JSON.stringify({ id: n, method, params, sessionId }) + "\0");
  return new Promise((resolve, reject) => waiting.set(n, { resolve, reject }));
};
async function evaluate(sessionId, expression) {
  const r = await send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true }, sessionId);
  if (r.exceptionDetails) throw new Error(JSON.stringify(r.exceptionDetails).slice(0, 400));
  return r.result.value;
}

// --- memory sampling (Windows private bytes of every Chrome process) -------------

function startMemorySampler() {
  // Only this test's Chrome (the browser process and its children), not any other Chrome running.
  const script = `$ids = @(${chrome.pid}) + @(Get-CimInstance Win32_Process -Filter "ParentProcessId=${chrome.pid}" | ForEach-Object { $_.ProcessId });
    while ($true) { Get-Process -Id $ids -ErrorAction SilentlyContinue | ForEach-Object { "$($_.Id) $($_.PrivateMemorySize64)" }; "--"; Start-Sleep -Milliseconds 200 }`;
  const ps = spawn("powershell", ["-NoProfile", "-Command", script], { stdio: ["ignore", "pipe", "ignore"] });
  const peak = new Map();
  const first = new Map();
  let buf = "";
  ps.stdout.on("data", (d) => {
    buf += d.toString();
    const lines = buf.split(/\r?\n/);
    buf = lines.pop();
    for (const l of lines) {
      const m = /^(\d+) (\d+)$/.exec(l.trim());
      if (!m) continue;
      const [pid, bytes] = [Number(m[1]), Number(m[2])];
      if (!first.has(pid)) first.set(pid, bytes);
      peak.set(pid, Math.max(peak.get(pid) || 0, bytes));
    }
  });
  return {
    stop() {
      ps.kill();
      const rows = [...peak].map(([pid, p]) => ({ pid, startMB: Math.round(first.get(pid) / 2 ** 20), peakMB: Math.round(p / 2 ** 20) }));
      return rows.sort((a, b) => b.peakMB - a.peakMB).slice(0, 4);
    },
  };
}

// --- run --------------------------------------------------------------------------

const results = [];
let swSession;
try {
  const { id: extId } = await send("Extensions.loadUnpacked", { path: ext });
  console.log(`loaded extension ${extId}`);

  // The service worker plays the popup's part: it sends the export request and
  // records the mse-export-result-relay messages.
  let sw = null;
  for (let t = 0; t < 50 && !sw; t++) {
    const { targetInfos } = await send("Target.getTargets");
    sw = targetInfos.find((x) => x.type === "service_worker" && x.url.includes(extId));
    if (!sw) await sleep(200);
  }
  ({ sessionId: swSession } = await send("Target.attachToTarget", { targetId: sw.targetId, flatten: true }));
  await evaluate(swSession, `globalThis.__results = []; chrome.runtime.onMessage.addListener((m) => {
    if (m && m.type === "mse-export-result-relay") __results.push({ at: Date.now(), ...m.result });
  }); true`);

  for (const name of CASES) {
    const caseDir = path.join(outDir, name);
    fs.mkdirSync(caseDir, { recursive: true });
    await send("Browser.setDownloadBehavior", { behavior: "allow", downloadPath: caseDir, eventsEnabled: true });
    // xframe: the mp4 case, played in a cross-site frame of host.html.
    const url = name === "xframe"
      ? `http://127.0.0.1:${PORT}/host.html?case=mp4&frame=${encodeURIComponent(FRAME_ORIGIN)}`
      : `http://127.0.0.1:${PORT}/player.html?case=${name}`;
    const { targetId } = await send("Target.createTarget", { url });
    const { sessionId } = await send("Target.attachToTarget", { targetId, flatten: true });
    await send("Runtime.enable", {}, sessionId);
    await send("Log.enable", {}, sessionId);

    let page = null;
    for (let t = 0; t < 900; t++) {
      await sleep(200);
      page = await evaluate(sessionId, "window.__state && JSON.parse(JSON.stringify(window.__state))").catch(() => null);
      if (page && page.done) break;
    }
    console.log(`\n[${name}] page: appended ${Math.round(page.appended / 2 ** 20)} MB, streams ${page.streams.length}, page errors ${JSON.stringify(page.errors)}`);
    await sleep(1200); // let the last throttled progress report arrive
    page = await evaluate(sessionId, "JSON.parse(JSON.stringify(window.__state))");
    console.log(`[${name}] progress: ${page.streams.map((s) => `${s.isAudioOnly ? "audio" : "video"} ${s.capturedSeconds}s of ${s.duration}s`).join(", ")}`);
    const owner = page.streams.find((s) => !s.isAudioOnly) || page.streams[0];

    const mem = name === "big" || name === "huge" ? startMemorySampler() : null;
    await sleep(mem ? 1000 : 0);
    const startedAt = Date.now();
    const evStart = events.length;
    const ack = await evaluate(swSession, `(async () => {
      const [tab] = await chrome.tabs.query({ url: ${JSON.stringify(url)} });
      __results.length = 0;
      if (${FAST}) return await chrome.tabs.sendMessage(tab.id, { type: "fast-capture", on: true, streamId: ${JSON.stringify(owner.streamId)}, name: ${JSON.stringify(TITLE)} });
      return await chrome.tabs.sendMessage(tab.id, { type: "export-mse-stream", streamId: ${JSON.stringify(owner.streamId)}, name: ${JSON.stringify(TITLE)}, mode: ${JSON.stringify(AUDIO ? "audio" : "video")} });
    })()`);

    let final = null;
    let all = [];
    const expectFiles = fallbackCase(name) ? 2 : 1;
    for (let t = 0; t < 1500; t++) {
      await sleep(200);
      all = await evaluate(swSession, "__results");
      final = all.find((r) => !r.pending);
      const completed = events.slice(evStart).filter((e) => e.method === "Browser.downloadProgress" && e.params.state === "completed").length;
      if (final && (!final.success || completed >= expectFiles)) break;
    }
    const finishedAt = Date.now();
    await sleep(800);
    const memory = mem ? mem.stop() : null;

    const evs = events.slice(evStart);
    const begun = evs.filter((e) => e.method === "Browser.downloadWillBegin").map((e) => e.params.suggestedFilename);
    const states = evs.filter((e) => e.method === "Browser.downloadProgress" && e.params.state !== "inProgress").map((e) => e.params.state);
    const pageErrors = events
      .filter((e) => e.sessionId === sessionId)
      .filter((e) => (e.method === "Log.entryAdded" && e.params.entry.level === "error") ||
        (e.method === "Runtime.consoleAPICalled" && ["error", "warning"].includes(e.params.type)) || e.method === "Runtime.exceptionThrown")
      .map((e) => JSON.stringify(e.params.entry?.text || e.params.args?.map((a) => a.value) || e.params.exceptionDetails).slice(0, 240));

    console.log(`[${name}] ack: ${JSON.stringify(ack)}; replies: ${all.length} (${all.filter((r) => r.pending).length} pending)`);
    console.log(`[${name}] final: ${JSON.stringify(final)}`);
    console.log(`[${name}] downloads: ${JSON.stringify(begun)} -> ${JSON.stringify(states)}; time ${finishedAt - startedAt} ms`);
    if (memory) {
      const info = await send("SystemInfo.getProcessInfo").catch(() => ({ processInfo: [] }));
      for (const m of memory) m.type = m.pid === chrome.pid ? "browser" : info.processInfo.find((p) => p.id === m.pid)?.type || "?";
    }
    if (memory) console.log(`[${name}] memory (private bytes, top Chrome processes): ${JSON.stringify(memory)}`);
    for (const e of pageErrors) console.log(`[${name}] console: ${e}`);
    // A fresh profile's component updater also drops files (CRX "downloads.htm")
    // into the download folder, so look only at files the page downloaded.
    await sleep(1000);
    const stray = fs.readdirSync(caseDir).filter((f) => !begun.includes(f));
    if (stray.length) console.log(`[${name}] ignoring files Chrome itself put there: ${JSON.stringify(stray)}`);
    const files = fs.readdirSync(caseDir).filter((f) => begun.includes(f));
    console.log(`[${name}] folder: ${JSON.stringify(files)}`);

    // Expected content per case.
    let expected;
    if (name === "webm") {
      const v = path.join(fixturesDir, "webm", "video.webm");
      const a = path.join(fixturesDir, "webm", "audio.webm");
      expected = { duration: Number(probe(v).format.duration), video: v, audio: a };
    } else {
      const dir = name === "big" || name === "huge" ? name : "a";
      const v = playlistFiles(dir, "pl_720.m3u8");
      expected = { duration: v.duration, video: sourceFile(`${name}-video.mp4`, v.files) };
      if (name !== "videoonly" && name !== "garbage") expected.audio = sourceFile(`${name}-audio.mp4`, playlistFiles(dir, "pl_audio.m3u8").files);
    }
    const srcVideoPackets = packets(probe(expected.video), "video");
    const srcAudioPackets = expected.audio ? packets(probe(expected.audio), "audio") : 0;

    if (AUDIO) {
      // Sound only: one audio file with every packet, or a clear error when no sound was captured.
      let ok;
      if (name === "videoonly") {
        ok = !!final && final.success === false && files.length === 0;
      } else {
        ok = !!final && final.success && files.length === 1 && states.every((x) => x === "completed");
        for (const f of files) {
          const p = probe(path.join(caseDir, f));
          const err = decodeErrors(path.join(caseDir, f));
          const a = packets(p, "audio");
          console.log(`[${name}]   ${f}: ${fs.statSync(path.join(caseDir, f)).size} bytes, format ${p.format?.format_name}, duration ${p.format?.duration}, ` +
            `streams ${JSON.stringify(p.streams?.map((x) => `${x.codec_type}:${x.codec_name}`))}, packets a=${a}/${srcAudioPackets}, decode ${err ? err.slice(0, 200) : "clean"}`);
          ok &&= !err && packets(p, "video") === 0 && a === srcAudioPackets && Math.abs(Number(p.format?.duration) - expected.duration) <= 0.5;
        }
      }
      console.log(`[${name}] audio only: ${ok ? "PASS" : "FAIL"}`);
      results.push({ name, pass: ok });
      await send("Target.closeTarget", { targetId });
      continue;
    }
    let pass = !!final && final.success && ack && ack.ok && all.filter((r) => !r.pending).length === 1 &&
      states.length === expectFiles && states.every((s) => s === "completed");
    for (const f of files) {
      const p = probe(path.join(caseDir, f));
      const err = decodeErrors(path.join(caseDir, f));
      const dur = Number(p.format?.duration);
      const v = packets(p, "video");
      const a = packets(p, "audio");
      console.log(`[${name}]   ${f}: ${fs.statSync(path.join(caseDir, f)).size} bytes, format ${p.format?.format_name}, duration ${dur}, ` +
        `streams ${JSON.stringify(p.streams?.map((s) => `${s.codec_type}:${s.codec_name}`))}, packets v=${v}/${srcVideoPackets} a=${a}/${srcAudioPackets}, decode ${err ? err.slice(0, 200) : "clean"}`);
      if (!fallbackCase(name)) {
        pass &&= Math.abs(dur - expected.duration) <= 0.5 && !err && v === srcVideoPackets && a === srcAudioPackets;
      } else {
        // Separate tracks must be the captured bytes exactly, i.e. what was appended.
        const src = f.startsWith("mse-video-") ? expected.video : expected.audio;
        const same = src ? fs.readFileSync(src).equals(fs.readFileSync(path.join(caseDir, f))) : null;
        console.log(`[${name}]   ${f} identical to the appended bytes: ${same === null ? "n/a (random test data)" : same}`);
        if (same === false) pass = false;
      }
    }
    if (fallbackCase(name)) {
      pass &&= final && final.merged === false && !!final.muxCommand && files.length === 2;
    } else {
      pass &&= files.length === 1 && final.merged === (name !== "videoonly");
    }
    console.log(`[${name}] ${pass ? "PASS" : "FAIL"}`);
    results.push({ name, pass });
    await send("Target.closeTarget", { targetId });
  }
} catch (err) {
  console.log(`error: ${err.stack || err.message}`);
  results.push({ name: "harness", pass: false });
} finally {
  chrome.kill();
  server.close();
  frameServer.close();
  // Remove the temporary profile and extension copy once Chrome has let go of them.
  await new Promise((r) => (chrome.exitCode !== null || chrome.signalCode !== null ? r() : chrome.once("exit", r)));
  for (const dir of [profile, ext]) {
    try {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 });
    } catch {
      console.log(`could not remove ${dir}`);
    }
  }
}
console.log(`\n${results.map((r) => `${r.pass ? "PASS" : "FAIL"} ${r.name}`).join("\n")}`);
process.exit(results.length && results.every((r) => r.pass) ? 0 : 1);
