// End-to-end test for the stream saver page (not shipped in the extension).
//
// Starts tests/merge-server.mjs, launches headless Chrome, opens the REAL
// src/stream-download.html for each case, captures whatever the page saves
// (a small hook replaces the download click with an upload back to the test
// server), then checks each saved file with ffprobe and ffmpeg.
//
// Needs: Node 22+ (global WebSocket), Chrome, ffprobe + ffmpeg on PATH, and the
// fixtures described in the report (generated with FFmpeg, kept out of the repo).
//
// Usage: node tests/merge-run.mjs <fixturesDir> <captureDir> [caseFilterRegex]
// Env:   CHROME=path/to/chrome.exe

import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const [fixturesDir, captureDir, filter] = process.argv.slice(2);
if (!fixturesDir || !captureDir) {
  console.error("usage: node tests/merge-run.mjs <fixturesDir> <captureDir> [caseFilterRegex]");
  process.exit(2);
}
const CHROME = process.env.CHROME || "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe";
const PAGE = "http://127.0.0.1:8571";
const MEDIA = "http://127.0.0.1:8572";
const saver = (q) => `${PAGE}/src/stream-download.html?${new URLSearchParams(q)}`;

// expect.files: name -> required stream types ("video", "audio"); duration in seconds.
const CASES = [
  { id: "a-video", q: { url: `${MEDIA}/a/master.m3u8`, name: "caseA", mode: "video" },
    expect: { files: { "caseA.mp4": ["video", "audio"] }, duration: 20, height: 720 } },
  { id: "a-audio", q: { url: `${MEDIA}/a/master.m3u8`, name: "caseA", mode: "audio" },
    expect: { files: { "caseA.m4a": ["audio"] }, duration: 20 } },
  { id: "a-flaky", allowErrors: /status of 503/, q: { url: `${MEDIA}/flaky/a/master.m3u8`, name: "caseAflaky" },
    expect: { files: { "caseAflaky.mp4": ["video", "audio"] }, duration: 20, height: 720 } },
  { id: "b-video", q: { url: `${MEDIA}/b/index.m3u8`, name: "caseB" },
    expect: { files: { "caseB.mp4": ["video", "audio"] }, duration: 20 } },
  { id: "b-audio", q: { url: `${MEDIA}/b/index.m3u8`, name: "caseB", mode: "audio" },
    expect: { files: { "caseB.m4a": ["audio"] }, duration: 20 } },
  { id: "c-direct", q: { video: `${MEDIA}/c/video.mp4`, audio: `${MEDIA}/c/audio.m4a`, name: "caseC" },
    expect: { files: { "caseC.mp4": ["video", "audio"] }, duration: 20 } },
  { id: "d-ts-split", q: { url: `${MEDIA}/d/master.m3u8`, name: "caseD" },
    expect: { files: { "caseD.mp4": ["video", "audio"] }, duration: 20 } },
  { id: "fallback", allowErrors: /Merge failed/, q: { video: `${MEDIA}/c/video.mp4`, audio: `${MEDIA}/c/notmedia.txt`, name: "caseF" },
    expect: { files: { "caseF-video.mp4": ["video"], "caseF-audio.txt": null }, duration: 20, statusRe: /two files/ } },
  { id: "encrypted", allowErrors: /encrypted/, q: { url: `${MEDIA}/e/index.m3u8`, name: "caseE" },
    expect: { files: {}, statusRe: /^Failed: .*encrypted/ } },
  { id: "cancel", q: { url: `${MEDIA}/slow/big/master.m3u8`, name: "caseX" }, cancelAfterMs: 1500,
    expect: { files: {}, statusRe: /^Cancelled/ } },
  { id: "big", q: { url: `${MEDIA}/big/master.m3u8`, name: "caseBig" }, measure: true, timeoutMs: 600000,
    expect: { files: { "caseBig.mp4": ["video", "audio"] }, duration: 120 } },
  // Below the 200 MB disk threshold: built in memory.
  { id: "mid", q: { url: `${MEDIA}/mid/master.m3u8`, name: "caseMid" }, measure: true, timeoutMs: 600000,
    expect: { files: { "caseMid.mp4": ["video", "audio"] }, duration: 72 } },
  // Cancel while merging a disk-backed output: nothing saved, temporary file removed.
  { id: "cancel-merge", q: { url: `${MEDIA}/huge/master.m3u8`, name: "caseCM" }, cancelWhen: /^Merging/, expectOpfsEmpty: true,
    expect: { files: {}, statusRe: /^Cancelled/ } },
  // Real Chrome downloads through the page's own saveBlob (no capture hook).
  { id: "c-direct-download", q: { video: `${MEDIA}/c/video.mp4`, audio: `${MEDIA}/c/audio.m4a`, name: "caseCdl" }, realDownload: true,
    expect: { files: { "caseCdl.mp4": ["video", "audio"] }, duration: 20 } },
  // Over the 500 MB "large" mark and over the 200 MB disk threshold.
  { id: "huge", q: { url: `${MEDIA}/huge/master.m3u8`, name: "caseHuge" }, measure: true, timeoutMs: 600000,
    expect: { files: { "caseHuge.mp4": ["video", "audio"] }, duration: 240, detailRe: /browser's own storage/ } },
  { id: "huge-download", q: { url: `${MEDIA}/huge/master.m3u8`, name: "caseHugeDl" }, realDownload: true, measure: true, timeoutMs: 600000,
    expect: { files: { "caseHugeDl.mp4": ["video", "audio"] }, duration: 240, detailRe: /browser's own storage/ } },
];

// Replaces the page's download click with an upload of the Blob to the test server.
const HOOK = `(() => {
  const caseId = new URLSearchParams(location.search).get("_case") || "unknown";
  window.__pending = 0; window.__captures = []; window.__captureErrors = [];
  const click = HTMLAnchorElement.prototype.click;
  HTMLAnchorElement.prototype.click = function () {
    if (!(this.download && this.href.startsWith("blob:"))) return click.call(this);
    const name = this.download, href = this.href;
    window.__pending++;
    fetch(href).then((r) => r.blob())
      .then((b) => fetch("/__capture?case=" + encodeURIComponent(caseId) + "&name=" + encodeURIComponent(name), { method: "POST", body: b }))
      .then(() => window.__captures.push(name))
      .catch((e) => window.__captureErrors.push(String(e)))
      .finally(() => window.__pending--);
  };
})();`;

// ---------------------------------------------------------------- CDP plumbing
class Cdp {
  constructor(ws) {
    this.ws = ws;
    this.id = 0;
    this.waiting = new Map();
    this.events = [];
    ws.addEventListener("message", (ev) => {
      const msg = JSON.parse(ev.data);
      if (msg.method) this.events.push(msg);
      if (msg.id && this.waiting.has(msg.id)) {
        const { resolve, reject } = this.waiting.get(msg.id);
        this.waiting.delete(msg.id);
        msg.error ? reject(new Error(msg.error.message)) : resolve(msg.result);
      }
    });
  }
  send(method, params = {}, sessionId) {
    const id = ++this.id;
    this.ws.send(JSON.stringify({ id, method, params, sessionId }));
    return new Promise((resolve, reject) => this.waiting.set(id, { resolve, reject }));
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function launchChrome() {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), "mg-merge-chrome-"));
  const proc = spawn(CHROME, [
    "--headless=new", "--remote-debugging-port=0", `--user-data-dir=${profile}`,
    "--no-first-run", "--no-default-browser-check", "--disable-extensions", "about:blank",
  ], { stdio: "ignore" });
  const portFile = path.join(profile, "DevToolsActivePort");
  for (let i = 0; i < 100 && !fs.existsSync(portFile); i++) await sleep(100);
  const [port, wsPath] = fs.readFileSync(portFile, "utf8").split(/\r?\n/);
  const ws = new WebSocket(`ws://127.0.0.1:${port}${wsPath}`);
  await new Promise((r, j) => { ws.onopen = r; ws.onerror = j; });
  return { proc, cdp: new Cdp(ws), profile };
}

// ------------------------------------------------------------ memory sampling
function startSampler(pids) {
  // One PowerShell loop, sampling working set and private bytes of the given pids.
  const script = `$ids=@(${pids.join(",")}); while($true){ Get-Process -Id $ids -ErrorAction SilentlyContinue | ForEach-Object { "$($_.Id),$($_.WorkingSet64),$($_.PrivateMemorySize64)" }; "--"; Start-Sleep -Milliseconds 250 }`;
  const ps = spawn("powershell.exe", ["-NoProfile", "-Command", script], { stdio: ["ignore", "pipe", "ignore"] });
  const peak = { perPid: new Map(), totalWs: 0, totalPrivate: 0 };
  let cur = [];
  let buf = "";
  ps.stdout.on("data", (d) => {
    buf += d;
    const lines = buf.split(/\r?\n/);
    buf = lines.pop();
    for (const l of lines) {
      if (l === "--") {
        const ws = cur.reduce((n, s) => n + s.ws, 0);
        const pv = cur.reduce((n, s) => n + s.pv, 0);
        peak.totalWs = Math.max(peak.totalWs, ws);
        peak.totalPrivate = Math.max(peak.totalPrivate, pv);
        for (const s of cur) {
          const p = peak.perPid.get(s.pid) || { ws: 0, pv: 0 };
          peak.perPid.set(s.pid, { ws: Math.max(p.ws, s.ws), pv: Math.max(p.pv, s.pv) });
        }
        cur = [];
      } else if (l.includes(",")) {
        const [pid, ws, pv] = l.split(",").map(Number);
        cur.push({ pid, ws, pv });
      }
    }
  });
  return { stop: () => ps.kill(), peak };
}

// ------------------------------------------------------------------ checking
function probe(file) {
  const r = spawnSync("ffprobe", ["-v", "error", "-show_entries",
    "stream=index,codec_type,codec_name,width,height,duration:format=format_name,duration",
    "-of", "json", file], { encoding: "utf8" });
  if (r.status !== 0) return { error: r.stderr.trim() || `ffprobe exit ${r.status}` };
  return JSON.parse(r.stdout);
}

function decodeErrors(file) {
  const r = spawnSync("ffmpeg", ["-v", "error", "-i", file, "-f", "null", "-"], { encoding: "utf8" });
  return (r.stderr || "").trim() + (r.status !== 0 ? ` (exit ${r.status})` : "");
}

function check(c, state, dir) {
  const problems = [];
  const evidence = [];
  const want = c.expect;
  const saved = fs.existsSync(dir) ? fs.readdirSync(dir) : [];
  const wantNames = Object.keys(want.files).sort();
  if (JSON.stringify(saved.sort()) !== JSON.stringify(wantNames)) {
    problems.push(`saved files ${JSON.stringify(saved)} != expected ${JSON.stringify(wantNames)}`);
  }
  if (want.detailRe && !want.detailRe.test(state.detail)) problems.push(`detail "${state.detail}" !~ ${want.detailRe}`);
  if (want.statusRe && !want.statusRe.test(state.status)) problems.push(`status "${state.status}" !~ ${want.statusRe}`);
  if (!want.statusRe && state.cls !== "status done") problems.push(`status not done: "${state.status}"`);

  for (const [name, types] of Object.entries(want.files)) {
    const file = path.join(dir, name);
    if (!fs.existsSync(file) || !types) continue;
    const info = probe(file);
    if (info.error) { problems.push(`${name}: ffprobe failed: ${info.error}`); continue; }
    const kinds = info.streams.map((s) => s.codec_type);
    for (const t of types) if (!kinds.includes(t)) problems.push(`${name}: no ${t} stream`);
    for (const k of kinds) if (!types.includes(k)) problems.push(`${name}: unexpected ${k} stream`);
    const dur = Number(info.format.duration);
    if (!(Math.abs(dur - want.duration) <= 0.5)) problems.push(`${name}: duration ${dur} not within 0.5 s of ${want.duration}`);
    for (const s of info.streams) {
      if (s.duration && Math.abs(Number(s.duration) - want.duration) > 0.5) {
        problems.push(`${name}: ${s.codec_type} duration ${s.duration} off`);
      }
    }
    const v = info.streams.find((s) => s.codec_type === "video");
    if (want.height && v && v.height !== want.height) problems.push(`${name}: height ${v.height} != ${want.height}`);
    const errs = decodeErrors(file);
    if (errs) problems.push(`${name}: ffmpeg decode errors: ${errs.slice(0, 300)}`);
    evidence.push(
      `${name} ${fs.statSync(file).size} B, ${info.format.format_name}, format duration ${dur.toFixed(3)} s; ` +
        info.streams.map((s) => `${s.codec_type}:${s.codec_name}${s.height ? ` ${s.width}x${s.height}` : ""} ${Number(s.duration).toFixed(3)} s`).join("; ") +
        `; ffmpeg -v error decode: ${errs ? "ERRORS" : "clean"}`
    );
  }
  return { problems, evidence };
}

// ---------------------------------------------------------------------- main
const server = spawn(process.execPath, [path.join(here, "merge-server.mjs"), fixturesDir, captureDir], { stdio: "inherit" });
await sleep(700);
const { proc, cdp } = await launchChrome();
let failed = 0;
const knownOpfs = new Set(); // temporary files left (by design) by earlier cases

try {
  for (const c of CASES) {
    if (filter && !new RegExp(filter).test(c.id)) continue;
    const dir = path.join(captureDir, c.id);
    fs.rmSync(dir, { recursive: true, force: true });

    const { targetId } = await cdp.send("Target.createTarget", { url: "about:blank" });
    const { sessionId } = await cdp.send("Target.attachToTarget", { targetId, flatten: true });
    await cdp.send("Page.enable", {}, sessionId);
    await cdp.send("Runtime.enable", {}, sessionId);
    await cdp.send("Log.enable", {}, sessionId);
    cdp.events.length = 0;
    if (c.realDownload) {
      // Let Chrome perform the page's own download (no hook) into the case folder.
      fs.mkdirSync(dir, { recursive: true });
      await cdp.send("Browser.setDownloadBehavior", { behavior: "allow", downloadPath: dir, eventsEnabled: true });
    } else {
      await cdp.send("Page.addScriptToEvaluateOnNewDocument", { source: HOOK }, sessionId);
    }
    if (c.measure) await cdp.send("Performance.enable", {}, sessionId);

    let sampler = null;
    const t0 = Date.now();
    await cdp.send("Page.navigate", { url: saver({ ...c.q, _case: c.id }) }, sessionId);
    if (c.measure) {
      await sleep(300);
      const info = await cdp.send("SystemInfo.getProcessInfo");
      sampler = startSampler(info.processInfo.map((p) => p.id));
      sampler.types = new Map(info.processInfo.map((p) => [p.id, p.type]));
    }

    const timeline = [];
    let state = {};
    let jsHeapPeak = 0;
    const deadline = t0 + (c.timeoutMs || 120000);
    for (;;) {
      await sleep(c.measure ? 250 : 150);
      const r = await cdp.send("Runtime.evaluate", {
        expression: `JSON.stringify({ status: document.getElementById("status")?.textContent || "", cls: document.getElementById("status")?.className || "", detail: document.getElementById("detail")?.textContent || "", warning: document.getElementById("warning")?.hidden === false ? document.getElementById("warning").textContent : "", pending: window.__pending, captures: window.__captures, errors: window.__captureErrors })`,
        returnByValue: true,
      }, sessionId);
      state = JSON.parse(r.result.value || "{}");
      const phase = state.status.replace(/\d+ of \d+.*/, "").trim();
      if (!timeline.length || timeline[timeline.length - 1].phase !== phase) timeline.push({ phase, t: Date.now() - t0 });
      if (c.measure) {
        const m = await cdp.send("Performance.getMetrics", {}, sessionId).catch(() => null);
        const used = m?.metrics.find((x) => x.name === "JSHeapUsedSize")?.value || 0;
        jsHeapPeak = Math.max(jsHeapPeak, used);
      }
      if (c.cancelAfterMs && Date.now() - t0 > c.cancelAfterMs && !state.cls.includes("error")) {
        await cdp.send("Runtime.evaluate", { expression: `document.getElementById("cancel").click()` }, sessionId);
        c.cancelAfterMs = 0;
      }
      if (c.cancelWhen && c.cancelWhen.test(state.status)) {
        await cdp.send("Runtime.evaluate", { expression: `document.getElementById("cancel").click()` }, sessionId);
        c.cancelWhen = null;
        c.cancelAfterMs = 0;
      }
      const finished = /\b(done|error)\b/.test(state.cls) && !/^(Reading|Downloading|Merging)/.test(state.status);
      if (c.realDownload) {
        const completed = cdp.events.filter((e) => e.method === "Browser.downloadProgress" && e.params.state === "completed").length;
        if (finished && completed >= Object.keys(c.expect.files).length) break;
      } else if (finished && state.pending === 0) break;
      if (Date.now() > deadline) { state.status += " [TIMEOUT]"; break; }
    }
    await sleep(c.cancelAfterMs === 0 ? 2000 : 300); // let late uploads (or a cancelled run) settle
    const wall = Date.now() - t0;
    sampler?.stop();

    // What the page left in its private storage (OPFS).
    const opfs = await cdp.send("Runtime.evaluate", {
      expression: `(async () => { const out = []; const root = await navigator.storage.getDirectory(); for await (const [n, h] of root.entries()) out.push(n + " " + (await h.getFile()).size); return out.join(", "); })()`,
      awaitPromise: true, returnByValue: true,
    }, sessionId);
    const opfsList = opfs.result.value || "";
    const { problems, evidence } = check(c, state, dir);
    const stats = await (await fetch(`${MEDIA}/__stats`)).json();
    evidence.push(`max concurrent media requests: ${stats.maxInFlight}`);
    if (stats.maxInFlight > 5) problems.push(`more than 5 requests in flight (${stats.maxInFlight})`);
    const newOpfs = opfsList.split(", ").filter((x) => x && !knownOpfs.has(x));
    newOpfs.forEach((x) => knownOpfs.add(x));
    if (c.expectOpfsEmpty && newOpfs.length) problems.push(`OPFS not cleaned up: ${newOpfs.join(", ")}`);
    // Console errors and browser-reported problems (CSP violations show up here).
    const logged = cdp.events
      .filter((e) => e.sessionId === sessionId)
      .map((e) =>
        e.method === "Log.entryAdded" && e.params.entry.level === "error" ? `log: ${e.params.entry.text} [${e.params.entry.url || ""}]`
        : e.method === "Runtime.consoleAPICalled" && e.params.type === "error" ? `console.error: ${e.params.args.map((a) => a.value ?? a.description ?? "").join(" ")}`
        : e.method === "Runtime.exceptionThrown" ? `exception: ${e.params.exceptionDetails.exception?.description || e.params.exceptionDetails.text}`
        : null)
      .filter(Boolean);
    const unexpected = logged.filter((l) => !/favicon\.ico\]$/.test(l) && !(c.allowErrors && c.allowErrors.test(l)));
    if (unexpected.length) problems.push(`page errors: ${unexpected.join(" | ").slice(0, 600)}`);
    if (state.errors?.length) problems.push(`capture errors: ${state.errors.join("; ")}`);
    const ok = problems.length === 0;
    if (!ok) failed++;
    console.log(`\n[${ok ? "PASS" : "FAIL"}] ${c.id}  (${(wall / 1000).toFixed(1)} s)`);
    console.log(`  status: ${state.status}`);
    console.log(`  detail: ${state.detail}`);
    if (state.warning) console.log(`  warning: ${state.warning}`);
    for (const e of evidence) console.log(`  ${e}`);
    for (const p of problems) console.log(`  PROBLEM: ${p}`);
    console.log(`  new OPFS files after run: ${newOpfs.join(", ") || "(none)"}`);
    if (c.measure) {
      console.log(`  timeline: ${timeline.map((x) => `${x.phase || "(blank)"} @${(x.t / 1000).toFixed(1)}s`).join(" -> ")}`);
      console.log(`  peak JS heap (page): ${(jsHeapPeak / 1048576).toFixed(0)} MB`);
      const MB = (n) => `${(n / 1048576).toFixed(0)} MB`;
      for (const [pid, p] of sampler.peak.perPid) {
        if (p.pv < 60 * 1048576) continue; // idle helper processes
        console.log(`  peak ${sampler.types.get(pid) || "?"} pid ${pid}: working set ${MB(p.ws)}, private ${MB(p.pv)}`);
      }
      console.log(`  peak sum over all Chrome processes: working set ${MB(sampler.peak.totalWs)}, private ${MB(sampler.peak.totalPrivate)}`);
    }
    await cdp.send("Target.closeTarget", { targetId });
  }
} finally {
  proc.kill();
  server.kill();
}
console.log(failed ? `\n${failed} case(s) failed` : "\nall cases passed");
process.exit(failed ? 1 : 0);
