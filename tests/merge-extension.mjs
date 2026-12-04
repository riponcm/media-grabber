// Smoke test of the saver page running as a real extension page (not shipped).
//
// Copies manifest.json, src/ and icons/ into a temporary folder, loads that copy as
// an unpacked extension through the DevTools protocol (Extensions.loadUnpacked,
// which needs --remote-debugging-pipe and --enable-unsafe-extension-debugging),
// opens chrome-extension://<id>/src/stream-download.html for an HLS stream with a
// separate audio rendition, lets Chrome download the result, and checks it with
// ffprobe/ffmpeg.
//
// Usage: node tests/merge-extension.mjs <fixturesDir> <outDir>
// Requires tests/merge-server.mjs fixtures (see merge-run.mjs) and ffprobe/ffmpeg on PATH.

import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const [fixturesDir, outDir] = process.argv.slice(2);
if (!fixturesDir || !outDir) {
  console.error("usage: node tests/merge-extension.mjs <fixturesDir> <outDir>");
  process.exit(2);
}
const CHROME = process.env.CHROME || "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Snapshot of the extension, so concurrent edits elsewhere in the tree do not matter.
const ext = fs.mkdtempSync(path.join(os.tmpdir(), "mg-merge-ext-"));
for (const p of ["manifest.json", "src", "icons"]) fs.cpSync(path.join(repo, p), path.join(ext, p), { recursive: true });

fs.rmSync(outDir, { recursive: true, force: true });
fs.mkdirSync(outDir, { recursive: true });

const server = spawn(process.execPath, [path.join(repo, "tests", "merge-server.mjs"), fixturesDir, path.join(outDir, "_captures")], { stdio: "inherit" });
await sleep(700);

const profile = fs.mkdtempSync(path.join(os.tmpdir(), "mg-merge-chrome-"));
const chrome = spawn(CHROME, [
  "--headless=new", "--remote-debugging-pipe", "--enable-unsafe-extension-debugging",
  `--user-data-dir=${profile}`, "--no-first-run", "--no-default-browser-check", "about:blank",
], { stdio: ["ignore", "ignore", "ignore", "pipe", "pipe"] });

// DevTools over the pipe: fd 3 is Chrome's input, fd 4 its output; messages end in \0.
const toChrome = chrome.stdio[3];
const fromChrome = chrome.stdio[4];
let id = 0;
const waiting = new Map();
const events = [];
let pending = "";
fromChrome.on("data", (d) => {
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
  const n = ++id;
  toChrome.write(JSON.stringify({ id: n, method, params, sessionId }) + "\0");
  return new Promise((resolve, reject) => waiting.set(n, { resolve, reject }));
};

let ok = false;
try {
  const { id: extId } = await send("Extensions.loadUnpacked", { path: ext });
  console.log(`loaded extension ${extId}`);
  await send("Browser.setDownloadBehavior", { behavior: "allow", downloadPath: outDir, eventsEnabled: true });

  const q = new URLSearchParams({ url: "http://127.0.0.1:8572/a/master.m3u8", name: "extA" });
  const { targetId } = await send("Target.createTarget", { url: `chrome-extension://${extId}/src/stream-download.html?${q}` });
  const { sessionId } = await send("Target.attachToTarget", { targetId, flatten: true });
  await send("Runtime.enable", {}, sessionId);
  await send("Log.enable", {}, sessionId);

  let status = "";
  for (let t = 0; t < 600; t++) {
    await sleep(200);
    const r = await send("Runtime.evaluate", {
      expression: `document.getElementById("status")?.textContent + " | " + document.getElementById("detail")?.textContent`,
      returnByValue: true,
    }, sessionId);
    status = r.result.value;
    const done = events.some((e) => e.method === "Browser.downloadProgress" && e.params.state === "completed");
    if (done || /^(Failed|Cancelled|Saved video and audio as two)/.test(status)) break;
  }
  await sleep(500);
  console.log(`page: ${status}`);

  const errors = events
    .filter((e) => e.sessionId === sessionId)
    .filter((e) => (e.method === "Log.entryAdded" && e.params.entry.level === "error") ||
      (e.method === "Runtime.consoleAPICalled" && e.params.type === "error") || e.method === "Runtime.exceptionThrown")
    .map((e) => JSON.stringify(e.params).slice(0, 300));
  for (const e of errors) console.log(`page error: ${e}`);

  const file = path.join(outDir, "extA.mp4");
  if (fs.existsSync(file)) {
    const probe = spawnSync("ffprobe", ["-v", "error", "-show_entries", "stream=codec_type,codec_name,height,duration:format=duration", "-of", "compact", file], { encoding: "utf8" });
    const decode = spawnSync("ffmpeg", ["-v", "error", "-i", file, "-f", "null", "-"], { encoding: "utf8" });
    console.log(probe.stdout.trim());
    console.log(`ffmpeg decode: ${decode.stderr.trim() ? decode.stderr.trim().slice(0, 300) : "clean"}`);
    const dur = Number(/format\|duration=([\d.]+)/.exec(probe.stdout)?.[1]);
    ok = /codec_type=video/.test(probe.stdout) && /codec_type=audio/.test(probe.stdout) &&
      Math.abs(dur - 20) <= 0.5 && !decode.stderr.trim() && errors.length === 0;
  } else {
    console.log(`no file saved; folder has: ${fs.readdirSync(outDir).join(", ")}`);
  }
} catch (err) {
  console.log(`error: ${err.message}`);
} finally {
  chrome.kill();
  server.kill();
}
console.log(ok ? "PASS extension page" : "FAIL extension page");
process.exit(ok ? 0 : 1);
