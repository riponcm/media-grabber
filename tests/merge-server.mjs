// Test server for the stream saver page (not shipped in the extension).
//
// Two origins, so the page fetches media cross-origin like it does in real use:
//   page origin    http://127.0.0.1:<pagePort>/     serves the repository (src/...)
//                  POST /__capture?case=&name=      stores a file the page "downloaded"
//   media origin   http://127.0.0.1:<mediaPort>/    serves the fixture directory with CORS
//                  /flaky/<path>   fails the first request for each path with 503
//                                  (exercises the one-retry logic)
//                  GET /__stats    highest number of concurrent media requests seen
//                  /slow/<path>    answers every request after 400 ms (for cancel tests)
//
// HTML from the page origin is sent with the default Manifest V3 extension-page CSP,
// so a library that needs eval or blob: workers would fail here as it would in the
// extension.
//
// Usage: node tests/merge-server.mjs <fixturesDir> <captureDir> [pagePort] [mediaPort]

import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const [fixturesDir, captureDir, pagePortArg, mediaPortArg] = process.argv.slice(2);
if (!fixturesDir || !captureDir) {
  console.error("usage: node tests/merge-server.mjs <fixturesDir> <captureDir> [pagePort] [mediaPort]");
  process.exit(2);
}
const pagePort = Number(pagePortArg) || 8571;
const mediaPort = Number(mediaPortArg) || 8572;
const MV3_CSP = "script-src 'self' 'wasm-unsafe-eval'; object-src 'self';";

const TYPES = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".m3u8": "application/vnd.apple.mpegurl",
  ".ts": "video/mp2t",
  ".m4s": "video/iso.segment",
  ".mp4": "video/mp4",
  ".m4a": "audio/mp4",
  ".txt": "text/plain",
};

function serveFile(root, urlPath, res, extraHeaders = {}) {
  const file = path.resolve(root, "." + decodeURIComponent(urlPath));
  if (!file.startsWith(path.resolve(root))) {
    res.writeHead(403).end();
    return;
  }
  fs.stat(file, (err, st) => {
    if (err || !st.isFile()) {
      res.writeHead(404, extraHeaders).end("not found");
      return;
    }
    res.writeHead(200, {
      "Content-Type": TYPES[path.extname(file).toLowerCase()] || "application/octet-stream",
      "Content-Length": st.size,
      "Cache-Control": "no-store",
      ...extraHeaders,
    });
    fs.createReadStream(file).pipe(res);
  });
}

fs.mkdirSync(captureDir, { recursive: true });

http
  .createServer((req, res) => {
    const u = new URL(req.url, `http://127.0.0.1:${pagePort}`);
    if (req.method === "POST" && u.pathname === "/__capture") {
      const caseId = (u.searchParams.get("case") || "unknown").replace(/[^\w.-]/g, "_");
      const name = path.basename(u.searchParams.get("name") || "out.bin");
      const dir = path.join(captureDir, caseId);
      fs.mkdirSync(dir, { recursive: true });
      const out = fs.createWriteStream(path.join(dir, name));
      req.pipe(out);
      out.on("finish", () => res.writeHead(204).end());
      out.on("error", () => res.writeHead(500).end());
      return;
    }
    const extra = u.pathname.endsWith(".html") ? { "Content-Security-Policy": MV3_CSP } : {};
    serveFile(repoRoot, u.pathname, res, extra);
  })
  .listen(pagePort, "127.0.0.1", () => console.log(`page origin  http://127.0.0.1:${pagePort}/`));

const flakySeen = new Set();
// Highest number of media requests in flight at once since the last /__stats call.
let inFlight = 0;
let maxInFlight = 0;
http
  .createServer((req, res) => {
    const origin = req.headers.origin;
    // The page fetches with credentials: "include", so CORS must echo the origin.
    const cors = origin
      ? { "Access-Control-Allow-Origin": origin, "Access-Control-Allow-Credentials": "true", Vary: "Origin" }
      : {};
    if (req.method === "OPTIONS") {
      res.writeHead(204, { ...cors, "Access-Control-Allow-Headers": "*" }).end();
      return;
    }
    let p = new URL(req.url, "http://x").pathname;
    if (p === "/__stats") {
      res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ maxInFlight }));
      maxInFlight = 0;
      return;
    }
    inFlight++;
    maxInFlight = Math.max(maxInFlight, inFlight);
    res.on("close", () => inFlight--);
    if (p.startsWith("/slow/")) {
      // Delay every response so a test can cancel mid-download.
      const rest = p.slice("/slow".length);
      setTimeout(() => serveFile(fixturesDir, rest, res, cors), 400);
      return;
    }
    if (p.startsWith("/flaky/")) {
      p = p.slice("/flaky".length);
      if (!flakySeen.has(p)) {
        flakySeen.add(p);
        res.writeHead(503, cors).end("try again");
        return;
      }
    }
    serveFile(fixturesDir, p, res, cors);
  })
  .listen(mediaPort, "127.0.0.1", () => console.log(`media origin http://127.0.0.1:${mediaPort}/`));
