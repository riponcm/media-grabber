// Renders tests/store-shots/shot.html?n=1..5 to PNG at 1280x800 (not shipped).
// Usage: node tests/store-shots/render.mjs <outDir>  (spawn, not spawnSync: the page server must keep running)
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const out = path.resolve(process.argv[2] || path.join(repo, "tests", "shots", "store"));
fs.mkdirSync(out, { recursive: true });
const TYPES = { ".html": "text/html", ".js": "text/javascript", ".mjs": "text/javascript", ".css": "text/css", ".svg": "image/svg+xml", ".png": "image/png" };
const server = http.createServer((req, res) => {
  const file = path.join(repo, decodeURIComponent(new URL(req.url, "http://x").pathname));
  if (!file.startsWith(repo) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) return res.writeHead(404).end();
  res.writeHead(200, { "Content-Type": TYPES[path.extname(file)] || "application/octet-stream" });
  fs.createReadStream(file).pipe(res);
});
await new Promise((r) => server.listen(8597, "127.0.0.1", r));
const chrome = process.env.CHROME || "C:/Program Files/Google/Chrome/Application/chrome.exe";
const shoot = (url, file, w, h) => new Promise((resolve) => {
  spawn(chrome, ["--headless=new", "--disable-gpu", "--hide-scrollbars", "--force-device-scale-factor=1", `--window-size=${w},${h}`,
    "--virtual-time-budget=5000", `--screenshot=${file}`, url], { stdio: "ignore" }).on("exit", resolve);
});
// Promo tiles: marquee 1400x560, small 440x280.
for (const [size, w, h] of [["marquee", 1400, 560], ["small", 440, 280]]) {
  const file = path.join(out, `promo-${size}.png`);
  await shoot(`http://127.0.0.1:8597/tests/store-shots/promo.html?size=${size}`, file, w, h);
  console.log(size, fs.existsSync(file) ? fs.statSync(file).size : "missing");
}
for (const n of [1, 2, 3, 4, 5]) {
  const file = path.join(out, `store-${n}.png`);
  const r = await new Promise((resolve) => {
    const p = spawn(chrome, ["--headless=new", "--disable-gpu", "--hide-scrollbars", "--force-device-scale-factor=1", "--window-size=1280,800",
      "--virtual-time-budget=5000", `--screenshot=${file}`, `http://127.0.0.1:8597/tests/store-shots/shot.html?n=${n}`], { stdio: "ignore" });
    p.on("exit", resolve);
  });
  console.log(n, r, fs.existsSync(file) ? fs.statSync(file).size : "missing");
}
server.close();
