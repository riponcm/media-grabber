// Unit tests for the detection/grouping engine (src/lib/engine-*.js).
// Run: node --test tests/

import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const E = require("../src/lib/engine-grouping.js");

const T0 = 1_700_000_000_000;
const MB = 1024 * 1024;

function req(url, extra = {}) {
  return { url, contentType: "video/mp4", contentLength: null, contentRange: null, statusCode: 200, ...extra };
}

// Realistic X-style master: per-quality video playlists plus separate audio groups.
const X_MASTER_URL = "https://video.example.com/amplify_video/123/pl/master.m3u8?tag=14&v=abc";
const X_MASTER = `#EXTM3U
#EXT-X-VERSION:6
#EXT-X-INDEPENDENT-SEGMENTS
#EXT-X-MEDIA:NAME="Audio",TYPE=AUDIO,GROUP-ID="audio-32000",AUTOSELECT=YES,URI="/amplify_video/123/pl/mp4a/32000/aud32.m3u8?container=cmaf"
#EXT-X-MEDIA:NAME="Audio",TYPE=AUDIO,GROUP-ID="audio-128000",AUTOSELECT=YES,URI="/amplify_video/123/pl/mp4a/128000/aud128.m3u8?container=cmaf"
#EXT-X-STREAM-INF:AVERAGE-BANDWIDTH=256000,BANDWIDTH=300000,RESOLUTION=480x270,CODECS="mp4a.40.2,avc1.4D401E",AUDIO="audio-32000"
/amplify_video/123/pl/avc1/480x270/b.m3u8?container=cmaf
#EXT-X-STREAM-INF:AVERAGE-BANDWIDTH=2048000,BANDWIDTH=2176000,RESOLUTION=1280x720,CODECS="mp4a.40.2,avc1.640020",AUDIO="audio-128000"
/amplify_video/123/pl/avc1/1280x720/a.m3u8?container=cmaf
#EXT-X-STREAM-INF:AVERAGE-BANDWIDTH=8000000,BANDWIDTH=10000000,RESOLUTION=1920x1080,CODECS="mp4a.40.2,avc1.640032",AUDIO="audio-128000"
/amplify_video/123/pl/avc1/1920x1080/c.m3u8?container=cmaf
`;

function xTab() {
  const tab = E.createTab("https://x.com/home", "Home / X", T0);
  const r = E.observeRequest(tab, req(X_MASTER_URL, { contentType: "application/x-mpegurl" }), T0);
  assert.equal(r.fetch, X_MASTER_URL, "unknown manifest should be fetched");
  assert.equal(E.applyManifest(tab, X_MASTER_URL, X_MASTER, T0 + 50), true);
  return tab;
}

// ---------------------------------------------------------------------------

test("token-insensitive key: volatile params and CDN edge host ignored", () => {
  const a = "https://video-lhr8-1.xx.fbcdn.net/o1/v/t2/f2/m69/AQabc.mp4?_nc_cat=1&_nc_sid=5e9851&oh=00_AAA&oe=65F0&efg=xyz&bytestart=0&byteend=1000";
  const b = "https://scontent-iad3-2.xx.fbcdn.net/o1/v/t2/f2/m69/AQabc.mp4?_nc_ht=x&oh=00_BBB&oe=6600&_nc_cat=7";
  assert.equal(E.canonicalKey(a), E.canonicalKey(b));

  const s1 = "https://bucket.s3.amazonaws.com/v/clip.mp4?X-Amz-Signature=aa&X-Amz-Date=1&X-Amz-Expires=60&id=7";
  const s2 = "https://bucket.s3.amazonaws.com/v/clip.mp4?id=7&X-Amz-Signature=bb&X-Amz-Date=2&X-Amz-Expires=60";
  assert.equal(E.canonicalKey(s1), E.canonicalKey(s2));

  const c1 = "https://cdn.example.com/v/clip.mp4?Expires=1&Signature=x&Key-Pair-Id=K";
  assert.equal(E.canonicalKey(c1), "cdn.example.com/v/clip.mp4");

  // Real identity params and paths still distinguish files.
  assert.notEqual(E.canonicalKey(s1), E.canonicalKey(s1.replace("id=7", "id=8")));
  assert.notEqual(E.canonicalKey(b), E.canonicalKey(b.replace("AQabc", "AQabd")));
});

test("token-insensitive dedupe keeps one source with the newest URL", () => {
  const tab = E.createTab("https://site.example/page", "Clip page", T0);
  const u1 = "https://cdn.example.com/media/clip.mp4?token=aaa&expires=1";
  const u2 = "https://cdn.example.com/media/clip.mp4?token=bbb&expires=2";
  E.observeRequest(tab, req(u1, { contentLength: 5 * MB }), T0);
  E.observeRequest(tab, req(u2, { contentLength: 5 * MB }), T0 + 1000);
  const vids = E.listVideos(tab);
  assert.equal(vids.length, 1);
  assert.equal(vids[0].sources.length, 1);
  assert.equal(vids[0].best.url, u2);
  assert.equal(vids[0].best.size, 5 * MB);
});

test("range collapse: mid-file chunks never create rows; 85% rule", () => {
  const tab = E.createTab("https://site.example/", "", T0);
  const url = "https://cdn.example.com/media/movie.mp4";
  // Chunk from the middle: not a file on its own.
  E.observeRequest(tab, req(url, { statusCode: 206, contentRange: "bytes 1000000-1999999/10000000" }), T0);
  // Starts at 0 but covers only 50%.
  E.observeRequest(tab, req(url, { statusCode: 206, contentRange: "bytes 0-4999999/10000000" }), T0 + 1);
  assert.equal(E.listVideos(tab).length, 0);

  // Starts at 0 and covers >= 85%: counts as the file, size from Content-Range.
  E.observeRequest(tab, req(url, { statusCode: 206, contentRange: "bytes 0-8999999/10000000" }), T0 + 2);
  let vids = E.listVideos(tab);
  assert.equal(vids.length, 1);
  assert.equal(vids[0].best.size, 10000000);

  // Later chunks fold into the same entry.
  E.observeRequest(tab, req(url + "?bytestart=9000000&byteend=9999999", { statusCode: 206, contentRange: "bytes 9000000-9999999/10000000" }), T0 + 3);
  vids = E.listVideos(tab);
  assert.equal(vids.length, 1);
  assert.equal(vids[0].sources.length, 1);
});

test("range collapse: Facebook bytestart chunks fold into the announced file", () => {
  const tab = E.createTab("https://www.facebook.com/watch", "Watch", T0);
  const base = "https://video-lhr8-1.xx.fbcdn.net/o1/v/t2/f2/m69/AQOvid720.mp4?_nc_cat=1&oh=00_A&oe=6600";
  for (let i = 0; i < 17; i++) {
    const start = i * 500000;
    const u = `${base}&bytestart=${start}&byteend=${start + 499999}&_nc_sid=${i}`;
    E.observeRequest(tab, req(u, { contentRange: `bytes ${start}-${start + 499999}/20000000` }), T0 + i);
  }
  assert.equal(E.listVideos(tab).length, 0, "chunks alone must not create rows");

  // Page data announces the full-file URL (different tokens): becomes one confirmed entry.
  E.observeAnnounced(tab, { url: base.replace("oh=00_A", "oh=00_Z"), kind: "file", type: "video/mp4", height: 720 }, T0 + 100);
  const vids = E.listVideos(tab);
  assert.equal(vids.length, 1);
  assert.equal(vids[0].sources.length, 1);
  assert.equal(vids[0].best.size, 20000000);
  assert.equal(vids[0].best.height, 720);
});

test("Facebook: efg asset id groups progressive and DASH files of one video", () => {
  const efg = (o) => encodeURIComponent(Buffer.from(JSON.stringify(o)).toString("base64"));
  const fb = (name, tag) =>
    `https://video-lhr8-1.xx.fbcdn.net/o1/v/t2/f2/m69/${name}.mp4?efg=${efg({ vencode_tag: tag, xpv_asset_id: 987654321, duration_s: 30 })}&_nc_ht=x&oh=00_A&oe=1`;
  const tab = E.createTab("https://www.facebook.com/watch/?v=1", "Video | Facebook", T0);
  E.observeAnnounced(tab, { url: fb("AQprog", "xpv_progressive.sd"), kind: "file", type: "video/mp4", hasAudio: true }, T0);
  E.observeAnnounced(tab, { url: fb("AQv720", "dash_h264_720p"), kind: "file", type: "video/mp4", height: 720, hasAudio: false, group: "mpd:/o1/v/t2/f2/m69/AQv720.mp4" }, T0);
  E.observeAnnounced(tab, { url: fb("AQaud", "dash_audio_aacp_64"), kind: "file", type: "audio/mp4", isAudio: true, group: "mpd:/o1/v/t2/f2/m69/AQv720.mp4" }, T0);
  // Playback fetches the 720p file in chunks on another edge host.
  E.observeRequest(tab, req(fb("AQv720", "dash_h264_720p").replace("video-lhr8-1", "scontent-iad3-2") + "&bytestart=0&byteend=99999", { contentRange: "bytes 0-99999/9000000" }), T0 + 500);
  const v = E.listVideos(tab);
  assert.equal(v.length, 1);
  assert.equal(v[0].duration, 30);
  assert.equal(v[0].best.height, 720);
  assert.equal(v[0].best.size, 9000000);
  assert.match(v[0].best.audioUrl, /AQaud/);
  assert.match(v[0].audio.url, /AQaud/);
  assert.equal(v[0].sources.length, 2);
});

test("unconfirmed announcements stay hidden until used", () => {
  const tab = E.createTab("https://x.com/home", "Home / X", T0);
  for (let i = 0; i < 30; i++) {
    E.observeAnnounced(tab, { url: `https://video.example.com/amplify_video/${1000000 + i}/vid/avc1/1280x720/f.mp4?tag=14`, kind: "file", hasAudio: true }, T0);
  }
  assert.equal(E.listVideos(tab).length, 0);
  // A segment of one of them plays: that one appears.
  E.observeRequest(tab, req("https://video.example.com/amplify_video/1000005/vid/avc1/0/3000/1280x720/s1.m4s", { contentType: "video/mp4" }), T0 + 10);
  const vids = E.listVideos(tab);
  assert.equal(vids.length, 1);
  assert.match(vids[0].best.url, /1000005/);
  assert.equal(vids[0].best.height, 720);
});

test("segment folding: segments never listed, they mark the parent active", () => {
  const tab = xTab();
  const vid = E.listVideos(tab)[0];
  const before = vid.lastActive;
  for (const seg of [
    "https://video.example.com/amplify_video/123/vid/avc1/0/3000/1280x720/x1.m4s",
    "https://video.example.com/amplify_video/123/vid/avc1/0/0/1280x720/init.mp4",
    "https://video.example.com/amplify_video/123/aud/mp4a/0/3000/128000/y1.m4s",
  ]) {
    E.observeRequest(tab, req(seg, { contentLength: 400000 }), T0 + 5000);
  }
  const vids = E.listVideos(tab);
  assert.equal(vids.length, 1);
  assert.ok(vids[0].lastActive > before);
  assert.ok(vids[0].sources.every((s) => !/\.m4s|init\.mp4/.test(s.url)));

  // Generic site without a media id: matched by shared directory prefix.
  const g = E.createTab("https://tv.example/", "", T0);
  const master = "https://cdn.tv.example/hls/show42/master.m3u8";
  E.observeRequest(g, req(master, { contentType: "application/vnd.apple.mpegurl" }), T0);
  E.applyManifest(g, master, "#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=800000,RESOLUTION=1280x720\n720p/index.m3u8\n", T0);
  E.observeRequest(g, req("https://cdn.tv.example/hls/show42/720p/seg_00001.ts", { contentType: "video/mp2t" }), T0 + 9000);
  const gv = E.listVideos(g);
  assert.equal(gv.length, 1);
  assert.equal(gv[0].lastActive, T0 + 9000);
  assert.equal(gv[0].sources.length, 1);
  assert.match(gv[0].best.url, /720p\/index\.m3u8$/);
});

test("master + children: one video, children observed later fold in", () => {
  const tab = xTab();
  // The player then fetches child playlists (with different tokens).
  E.observeRequest(tab, req("https://video.example.com/amplify_video/123/pl/avc1/1280x720/a.m3u8?container=cmaf&x-amz-date=1", { contentType: "application/x-mpegurl" }), T0 + 200);
  E.observeRequest(tab, req("https://video.example.com/amplify_video/123/pl/mp4a/128000/aud128.m3u8?container=cmaf", { contentType: "audio/mpegurl" }), T0 + 210);

  const vids = E.listVideos(tab);
  assert.equal(vids.length, 1);
  const v = vids[0];
  assert.equal(v.sources.length, 3, "three video variants, master hidden");
  assert.deepEqual(v.sources.map((s) => s.height), [1080, 720, 270]);
  assert.equal(v.best.kind, "hls");
  assert.equal(v.best.hasAudio, false);
  assert.match(v.best.audioUrl, /mp4a\/128000\/aud128\.m3u8/);
  assert.match(v.sources[2].audioUrl, /mp4a\/32000\/aud32\.m3u8/);
  assert.ok(v.audio && /aud128/.test(v.audio.url), "best audio rendition chosen");
  assert.equal(v.title, "Home / X");

  // The master's URL is what the saver gets (it pairs variant + audio itself).
  const plan = E.planDownload(tab, "video");
  assert.equal(plan.action, "saver");
  assert.equal(plan.params.mode, "video");
  assert.match(plan.params.url, /pl\/master\.m3u8/);
  const aplan = E.planDownload(tab, "audio");
  assert.equal(aplan.params.mode, "audio");
  assert.match(aplan.params.url, /aud128/);

  // A second video on the same host stays separate.
  E.observeRequest(tab, req("https://video.example.com/amplify_video/456/pl/master.m3u8", { contentType: "application/x-mpegurl" }), T0 + 300);
  assert.equal(E.listVideos(tab).length, 2);
});

test("child playlist seen before its master is merged when the master parses", () => {
  const tab = E.createTab("https://site.example/", "", T0);
  const child = "https://cdn.site.example/v/720/index.m3u8";
  const master = "https://cdn.site.example/v/master.m3u8";
  E.observeRequest(tab, req(child, { contentType: "application/x-mpegurl" }), T0);
  E.observeRequest(tab, req(master, { contentType: "application/x-mpegurl" }), T0 + 1);
  assert.equal(E.listVideos(tab).length, 2);
  E.applyManifest(tab, master, "#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1,RESOLUTION=1280x720,CODECS=\"avc1.4d401f,mp4a.40.2\"\n720/index.m3u8\n#EXT-X-STREAM-INF:BANDWIDTH=2,RESOLUTION=1920x1080\n1080/index.m3u8\n", T0 + 2);
  const vids = E.listVideos(tab);
  assert.equal(vids.length, 1);
  assert.deepEqual(vids[0].sources.map((s) => s.height), [1080, 720]);
  assert.equal(vids[0].sources[1].hasAudio, true, "muxed audio from CODECS");
});

test("X API mp4 variants join the HLS video and win as single files", () => {
  const tab = xTab();
  for (const [res, h] of [["640x360", 360], ["1280x720", 720], ["1920x1080", 1080]]) {
    E.observeAnnounced(tab, { url: `https://video.example.com/amplify_video/123/vid/avc1/${res}/f${h}.mp4?tag=14`, kind: "file", type: "video/mp4", hasAudio: true }, T0 + 100);
  }
  const vids = E.listVideos(tab);
  assert.equal(vids.length, 1);
  const v = vids[0];
  assert.equal(v.best.kind, "file");
  assert.equal(v.best.height, 1080);
  assert.equal(v.best.hasAudio, true);
  assert.equal(v.sources[1].kind, "hls", "equal height: file before hls");
  const plan = E.planDownload(tab, "video");
  assert.equal(plan.action, "download");
  assert.match(plan.url, /f1080\.mp4/);
  assert.equal(plan.filename, "Home X.mp4");
});

test("best-source selection order", () => {
  const tab = E.createTab("https://site.example/", "Clips", T0);
  const grp = "mpd:demo";
  const ann = (url, extra) => E.observeAnnounced(tab, { url, kind: "file", group: grp, confirmed: true, ...extra }, T0);
  ann("https://cdn.site.example/a/v1080.mp4", { height: 1080, hasAudio: false, type: "video/mp4" });
  ann("https://cdn.site.example/a/p1080.mp4", { height: 1080, hasAudio: true, type: "video/mp4" });
  ann("https://cdn.site.example/a/v720.mp4", { height: 720, hasAudio: false, type: "video/mp4" });
  ann("https://cdn.site.example/a/aud.m4a", { type: "audio/mp4", isAudio: true });
  const v = E.listVideos(tab);
  assert.equal(v.length, 1);
  const s = v[0].sources;
  assert.equal(s[0].url, "https://cdn.site.example/a/p1080.mp4", "same height: single file with audio first");
  assert.equal(s[1].url, "https://cdn.site.example/a/v1080.mp4");
  assert.equal(s[1].audioUrl, "https://cdn.site.example/a/aud.m4a", "video-only file gets the audio to merge");
  assert.equal(s[2].height, 720);
  assert.equal(v[0].audio.url, "https://cdn.site.example/a/aud.m4a");

  // Without the progressive file, the best is a merge of video + audio.
  const tab2 = E.createTab("https://site.example/", "My: clip?", T0);
  E.observeAnnounced(tab2, { url: "https://cdn.site.example/b/v1080.mp4", group: "g", confirmed: true, height: 1080, hasAudio: false }, T0);
  E.observeAnnounced(tab2, { url: "https://cdn.site.example/b/aud.m4a", group: "g", confirmed: true, isAudio: true, type: "audio/mp4" }, T0);
  const plan = E.planDownload(tab2, "video");
  assert.deepEqual(plan, {
    action: "saver",
    params: { video: "https://cdn.site.example/b/v1080.mp4", audio: "https://cdn.site.example/b/aud.m4a", name: "My clip" },
  });
  // Audio that is not MP3 is converted to MP3 in the saver page.
  const ap = E.planDownload(tab2, "audio");
  assert.deepEqual(ap, { action: "saver", params: { file: "https://cdn.site.example/b/aud.m4a", name: "My clip", format: "mp3" } });
});

test("audio only: MP3 files are downloaded as they are", () => {
  const tab = E.createTab("https://music.example/", "Song", T0);
  E.observeRequest(tab, req("https://cdn.music.example/s/track.mp3", { contentType: "audio/mpeg", contentLength: 4e6 }), T0);
  const ap = E.planDownload(tab, "audio");
  assert.equal(ap.action, "download");
  assert.equal(ap.filename, "Song.mp3");
});

test("error pages and non-media answers at media addresses are ignored", () => {
  const tab = E.createTab("https://music.example/", "Song", T0);
  E.observeRequest(tab, req("https://music.example/api/clip.webm", { contentType: "text/html", contentLength: 9e5, statusCode: 404 }), T0);
  E.observeRequest(tab, req("https://music.example/api/info.mp4", { contentType: "application/json", contentLength: 9e5 }), T0);
  assert.equal(E.listVideos(tab).length, 0);
});

test("a page sound later measured as tiny is dropped", () => {
  const tab = E.createTab("https://music.example/", "Song", T0);
  E.observeAnnounced(tab, { url: "https://cdn.music.example/ui/click.mp3", kind: "file", confirmed: true }, T0);
  E.observeRequest(tab, req("https://cdn.music.example/ui/click.mp3", { contentType: "audio/mpeg", contentLength: 4844 }), T0 + 100);
  assert.equal(E.listVideos(tab).length, 0);
});

test("unplayed page elements stay hidden until used", () => {
  const tab = E.createTab("https://music.example/", "Song", T0);
  E.observeAnnounced(tab, { url: "https://cdn.music.example/ui/click.mp3", kind: "file", confirmed: false }, T0);
  assert.equal(E.listVideos(tab).length, 0);
  E.observeAnnounced(tab, { url: "https://cdn.music.example/ui/click.mp3", kind: "file", confirmed: true }, T0 + 1000);
  assert.equal(E.listVideos(tab).length, 1);
});

test("DASH manifest: BaseURL representations become one video with merge audio", () => {
  const tab = E.createTab("https://site.example/", "", T0);
  const mpd = "https://cdn.site.example/d/manifest.mpd";
  E.observeRequest(tab, req(mpd, { contentType: "application/dash+xml" }), T0);
  E.applyManifest(
    tab,
    mpd,
    `<?xml version="1.0"?><MPD mediaPresentationDuration="PT1M3.5S"><Period>
     <AdaptationSet mimeType="video/mp4">
      <Representation id="1" bandwidth="500000" height="480" width="854"><BaseURL>v480.mp4?a=1&amp;b=2</BaseURL></Representation>
      <Representation id="2" bandwidth="2000000" height="1080" width="1920"><BaseURL>v1080.mp4</BaseURL></Representation>
     </AdaptationSet>
     <AdaptationSet mimeType="audio/mp4"><Representation id="3" bandwidth="128000"><BaseURL>a128.mp4</BaseURL></Representation></AdaptationSet>
    </Period></MPD>`,
    T0
  );
  const v = E.listVideos(tab);
  assert.equal(v.length, 1);
  assert.equal(v[0].duration, 63.5);
  assert.deepEqual(v[0].sources.map((s) => s.height), [1080, 480]);
  assert.equal(v[0].sources[1].url, "https://cdn.site.example/d/v480.mp4?a=1&b=2");
  assert.equal(v[0].best.audioUrl, "https://cdn.site.example/d/a128.mp4");
});

test("captures: attach when unambiguous, otherwise partial and last; tiny hidden", () => {
  const tab = xTab(); // master first seen at T0
  // First MSE buffer 2 s after the manifest, only candidate: attaches.
  E.observeCapture(tab, { streamId: "mse_v", group: "grp_1", mimeType: 'video/mp4; codecs="avc1"', totalBytes: 3 * MB }, T0 + 2000);
  E.observeCapture(tab, { streamId: "mse_a", group: "grp_1", mimeType: 'audio/mp4; codecs="mp4a"', totalBytes: MB, isAudioOnly: true }, T0 + 2001);
  let vids = E.listVideos(tab);
  assert.equal(vids.length, 1);
  const cap = vids[0].sources[vids[0].sources.length - 1];
  assert.equal(cap.kind, "capture", "capture ranks after every other source");
  assert.equal(cap.streamId, "mse_v");
  assert.equal(cap.size, 4 * MB);
  assert.equal(cap.hasAudio, true);
  assert.equal(vids[0].partial, false);
  assert.notEqual(vids[0].best.kind, "capture");

  // Two manifests in the window: ambiguous, so the capture is its own video.
  const t = T0 + 60000;
  E.observeRequest(tab, req("https://video.example.com/amplify_video/777/pl/m.m3u8", { contentType: "application/x-mpegurl" }), t);
  E.observeRequest(tab, req("https://video.example.com/amplify_video/888/pl/m.m3u8", { contentType: "application/x-mpegurl" }), t + 100);
  E.observeCapture(tab, { streamId: "mse_x", group: "grp_2", mimeType: "video/mp4", totalBytes: 5 * MB }, t + 1000);
  // Tiny preview capture: hidden.
  E.observeCapture(tab, { streamId: "mse_tiny", group: "grp_3", mimeType: "video/mp4", totalBytes: 200 * 1024 }, t + 90000);
  vids = E.listVideos(tab);
  assert.equal(vids.length, 4, "x123, 777, 888, capture-only grp_2");
  const last = vids[vids.length - 1];
  assert.equal(last.partial, true);
  assert.equal(last.best.kind, "capture");
  assert.equal(last.best.streamId, "mse_x");
  // grp_2's capture is newer than video 777's manifest, yet it sorts after it.
  assert.ok(last.lastActive > vids[1].lastActive);
  assert.ok(!vids.slice(0, 3).some((v) => v.partial));
});

test("capture-only active video still plans an MSE export", () => {
  const tab = E.createTab("https://site.example/", "", T0);
  E.observeCapture(tab, { streamId: "mse_1", group: "g1", mimeType: "video/webm", totalBytes: 2 * MB }, T0);
  const v = E.listVideos(tab);
  assert.equal(v.length, 1);
  assert.equal(v[0].active, true);
  assert.equal(v[0].best.type, "video/webm");
  // The name lets the page save the merged capture under the video's title.
  assert.deepEqual(E.planDownload(tab, "video"), { action: "capture", streamId: "mse_1", name: "site.example" });
});

test("element report attaches poster/duration and marks play activity", () => {
  const tab = E.createTab("https://site.example/", "", T0);
  E.observeCapture(tab, { streamId: "mse_1", group: "g1", mimeType: "video/mp4", totalBytes: 2 * MB }, T0);
  const ok = E.observeElement(tab, { elementId: "e1", currentSrc: "blob:https://site.example/1", poster: "https://img.site.example/p.jpg", duration: 42.04, videoHeight: 720, time: T0 + 1500, event: "loadedmetadata" }, T0 + 1500);
  assert.equal(ok, true);
  let v = E.listVideos(tab)[0];
  assert.equal(v.thumbnail, "https://img.site.example/p.jpg");
  assert.equal(v.duration, 42);
  assert.equal(v.best.height, 720);
  // Later play on the same element uses the remembered mapping despite no time match.
  E.observeElement(tab, { elementId: "e1", currentSrc: "blob:https://site.example/1", time: T0 + 60000, event: "play" }, T0 + 60000);
  v = E.listVideos(tab)[0];
  assert.equal(v.lastActive, T0 + 60000);
});

test("a blocked page records nothing", () => {
  // The host block list ships empty; a tab flagged as blocked must still stay silent.
  const tab = E.createTab("https://site.example/", "", T0);
  tab.blocked = true;
  E.observeRequest(tab, req("https://cdn.example.com/a.mp4", { contentLength: 5 * MB }), T0);
  assert.equal(E.listVideos(tab).length, 0);
  assert.equal(E.isBlockedUrl("https://site.example/"), false);
});

test("SPA route change keeps only recently active videos", () => {
  const tab = E.createTab("https://site.example/a", "", T0);
  E.observeRequest(tab, req("https://cdn.site.example/old.mp4", { contentLength: 5 * MB }), T0);
  E.observeRequest(tab, req("https://cdn.site.example/new.mp4", { contentLength: 5 * MB }), T0 + 25000);
  assert.equal(E.onHistoryChange(tab, "https://site.example/a?tab=2", T0 + 30000), false, "query-only change keeps all");
  assert.equal(E.listVideos(tab).length, 2);
  assert.equal(E.onHistoryChange(tab, "https://site.example/b", T0 + 30000), true);
  const v = E.listVideos(tab);
  assert.equal(v.length, 1);
  assert.match(v[0].best.url, /new\.mp4/);
  // Index was rebuilt: the old file reappears as a fresh entry when seen again.
  E.observeRequest(tab, req("https://cdn.site.example/old.mp4", { contentLength: 5 * MB }), T0 + 31000);
  assert.equal(E.listVideos(tab).length, 2);
});

test("state survives a JSON round trip (storage.session)", () => {
  const tab = xTab();
  const restored = JSON.parse(JSON.stringify(tab));
  E.observeRequest(restored, req("https://video.example.com/amplify_video/123/pl/avc1/1280x720/a.m3u8?container=cmaf", { contentType: "application/x-mpegurl" }), T0 + 999);
  assert.equal(E.listVideos(restored).length, 1);
});

test("small whole files are ignored; parsers handle edge cases", () => {
  const tab = E.createTab("https://site.example/", "", T0);
  E.observeRequest(tab, req("https://cdn.site.example/preview.mp4", { contentLength: 50 * 1024 }), T0);
  assert.equal(E.listVideos(tab).length, 0);
  assert.deepEqual(E.parseContentRange("bytes 0-99/*"), { start: 0, end: 99, total: null });
  assert.equal(E.heightFromUrl("https://v.example.com/a/vid/avc1/1920x1080/x.mp4"), 1080);
  assert.equal(E.heightFromUrl("https://v.example.com/a/clip_720p.mp4"), 720);
  assert.equal(E.mediaIdOf("https://video.example.com/ext_tw_video/1234567890/pu/x.m3u8"), "video.example.com|1234567890");
  assert.equal(E.mediaIdOf("https://video.example.com/amplify_video/123/pl/x.m3u8"), "video.example.com|amplify_video/123");
  assert.equal(E.mediaIdOf("https://cdn.example.com/videos/clip.mp4"), null);
  assert.equal(E.isSegmentUrl("https://a.example/x/seg-12.mp4", ""), true);
  assert.equal(E.isSegmentUrl("https://a.example/x/movie.mp4", "video/mp4"), false);
});
