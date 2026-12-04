// End-to-end test of MP3 conversion in the saver page (not shipped).
//
// Serves fixture media over HTTP, loads the extension unpacked in headless Chrome,
// opens src/stream-download.html with format=mp3 for each case, and checks the
// saved file with ffprobe/ffmpeg.
//
// Usage: node tests/mp3-run.mjs <fixturesDir> <outDir>     (native Windows paths)
//   fixturesDir needs a/pl_audio.m3u8 (see merge-run.mjs); song.m4a and clip.mp4 are
//   created here with FFmpeg if missing.

import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const [fixturesDir, outDir] = process.argv.slice(2);
if (!fixturesDir || !outDir) {
  console.error("usage: node tests/mp3-run.mjs <fixturesDir> <outDir>");
  process.exit(2);
}
const CHROME = process.env.CHROME || "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe";
const PORT = 8591;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const ff = (args) => spawnSync("ffmpeg", ["-v", "error", "-y", ...args], { stdio: "inherit" });

const song = path.join(fixturesDir, "song.m4a");
if (!fs.existsSync(song)) {
  ff(["-f", "lavfi", "-i", "sine=frequency=330:sample_rate=44100", "-f", "lavfi", "-i", "sine=frequency=550:sample_rate=44100",
    "-filter_complex", "[0][1]amerge=inputs=2", "-t", "204", "-c:a", "aac", "-b:a", "128k", song]);
}
const clip = path.join(fixturesDir, "clip.mp4");
if (!fs.existsSync(clip)) {
  ff(["-f", "lavfi", "-i", "testsrc2=size=640x360:rate=30", "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000",
    "-t", "30", "-c:v", "libx264", "-preset", "ultrafast", "-c:a", "aac", "-b:a", "128k", "-shortest", clip]);
}

// Bytes that are not a media file, like audio a site scrambles for its own player.
const scrambled = path.join(fixturesDir, "scrambled.m4a");
if (!fs.existsSync(scrambled)) {
  const b = Buffer.alloc(1256324);
  for (let i = 0; i < b.length; i++) b[i] = (i * 2654435761 + (i >> 7) * 40503) & 0xff;
  fs.writeFileSync(scrambled, b);
}

const TYPES = { ".m3u8": "application/vnd.apple.mpegurl", ".mp4": "video/mp4", ".m4a": "audio/mp4", ".m4s": "video/iso.segment" };
const server = http.createServer((req, res) => {
  const rel = decodeURIComponent(new URL(req.url, "http://x").pathname).slice(1);
  const file = path.resolve(fixturesDir, rel);
  if (!file.startsWith(path.resolve(fixturesDir)) || !fs.existsSync(file) || !fs.statSync(file).isFile()) return res.writeHead(404).end();
  res.writeHead(200, { "Content-Type": TYPES[path.extname(file)] || "application/octet-stream", "Content-Length": fs.statSync(file).size,
    "Access-Control-Allow-Origin": "*" });
  fs.createReadStream(file).pipe(res);
});
await new Promise((r) => server.listen(PORT, "127.0.0.1", r));
const base = `http://127.0.0.1:${PORT}`;

const CASES = [
  { name: "m4a-song", params: { file: `${base}/song.m4a`, name: "Song one", format: "mp3" }, duration: 204 },
  { name: "mp4-video", params: { file: `${base}/clip.mp4`, name: "Clip one", format: "mp3" }, duration: 30 },
  { name: "scrambled", params: { file: `${base}/scrambled.m4a`, name: "Locked one", format: "mp3" }, expectNone: true },
  { name: "hls-audio", params: { url: `${base}/a/pl_audio.m3u8`, name: "Stream one", mode: "audio", format: "mp3" }, duration: 20 },
];

const ext = fs.mkdtempSync(path.join(os.tmpdir(), "mg-mp3-ext-"));
for (const p of ["manifest.json", "src", "icons"]) fs.cpSync(path.join(repo, p), path.join(ext, p), { recursive: true });
fs.rmSync(outDir, { recursive: true, force: true });
fs.mkdirSync(outDir, { recursive: true });
const profile = fs.mkdtempSync(path.join(os.tmpdir(), "mg-mp3-chrome-"));
const chrome = spawn(CHROME, ["--headless=new", "--remote-debugging-pipe", "--enable-unsafe-extension-debugging",
  `--user-data-dir=${profile}`, "--no-first-run", "--no-default-browser-check", "about:blank"],
  { stdio: ["ignore", "ignore", "ignore", "pipe", "pipe"] });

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
    } else if (msg.method) events.push(msg);
  }
});
const send = (method, params = {}, sessionId) => {
  const n = ++msgId;
  chrome.stdio[3].write(JSON.stringify({ id: n, method, params, sessionId }) + "\0");
  return new Promise((resolve, reject) => waiting.set(n, { resolve, reject }));
};
async function evaluate(sessionId, expression) {
  const r = await send("Runtime.evaluate", { expression, returnByValue: true }, sessionId);
  return r.result && r.result.value;
}

let failed = 0;
try {
  const { id: extId } = await send("Extensions.loadUnpacked", { path: ext });
  for (const c of CASES) {
    const dir = path.join(outDir, c.name);
    fs.mkdirSync(dir, { recursive: true });
    await send("Browser.setDownloadBehavior", { behavior: "allow", downloadPath: dir, eventsEnabled: true });
    const evStart = events.length;
    const q = new URLSearchParams(c.params).toString();
    const t0 = Date.now();
    const { targetId } = await send("Target.createTarget", { url: `chrome-extension://${extId}/src/stream-download.html?${q}` });
    const { sessionId } = await send("Target.attachToTarget", { targetId, flatten: true });
    await send("Runtime.enable", {}, sessionId);
    let st = null;
    for (let t = 0; t < 600; t++) {
      await sleep(250);
      st = await evaluate(sessionId, `({ status: document.getElementById("status").textContent, detail: document.getElementById("detail").textContent, done: !!document.getElementById("cancel").dataset.finished })`).catch(() => null);
      const completed = events.slice(evStart).some((e) => e.method === "Browser.downloadProgress" && e.params.state === "completed");
      if (st && st.done && (completed || /Failed|Could not/.test(st.status))) break;
    }
    const secs = ((Date.now() - t0) / 1000).toFixed(1);
    await sleep(500);
    const errors = events.slice(evStart).filter((e) => e.sessionId === sessionId && (e.method === "Runtime.exceptionThrown" ||
      (e.method === "Runtime.consoleAPICalled" && e.params.type === "error"))).map((e) => JSON.stringify(e.params.exceptionDetails?.exception?.description || e.params.args?.map((a) => a.value || a.description)).slice(0, 300));
    const files = fs.readdirSync(dir);
    let ok = c.expectNone ? files.length === 0 && /Could not save/.test(st && st.status) : files.length === 1 && files[0].endsWith(".mp3");
    console.log(`\n[${c.name}] ${secs} s; page: ${st && st.status} / ${st && st.detail}; files ${JSON.stringify(files)}`);
    for (const e of errors) console.log(`[${c.name}] console: ${e}`);
    for (const f of files) {
      const file = path.join(dir, f);
      const p = JSON.parse(spawnSync("ffprobe", ["-v", "error", "-show_entries", "stream=codec_type,codec_name,sample_rate,channels,bit_rate:format=duration,format_name", "-of", "json", file], { encoding: "utf8" }).stdout || "{}");
      const err = spawnSync("ffmpeg", ["-v", "error", "-i", file, "-f", "null", "-"], { encoding: "utf8" }).stderr.trim();
      const dur = Number(p.format?.duration);
      console.log(`[${c.name}]   ${f}: ${fs.statSync(file).size} bytes, format ${p.format?.format_name}, duration ${dur}, streams ${JSON.stringify(p.streams)}, decode ${err ? err.slice(0, 200) : "clean"}`);
      ok &&= p.format?.format_name === "mp3" && p.streams?.length === 1 && p.streams[0].codec_name === "mp3" && !err && Math.abs(dur - c.duration) < 1;
    }
    console.log(`[${c.name}] ${ok ? "PASS" : "FAIL"}`);
    if (!ok) failed++;
    await send("Target.closeTarget", { targetId });
  }
} catch (err) {
  console.log(`error: ${err.stack || err.message}`);
  failed++;
} finally {
  chrome.kill();
  server.close();
  await sleep(500);
  for (const d of [ext, profile]) try { fs.rmSync(d, { recursive: true, force: true }); } catch { /* locked */ }
}
process.exit(failed ? 1 : 0);
