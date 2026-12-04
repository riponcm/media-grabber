/**
 * Media Grabber - detection engine: URL identity, classification, manifest parsing.
 *
 * Pure functions only (no chrome.* calls) so they run in the service worker via
 * importScripts and in Node for unit tests.
 */

(function (root) {
  const E = {};

  // ---------------------------------------------------------------------------
  // Hosts the engine ignores entirely. Empty by default; add a host pattern here
  // to switch detection off for a site.
  // ---------------------------------------------------------------------------

  const BLOCKED_HOST_RE = null; // e.g. /(^|\.)(example\.com)$/i

  E.isBlockedUrl = function (url) {
    if (!url || typeof url !== "string") return false;
    try {
      return Boolean(BLOCKED_HOST_RE) && BLOCKED_HOST_RE.test(new URL(url).hostname);
    } catch {
      return false;
    }
  };

  // ---------------------------------------------------------------------------
  // Classification
  // ---------------------------------------------------------------------------

  const FILE_EXT_RE = /\.(mp3|m4a|aac|ogg|oga|opus|wav|flac|weba|mp4|m4v|webm|mov|mkv|avi|flv|3gp)$/i;
  const AUDIO_EXT_RE = /\.(mp3|m4a|aac|ogg|oga|opus|wav|flac|weba)$/i;
  const IMAGE_EXT_RE = /\.(jpe?g|png|gif|webp|svg|ico|bmp|avif|heic)$/i;

  function parse(url) {
    try {
      return new URL(url);
    } catch {
      return null;
    }
  }

  function pathOf(url) {
    const u = parse(url);
    return u ? u.pathname : String(url || "").split(/[?#]/)[0];
  }

  /** "hls" | "dash" | "file" | null for a URL + optional Content-Type. */
  E.classify = function (url, contentType) {
    const ct = String(contentType || "").toLowerCase();
    const path = pathOf(url);
    if (/\.m3u8$/i.test(path) || ct.includes("mpegurl")) return "hls";
    if (/\.mpd$/i.test(path) || ct.includes("dash+xml")) return "dash";
    if (FILE_EXT_RE.test(path) || ct.startsWith("audio/") || ct.startsWith("video/")) return "file";
    return null;
  };

  /** True for audio-only media (by type first, then by path hints). */
  E.isAudioOnly = function (url, contentType) {
    const ct = String(contentType || "").toLowerCase().split(";")[0].trim();
    if (ct.startsWith("audio/")) return true;
    if (ct.startsWith("video/")) return false;
    const path = pathOf(url);
    if (AUDIO_EXT_RE.test(path)) return true;
    // Adaptive renditions often live under an audio-codec directory (X: /mp4a/128000/).
    return /\/(mp4a|aud|audio)(\/|[_-])/i.test(path);
  };

  E.isImageUrl = function (url) {
    const path = pathOf(url);
    if (IMAGE_EXT_RE.test(path)) return true;
    // Facebook image-size path patterns like /p320x320/ or /s720x720/
    return /fbcdn\.net\//.test(url) && /\/[ps]\d{2,4}x\d{2,4}\//i.test(url);
  };

  /**
   * HLS/DASH segments, init segments and chunked endpoints. These are pieces of
   * a stream, never a downloadable file; they only signal playback activity.
   */
  E.isSegmentUrl = function (url, contentType) {
    const ct = String(contentType || "").toLowerCase();
    if (ct.includes("segment") || ct.includes("mp2t")) return true;
    const path = pathOf(url);
    return (
      /\.(ts|m4s|m4f|cmfv|cmfa)$/i.test(path) ||
      /\/videoplayback\b/i.test(path) ||
      /[/_-](seg|segment|chunk|frag|fragment)[-_/.]?\d/i.test(path) ||
      /(^|[/_-])init([-_.][^/]*)?\.(mp4|m4s|m4a|m4v)$/i.test(path)
    );
  };

  // ---------------------------------------------------------------------------
  // Byte ranges
  // ---------------------------------------------------------------------------

  // Facebook fetches one .mp4 in chunks via bytestart/byteend query params; the
  // canonical full-file URL is what remains after stripping them.
  E.RANGE_PARAMS = ["bytestart", "byteend", "range", "rn", "rbuf"];

  /** Strip range params. Returns {url, wasRanged, start, end} (start/end from params). */
  E.stripRange = function (url) {
    const u = parse(url);
    if (!u) return { url, wasRanged: false, start: null, end: null };
    let wasRanged = false;
    let start = null;
    let end = null;
    for (const [k, v] of [...u.searchParams]) {
      const lk = k.toLowerCase();
      if (!E.RANGE_PARAMS.includes(lk)) continue;
      wasRanged = true;
      if (lk === "bytestart") start = toInt(v);
      else if (lk === "byteend") end = toInt(v);
      else if (lk === "range") {
        const m = /^(\d+)-(\d*)$/.exec(v);
        if (m) {
          start = toInt(m[1]);
          end = m[2] ? toInt(m[2]) : null;
        }
      }
      u.searchParams.delete(k);
    }
    return { url: u.toString(), wasRanged, start, end };
  };

  function toInt(v) {
    const n = parseInt(v, 10);
    return Number.isFinite(n) ? n : null;
  }

  /** "bytes 0-1023/4096" -> {start:0, end:1023, total:4096}; total null for "*". */
  E.parseContentRange = function (value) {
    const m = /bytes\s+(\d+)-(\d+)\/(\d+|\*)/i.exec(String(value || ""));
    if (!m) return null;
    return { start: +m[1], end: +m[2], total: m[3] === "*" ? null : +m[3] };
  };

  // ---------------------------------------------------------------------------
  // Token-insensitive identity
  // ---------------------------------------------------------------------------

  // Query params that change per request/session without changing the content.
  const VOLATILE_PARAMS = new Set([
    "oh", "oe", "efg", "ccb", "edm", "vs", "dl",
    "sig", "signature", "sign", "token", "access_token", "auth", "auth_token", "authorization",
    "hdnts", "hdnea", "__gda__", "hmac", "hash", "h", "jwt", "nonce",
    "expires", "expire", "expiry", "exp", "e", "st", "ttl", "ts", "t", "timestamp",
    "validfrom", "validto", "session", "sessionid", "session_id", "sid", "sessid",
    "key-pair-id", "policy", "acl", "googleaccessid",
    "cb", "cachebuster", "_", "rnd", "rand", "random",
  ]);
  const VOLATILE_PREFIX_RE = /^(x-amz-|x-goog-|x-oss-|_nc_|utm_)/i;

  E.isVolatileParam = function (name) {
    const n = String(name).toLowerCase();
    return VOLATILE_PARAMS.has(n) || VOLATILE_PREFIX_RE.test(n);
  };

  // Multi-edge CDNs serve the same path from many hostnames.
  const EDGE_CDN_RE = /(^|\.)(fbcdn\.net|cdninstagram\.com|tiktokcdn\.com|tiktokcdn-us\.com)$/i;

  E.hostKey = function (hostname) {
    const h = String(hostname || "").toLowerCase();
    const m = EDGE_CDN_RE.exec(h);
    return m ? m[2] : h;
  };

  /** Dedupe key: host (edge-collapsed) + path + stable params, sorted. */
  E.canonicalKey = function (url) {
    const u = parse(url);
    if (!u) return String(url);
    const keep = [];
    for (const [k, v] of u.searchParams) {
      const lk = k.toLowerCase();
      if (E.RANGE_PARAMS.includes(lk) || E.isVolatileParam(lk)) continue;
      keep.push([k, v]);
    }
    keep.sort((a, b) => (a[0] + "=" + a[1] < b[0] + "=" + b[1] ? -1 : 1));
    const qs = keep.length ? "?" + new URLSearchParams(keep).toString() : "";
    return E.hostKey(u.hostname) + u.pathname + qs;
  };

  // ---------------------------------------------------------------------------
  // Grouping hints
  // ---------------------------------------------------------------------------

  function b64decode(s) {
    const norm = s.replace(/-/g, "+").replace(/_/g, "/");
    if (typeof atob === "function") return atob(norm);
    return Buffer.from(norm, "base64").toString("binary");
  }

  /** Facebook's efg param is base64 JSON carrying the asset id, duration and encode tag. */
  E.fbMeta = function (url) {
    const u = parse(url);
    if (!u || !/(fbcdn\.net|cdninstagram\.com)$/i.test(u.hostname)) return null;
    const efg = u.searchParams.get("efg");
    if (!efg) return null;
    try {
      const j = JSON.parse(b64decode(efg));
      const id = j.xpv_asset_id || j.video_id || j.asset_id || null;
      const tag = String(j.vencode_tag || "");
      const hm = /(\d{3,4})p\b/.exec(tag);
      return {
        id: id ? String(id) : null,
        duration: Number(j.duration_s) > 0 ? Number(j.duration_s) : null,
        height: hm ? +hm[1] : null,
        audio: /audio/i.test(tag) && !/video/i.test(tag),
      };
    } catch {
      return null;
    }
  };

  /**
   * Shared media id for grouping sources of one video: a long numeric or opaque
   * directory segment (X: /amplify_video/<id>/...), or Facebook's asset id.
   * The final path segment is a filename and is ignored.
   */
  E.mediaIdOf = function (url) {
    const u = parse(url);
    if (!u) return null;
    const fb = E.fbMeta(url);
    if (fb && fb.id) return "fb|" + fb.id;
    const host = E.hostKey(u.hostname);
    const segs = u.pathname.split("/").filter(Boolean);
    segs.pop();
    for (let i = 0; i < segs.length; i++) {
      const seg = segs[i];
      if (/^\d{8,}$/.test(seg)) return host + "|" + seg;
      // Shorter numeric ids count right after a media-ish segment (/amplify_video/123/).
      if (/^\d{3,}$/.test(seg) && i > 0 && /video|media|clip|vod/i.test(segs[i - 1])) {
        return host + "|" + segs[i - 1] + "/" + seg;
      }
      if (seg.length >= 20 && /^[A-Za-z0-9_-]+$/.test(seg) && /\d/.test(seg) && /[A-Za-z]/.test(seg)) {
        return host + "|" + seg;
      }
    }
    return null;
  };

  /** Directory of a URL as "host|/a/b/" (host edge-collapsed). */
  E.dirOf = function (url) {
    const u = parse(url);
    if (!u) return null;
    const p = u.pathname;
    return E.hostKey(u.hostname) + "|" + p.slice(0, p.lastIndexOf("/") + 1);
  };

  /** Number of leading path segments two dirOf() values share (0 on host mismatch). */
  E.commonDirDepth = function (a, b) {
    const [ha, pa] = String(a).split("|");
    const [hb, pb] = String(b).split("|");
    if (ha !== hb) return { common: 0, lenA: 0, lenB: 0 };
    const sa = (pa || "").split("/").filter(Boolean);
    const sb = (pb || "").split("/").filter(Boolean);
    let i = 0;
    while (i < sa.length && i < sb.length && sa[i] === sb[i]) i++;
    return { common: i, lenA: sa.length, lenB: sb.length };
  };

  /** Height from path hints like /1280x720/ or _720p. */
  E.heightFromUrl = function (url) {
    const fb = E.fbMeta(url);
    if (fb && fb.height) return fb.height;
    const path = pathOf(url);
    let m = /(?:^|[/_.-])(\d{3,4})x(\d{3,4})(?=[/_.-]|$)/.exec(path);
    if (m && +m[2] >= 100 && +m[2] <= 4320) return +m[2];
    m = /(?:^|[/_.-])(\d{3,4})p(?=[/_.-]|$)/i.exec(path);
    if (m && +m[1] >= 100 && +m[1] <= 4320) return +m[1];
    return null;
  };

  E.siteOf = function (url) {
    const u = parse(url);
    return u ? u.hostname.replace(/^www\./, "") : "";
  };

  // ---------------------------------------------------------------------------
  // Manifest parsing
  // ---------------------------------------------------------------------------

  function absoluteUrl(candidate, base) {
    try {
      return new URL(String(candidate).trim(), base).toString();
    } catch {
      return null;
    }
  }

  function attr(line, name) {
    const re = new RegExp("(?:^|[,:])" + name + '=("([^"]*)"|[^,]*)', "i");
    const m = re.exec(line);
    if (!m) return null;
    return m[2] != null ? m[2] : m[1];
  }

  /** Bitrate hint from a group id or path (X: "audio-128000", /mp4a/128000/). */
  function bitrateHint(...texts) {
    let best = null;
    for (const t of texts) {
      for (const m of String(t || "").matchAll(/(?:^|[^\d])(\d{4,7})(?=[^\d]|$)/g)) {
        const n = +m[1];
        if (best == null || n > best) best = n;
      }
    }
    return best;
  }

  /**
   * Parse an HLS playlist. Master playlists yield variants + audio renditions;
   * media playlists yield total duration and a few segment URLs (for folding).
   */
  E.parseHls = function (text, baseUrl) {
    const out = { isMaster: false, variants: [], audio: [], segments: [], duration: null, ended: false };
    if (!/^\s*#EXTM3U/.test(String(text || ""))) return null;
    const lines = String(text).split(/\r?\n/);
    let dur = 0;
    let sawInf = false;
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i].trim();
      if (!line) continue;
      if (line.startsWith("#EXT-X-STREAM-INF:")) {
        out.isMaster = true;
        let j = i + 1;
        while (j < lines.length && (!lines[j].trim() || lines[j].trim().startsWith("#"))) j++;
        const url = j < lines.length ? absoluteUrl(lines[j], baseUrl) : null;
        if (!url) continue;
        const res = /RESOLUTION=(\d+)x(\d+)/i.exec(line);
        const bw = /(?:^|[,:])BANDWIDTH=(\d+)/i.exec(line);
        out.variants.push({
          url,
          width: res ? +res[1] : null,
          height: res ? +res[2] : null,
          bandwidth: bw ? +bw[1] : null,
          codecs: attr(line, "CODECS"),
          audioGroup: attr(line, "AUDIO"),
        });
        i = j;
      } else if (line.startsWith("#EXT-X-MEDIA:") && /TYPE=AUDIO/i.test(line)) {
        out.isMaster = true;
        const uri = attr(line, "URI");
        const url = uri ? absoluteUrl(uri, baseUrl) : null;
        if (!url) continue; // muxed-in audio has no URI
        const groupId = attr(line, "GROUP-ID");
        out.audio.push({
          url,
          groupId,
          name: attr(line, "NAME"),
          isDefault: /DEFAULT=YES/i.test(line),
          bandwidth: bitrateHint(groupId, new URL(url).pathname),
        });
      } else if (line.startsWith("#EXTINF:")) {
        sawInf = true;
        const d = parseFloat(line.slice(8));
        if (Number.isFinite(d)) dur += d;
      } else if (line.startsWith("#EXT-X-MAP:")) {
        const uri = attr(line, "URI");
        const url = uri ? absoluteUrl(uri, baseUrl) : null;
        if (url && out.segments.length < 3) out.segments.push(url);
      } else if (line.startsWith("#EXT-X-ENDLIST")) {
        out.ended = true;
      } else if (!line.startsWith("#") && sawInf && out.segments.length < 3) {
        const url = absoluteUrl(line, baseUrl);
        if (url) out.segments.push(url);
      }
    }
    if (sawInf && out.ended && dur > 0) out.duration = Math.round(dur * 10) / 10;
    return out;
  };

  function decodeXml(s) {
    return String(s)
      .replace(/&amp;/g, "&")
      .replace(/&lt;/g, "<")
      .replace(/&gt;/g, ">")
      .replace(/&quot;/g, '"')
      .replace(/&#39;|&apos;/g, "'");
  }

  /** ISO-8601 duration "PT1H2M3.5S" -> seconds. */
  function isoDuration(s) {
    const m = /^P(?:(\d+)D)?T?(?:(\d+)H)?(?:(\d+)M)?(?:([\d.]+)S)?$/i.exec(String(s || ""));
    if (!m) return null;
    const v = (+m[1] || 0) * 86400 + (+m[2] || 0) * 3600 + (+m[3] || 0) * 60 + (parseFloat(m[4]) || 0);
    return v > 0 ? Math.round(v * 10) / 10 : null;
  }

  /**
   * Parse a DASH MPD. Representations with a <BaseURL> are complete files;
   * template-based ones are only usable through the manifest itself.
   */
  E.parseDash = function (text, baseUrl) {
    const src = String(text || "");
    if (!/<MPD\b/i.test(src)) return null;
    const out = { reps: [], duration: null, hasTemplate: false };
    const dm = /mediaPresentationDuration="([^"]+)"/i.exec(src);
    if (dm) out.duration = isoDuration(dm[1]);
    const mpdBase = /<MPD\b[^>]*>\s*<BaseURL>([\s\S]*?)<\/BaseURL>/i.exec(src);
    const base = mpdBase ? absoluteUrl(decodeXml(mpdBase[1]), baseUrl) || baseUrl : baseUrl;

    const setRe = /<AdaptationSet\b([^>]*)>([\s\S]*?)<\/AdaptationSet>/gi;
    const sets = [...src.matchAll(setRe)];
    const blocks = sets.length ? sets.map((m) => ({ attrs: m[1], body: m[2] })) : [{ attrs: "", body: src }];
    for (const set of blocks) {
      const setMime = /mimeType="([^"]+)"/i.exec(set.attrs);
      const setType = /contentType="([^"]+)"/i.exec(set.attrs);
      const repRe = /<Representation\b([^>]*?)(?:\/>|>([\s\S]*?)<\/Representation>)/gi;
      for (const m of set.body.matchAll(repRe)) {
        const attrs = m[1];
        const body = m[2] || "";
        const mime = /mimeType="([^"]+)"/i.exec(attrs);
        const h = /\bheight="(\d+)"/i.exec(attrs);
        const w = /\bwidth="(\d+)"/i.exec(attrs);
        const bw = /\bbandwidth="(\d+)"/i.exec(attrs);
        const codecs = /codecs="([^"]+)"/i.exec(attrs);
        const type = (mime && mime[1]) || (setMime && setMime[1]) || "";
        const isAudio =
          /^audio\//i.test(type) ||
          (setType && /audio/i.test(setType[1])) ||
          (!h && codecs && /^(mp4a|opus|ac-3|ec-3|vorbis|flac)/i.test(codecs[1]));
        const baseTag = /<BaseURL>([\s\S]*?)<\/BaseURL>/i.exec(body);
        const url = baseTag ? absoluteUrl(decodeXml(baseTag[1]), base) : null;
        if (!url) out.hasTemplate = true;
        out.reps.push({
          url,
          height: h ? +h[1] : null,
          width: w ? +w[1] : null,
          bandwidth: bw ? +bw[1] : null,
          codecs: codecs ? codecs[1] : null,
          mime: type || (isAudio ? "audio/mp4" : "video/mp4"),
          isAudio: !!isAudio,
        });
      }
    }
    return out;
  };

  if (typeof module === "object" && module.exports) module.exports = E;
  else root.MGEngine = Object.assign(root.MGEngine || {}, E);
})(typeof self !== "undefined" ? self : globalThis);
