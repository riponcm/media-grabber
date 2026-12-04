// Live measurement of "Capture whole video" with the real extension (not shipped).
//
// Opens a page that plays through MediaSource, waits for the capture card to
// exist, starts "Capture whole video" as the popup does, and reports how long
// the capture took and what the saved file contains (ffprobe / ffmpeg).
//
// Usage: node tests/fast-live.mjs <pageUrl> <outDir>      (native Windows outDir)
//   HEADFUL=1 shows the browser window.

import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const [pageUrl, outDir] = process.argv.slice(2);
if (!pageUrl || !outDir) {
  console.error("usage: node tests/fast-live.mjs <pageUrl> <outDir>");
  process.exit(2);
}
const CHROME = process.env.CHROME || "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const ext = fs.mkdtempSync(path.join(os.tmpdir(), "mg-fast-ext-"));
for (const p of ["manifest.json", "src", "icons"]) fs.cpSync(path.join(repo, p), path.join(ext, p), { recursive: true });
fs.rmSync(outDir, { recursive: true, force: true });
fs.mkdirSync(outDir, { recursive: true });
const profile = fs.mkdtempSync(path.join(os.tmpdir(), "mg-fast-chrome-"));
const chrome = spawn(CHROME, [
  ...(process.env.HEADFUL ? [] : ["--headless=new"]), "--remote-debugging-pipe", "--enable-unsafe-extension-debugging",
  "--autoplay-policy=no-user-gesture-required", "--window-size=1280,800", "--mute-audio",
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
    } else if (msg.method) events.push(msg);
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

let code = 1;
try {
  const { id: extId } = await send("Extensions.loadUnpacked", { path: ext });
  let sw = null;
  for (let t = 0; t < 50 && !sw; t++) {
    const { targetInfos } = await send("Target.getTargets");
    sw = targetInfos.find((x) => x.type === "service_worker" && x.url.includes(extId));
    if (!sw) await sleep(200);
  }
  const { sessionId: swSession } = await send("Target.attachToTarget", { targetId: sw.targetId, flatten: true });
  await evaluate(swSession, `globalThis.__log = []; chrome.runtime.onMessage.addListener((m) => {
    if (m && (m.type === "mse-export-result-relay" || m.type === "fast-capture-state")) __log.push({ at: Date.now(), type: m.type, ...m.result });
  }); true`);

  await send("Browser.setDownloadBehavior", { behavior: "allow", downloadPath: outDir, eventsEnabled: true });
  const { targetId } = await send("Target.createTarget", { url: pageUrl });
  const { sessionId } = await send("Target.attachToTarget", { targetId, flatten: true });
  await send("Runtime.enable", {}, sessionId);

  // The card as the popup would get it (no addresses printed).
  const card = `(async () => {
    const [tab] = await chrome.tabs.query({ url: ${JSON.stringify(pageUrl.split("#")[0])} + "*" }).catch(() => []);
    const all = tab ? [tab] : await chrome.tabs.query({});
    const t = all.find((x) => x.url && x.url.startsWith("http"));
    if (!t) return null;
    const vids = E.listVideos(tabs.get(t.id)) || [];
    // The capture may sit behind a stream address the engine also found.
    let v = null, b = null;
    for (const x of vids) { b = [x.best, ...x.sources].find((q) => q.kind === "capture"); if (b) { v = x; break; } }
    return { tabId: t.id, count: vids.length, kinds: vids.map((x) => x.best.kind), cap: v ? { streamId: b.streamId, height: b.height, size: b.size,
      captured: b.captured, total: b.total, capturing: b.capturing, complete: b.complete, hasAudio: b.hasAudio, title: v.title } : null };
  })()`;
  let c = null;
  for (let t = 0; t < 60; t++) {
    await sleep(1000);
    c = await evaluate(swSession, card);
    if (c && c.cap && c.cap.total) break;
  }
  const pageState = await evaluate(sessionId, `(() => { const v = document.querySelector("video"); return { title: document.title.slice(0, 60),
    video: !!v, paused: v && v.paused, t: v && Math.round(v.currentTime), dur: v && Math.round(v.duration), h: v && v.videoHeight, text: v ? "" : document.body.innerText.slice(0, 200) }; })()`);
  console.log("page:", JSON.stringify(pageState));
  console.log("card before:", JSON.stringify(c));
  if (!c || !c.cap || !c.cap.total) throw new Error("no capture card with a known length appeared");

  const started = Date.now();
  await evaluate(swSession, `chrome.tabs.sendMessage(${c.tabId}, { type: "fast-capture", on: true, streamId: ${JSON.stringify(c.cap.streamId)}, name: "fast capture test" })`);
  let log = [];
  let doneAt = null;
  let last = 0;
  for (let t = 0; t < 1200; t++) {
    await sleep(500);
    log = await evaluate(swSession, "__log");
    const fastEnd = log.find((r) => r.type === "fast-capture-state" && r.state !== "started");
    if (fastEnd && !doneAt) doneAt = fastEnd.at;
    if (Date.now() - last > 5000) {
      last = Date.now();
      const s = await evaluate(swSession, card);
      const p = await evaluate(sessionId, `(() => { const v = document.querySelector("video"); return v ? [Math.round(v.currentTime), v.playbackRate, v.videoHeight, v.muted] : null; })()`);
      console.log(`  +${Math.round((Date.now() - started) / 1000)}s captured ${s.cap && s.cap.captured} of ${s.cap && s.cap.total}, capturing ${s.cap && s.cap.capturing}; player [time, rate, height, muted] ${JSON.stringify(p)}`);
    }
    if (fastEnd && fastEnd.state !== "done") break;
    const saved = log.find((r) => r.type === "mse-export-result-relay" && !r.pending);
    const completed = events.filter((e) => e.method === "Browser.downloadProgress" && e.params.state === "completed").length;
    if (saved && (!saved.success || completed >= (saved.savedFiles || []).length)) break;
  }
  await sleep(1500);
  console.log("messages:", JSON.stringify(log.map(({ at, ...r }) => r)));
  console.log(`capture time: ${doneAt ? ((doneAt - started) / 1000).toFixed(1) : "?"} s for a ${c.cap.total} s video`);
  const after = await evaluate(sessionId, `(() => { const v = document.querySelector("video"); return v ? { t: Math.round(v.currentTime), rate: v.playbackRate, muted: v.muted, paused: v.paused } : null; })()`);
  console.log("player after:", JSON.stringify(after));
  console.log("card after:", JSON.stringify((await evaluate(swSession, card)).cap));

  const begun = events.filter((e) => e.method === "Browser.downloadWillBegin").map((e) => e.params.suggestedFilename);
  for (const f of fs.readdirSync(outDir).filter((x) => begun.includes(x))) {
    const file = path.join(outDir, f);
    const p = JSON.parse(spawnSync("ffprobe", ["-v", "error", "-count_packets", "-show_entries",
      "stream=codec_type,codec_name,width,height,nb_read_packets,duration:format=duration,format_name", "-of", "json", file], { encoding: "utf8" }).stdout || "{}");
    const err = spawnSync("ffmpeg", ["-v", "error", "-i", file, "-f", "null", "-"], { encoding: "utf8", maxBuffer: 1 << 26 }).stderr.trim();
    console.log(`file ${f}: ${Math.round(fs.statSync(file).size / 2 ** 20)} MB, duration ${p.format?.duration}, streams ` +
      JSON.stringify(p.streams?.map((s) => `${s.codec_type}:${s.codec_name}${s.height ? " " + s.height + "p" : ""} ${Number(s.duration).toFixed(1)}s ${s.nb_read_packets}pk`)) +
      `, decode ${err ? err.split("\n").length + " error lines: " + err.slice(0, 300) : "clean"}`);
    code = 0;
  }
  if (code) console.log("no file was saved");
} catch (err) {
  console.log(`error: ${err.stack || err.message}`);
} finally {
  chrome.kill();
  await sleep(500);
  for (const d of [ext, profile]) try { fs.rmSync(d, { recursive: true, force: true }); } catch { /* still locked */ }
}
process.exit(code);
