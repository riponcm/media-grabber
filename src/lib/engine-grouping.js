/**
 * Media Grabber - detection engine: per-tab state that folds requests,
 * manifests and MSE captures into one entry per video.
 *
 * Pure and JSON-serialisable (plain objects, no Maps, no chrome.*) so the
 * worker can persist it to storage.session and tests can drive it in Node.
 * Every function takes `now` explicitly instead of reading the clock.
 */

(function (root) {
  const U = typeof module === "object" && module.exports ? require("./engine-url.js") : root.MGEngine;
  const G = {};

  const MIN_FILE_BYTES = 100 * 1024; // smaller whole files are thumbnails, previews, init segments
  const MIN_CAPTURE_BYTES = 1024 * 1024; // captures below this are autoplay previews
  const FULL_COVERAGE = 0.85; // a ranged response this complete counts as the file
  const CAPTURE_ATTACH_MS = 5000; // manifest must precede the first MSE buffer by at most this
  const ELEMENT_MATCH_MS = 3000;
  const SPA_KEEP_MS = 10000; // videos active this recently survive an SPA route change
  const MAX_VIDEOS = 150;
  const MAX_PARTIALS = 300;
  const MAX_DIRS = 24;

  Object.assign(G, { MIN_FILE_BYTES, MIN_CAPTURE_BYTES, FULL_COVERAGE, CAPTURE_ATTACH_MS, SPA_KEEP_MS });

  const KIND_RANK = { file: 0, hls: 1, dash: 2, capture: 3 };
  // Higher rank = more authoritative description of a source's role.
  const ROLE_RANK = { media: 1, dash: 2, file: 2, capture: 2, master: 3, variant: 3, audio: 3, "dash-index": 3 };

  // ---------------------------------------------------------------------------
  // Tab state
  // ---------------------------------------------------------------------------

  G.createTab = function (pageUrl, title, now) {
    return {
      v: 1,
      pageUrl: pageUrl || "",
      title: title || "",
      blocked: U.isBlockedUrl(pageUrl),
      seq: 0,
      created: now || 0,
      videos: {}, // id -> Video (internal)
      keys: {}, // canonical source key -> video id
      mids: {}, // media id -> video id
      groups: {}, // announcer group (one MPD block) -> video id
      captures: {}, // MSE group id -> video id
      elements: {}, // "<elementId>|<currentSrc>" -> video id
      partials: {}, // canonical key -> ranged chunk not (yet) accepted as a file
      parsed: {}, // canonical key of manifests already parsed
    };
  };

  G.clearTab = function (tab, now) {
    const fresh = G.createTab(tab.pageUrl, tab.title, now);
    fresh.seq = tab.seq;
    return fresh;
  };

  G.setTitle = function (tab, title) {
    tab.title = title || "";
    // Videos first seen before the title was known take it now.
    for (const v of Object.values(tab.videos)) if (!v.title) v.title = tab.title;
  };

  function newVideo(tab, now) {
    tab.seq += 1;
    const id = "v" + tab.seq.toString(36) + "-" + Math.floor(now || 0).toString(36);
    const v = {
      id,
      title: tab.title || "",
      firstSeen: now,
      lastActive: 0,
      confirmed: false, // false = only announced by page data, never seen in use
      thumbnail: null,
      duration: null,
      mids: [],
      dirs: [],
      sources: {},
    };
    tab.videos[id] = v;
    return v;
  }

  function touch(v, now) {
    v.confirmed = true;
    if (now > v.lastActive) v.lastActive = now;
  }

  function confirm(v, now) {
    if (v.confirmed) return;
    v.confirmed = true;
    if (!v.lastActive) v.lastActive = now;
  }

  function addDir(v, url) {
    const d = U.dirOf(url);
    if (!d || v.dirs.includes(d)) return;
    v.dirs.push(d);
    if (v.dirs.length > MAX_DIRS) v.dirs.shift();
  }

  function videoOf(tab, map, k) {
    const id = k != null ? map[k] : null;
    return id ? tab.videos[id] || null : null;
  }

  function repoint(map, fromId, toId) {
    for (const k of Object.keys(map)) if (map[k] === fromId) map[k] = toId;
  }

  function fillSource(cur, inc) {
    // A more authoritative role (e.g. master says "variant") replaces a guess.
    if ((ROLE_RANK[inc.role] || 0) > (ROLE_RANK[cur.role] || 0)) {
      for (const f of ["role", "isAudio", "hasAudio", "height", "audioKey", "masterKey", "codecs", "bandwidth"]) {
        if (inc[f] !== undefined && inc[f] !== null) cur[f] = inc[f];
      }
    }
    for (const [f, val] of Object.entries(inc)) {
      if (val == null || f === "firstSeen") continue;
      if (f === "url" || f === "seen") {
        if ((inc.seen || 0) >= (cur.seen || 0)) cur[f] = val; // newest URL: tokens expire
      } else if (cur[f] == null || cur[f] === "" || cur[f] === "unknown") {
        cur[f] = val;
      } else if (f === "size" && val > cur[f]) {
        cur[f] = val;
      }
    }
    cur.firstSeen = Math.min(cur.firstSeen ?? inc.firstSeen, inc.firstSeen ?? cur.firstSeen);
    return cur;
  }

  /** Fold video b into a (the older one survives). Returns the survivor. */
  function merge(tab, aId, bId) {
    let into = tab.videos[aId];
    let from = tab.videos[bId];
    if (!into || !from || into === from) return into || from;
    if (from.firstSeen < into.firstSeen) [into, from] = [from, into];
    for (const [k, s] of Object.entries(from.sources)) {
      into.sources[k] = into.sources[k] ? fillSource(into.sources[k], s) : s;
    }
    for (const m of from.mids) if (!into.mids.includes(m)) into.mids.push(m);
    for (const d of from.dirs) if (!into.dirs.includes(d)) into.dirs.push(d);
    while (into.dirs.length > MAX_DIRS) into.dirs.shift();
    into.lastActive = Math.max(into.lastActive, from.lastActive);
    into.confirmed = into.confirmed || from.confirmed;
    into.title = into.title || from.title;
    into.thumbnail = into.thumbnail || from.thumbnail;
    into.duration = into.duration || from.duration;
    delete tab.videos[from.id];
    for (const map of [tab.keys, tab.mids, tab.groups, tab.captures, tab.elements]) repoint(map, from.id, into.id);
    return into;
  }

  /** Insert/update a source in v, then honour media-id ownership (may merge). */
  function upsert(tab, v, src) {
    const owner = videoOf(tab, tab.keys, src.key);
    if (owner && owner !== v) v = merge(tab, v.id, owner.id);
    v.sources[src.key] = v.sources[src.key] ? fillSource(v.sources[src.key], src) : src;
    tab.keys[src.key] = v.id;
    if (src.url && !/^mse:/.test(src.url)) addDir(v, src.url);
    const mid = src.url ? U.mediaIdOf(src.url) : null;
    if (mid) {
      const other = videoOf(tab, tab.mids, mid);
      if (other && other !== v) v = merge(tab, v.id, other.id);
      if (!v.mids.includes(mid)) v.mids.push(mid);
      tab.mids[mid] = v.id;
    }
    return v;
  }

  /** Make v own `key`, merging whichever video currently owns it. */
  function adopt(tab, v, key) {
    const owner = videoOf(tab, tab.keys, key);
    return owner && owner !== v ? merge(tab, v.id, owner.id) : v;
  }

  function byMediaId(tab, url) {
    return videoOf(tab, tab.mids, U.mediaIdOf(url));
  }

  /**
   * Video whose known directories share the longest path prefix with url.
   * Needs >= 2 shared segments (or an exact directory match) and a unique winner.
   */
  function byDir(tab, url) {
    const d = U.dirOf(url);
    if (!d) return null;
    let best = null;
    let bestScore = 0;
    let tie = false;
    for (const v of Object.values(tab.videos)) {
      // Only streams have segments; direct files on one CDN often share a directory.
      if (!Object.values(v.sources).some((s) => s.kind === "hls" || s.kind === "dash")) continue;
      let score = 0;
      for (const vd of v.dirs) {
        const c = U.commonDirDepth(d, vd);
        const exact = c.common === c.lenA && c.common === c.lenB && c.common >= 1;
        if ((c.common >= 2 || exact) && c.common > score) score = c.common + (exact ? 0.5 : 0);
      }
      if (!score) continue;
      if (score > bestScore) {
        best = v;
        bestScore = score;
        tie = false;
      } else if (score === bestScore) {
        tie = true;
      }
    }
    return tie ? null : best;
  }

  /** Segment or stray chunk: only marks its parent video active. */
  function markRelated(tab, url, now) {
    const v = byMediaId(tab, url) || byDir(tab, url);
    if (!v) return false;
    touch(v, now);
    return true;
  }

  function locate(tab, url, group) {
    return (group && videoOf(tab, tab.groups, group)) || byMediaId(tab, url);
  }

  function trimPartials(tab) {
    const ks = Object.keys(tab.partials);
    if (ks.length <= MAX_PARTIALS) return;
    ks.sort((a, b) => tab.partials[a].seen - tab.partials[b].seen);
    for (const k of ks.slice(0, ks.length - MAX_PARTIALS)) delete tab.partials[k];
  }

  // ---------------------------------------------------------------------------
  // Inputs
  // ---------------------------------------------------------------------------

  function noteStream(tab, url, kind, now, confirmed) {
    const res = { changed: false, fetch: null };
    const key = U.canonicalKey(url);
    let v = videoOf(tab, tab.keys, key);
    if (v) {
      const s = v.sources[key];
      s.url = url;
      s.seen = now;
      res.changed = true;
      if (confirmed) {
        touch(v, now);
        // Variants/renditions are described by their master; only fetch unknowns.
        if (!tab.parsed[key] && (s.role === "media" || s.role === "master" || s.role === "dash")) res.fetch = url;
      }
      return res;
    }
    v = locate(tab, url, null) || newVideo(tab, now);
    v = upsert(tab, v, {
      key,
      url,
      kind,
      role: kind === "hls" ? "media" : "dash",
      type: kind === "hls" ? "application/x-mpegurl" : "application/dash+xml",
      height: U.heightFromUrl(url),
      // m3u8 Content-Types are often audio/mpegurl, so judge audio by path only.
      isAudio: kind === "hls" && U.isAudioOnly(url, ""),
      hasAudio: null,
      firstSeen: now,
      seen: now,
    });
    if (confirmed) touch(v, now);
    res.changed = true;
    res.fetch = confirmed ? url : null; // never fetch what the page itself didn't load
    return res;
  }

  function addFile(tab, f, now, how) {
    const pending = tab.partials[f.key];
    if (pending) {
      if (!f.size && pending.total) f.size = pending.total;
      delete tab.partials[f.key];
      how = "touch"; // the page already fetched part of it
    }
    let v = videoOf(tab, tab.keys, f.key);
    if (!v) v = locate(tab, f.url, f.group) || newVideo(tab, now);
    else if (f.group && videoOf(tab, tab.groups, f.group)) v = merge(tab, v.id, tab.groups[f.group]);
    const fb = U.fbMeta(f.url);
    const isAudio = f.isAudio != null ? !!f.isAudio : !!(fb && fb.audio);
    v = upsert(tab, v, {
      key: f.key,
      url: f.url,
      kind: "file",
      role: "file",
      type: f.type && f.type !== "unknown" ? f.type : isAudio ? "audio/mp4" : "video/mp4",
      height: isAudio ? null : f.height || U.heightFromUrl(f.url),
      quality: f.quality || null,
      size: f.size ?? null,
      bandwidth: f.bandwidth ?? null,
      isAudio,
      hasAudio: isAudio ? true : f.hasAudio ?? null,
      firstSeen: now,
      seen: now,
    });
    if (f.group) tab.groups[f.group] = v.id;
    if (fb && fb.duration && !v.duration) v.duration = fb.duration;
    if (how === "touch") touch(v, now);
    else if (how === "confirm") confirm(v, now);
    return v;
  }

  /**
   * A network response seen by webRequest.
   * req = {url, contentType, contentLength, contentRange, statusCode}
   * Returns {changed, fetch}: fetch is a manifest URL the caller should load and
   * pass to applyManifest.
   */
  G.observeRequest = function (tab, req, now) {
    const none = { changed: false, fetch: null };
    const url = req && req.url;
    if (!url || tab.blocked || U.isBlockedUrl(url)) return none;
    const ct = req.contentType || "";
    const kind = U.classify(url, ct);
    if (!kind) return none;
    if (kind === "file" && U.isSegmentUrl(url, ct)) return { changed: markRelated(tab, url, now), fetch: null };
    if (kind === "file" && U.isImageUrl(url)) return none;
    // Error pages and data answers at media-looking addresses are not media.
    if (req.statusCode >= 400) return none;
    if (/^(text\/|application\/json)/i.test(ct)) return none;
    if (kind !== "file") return noteStream(tab, url, kind, now, true);

    const r = U.stripRange(url);
    const cr = U.parseContentRange(req.contentRange);
    const ranged = r.wasRanged || req.statusCode === 206 || !!cr;
    const key = U.canonicalKey(r.url);
    const len = Number.isFinite(req.contentLength) ? req.contentLength : null;
    const total = cr ? cr.total : ranged ? null : len;

    const known = videoOf(tab, tab.keys, key);
    if (known) {
      // Same canonical file: any chunk just refreshes it.
      const s = known.sources[key];
      s.url = r.url;
      s.seen = now;
      if (total && (!s.size || total > s.size)) s.size = total;
      touch(known, now);
      return { changed: true, fetch: null };
    }

    if (ranged) {
      const start = cr ? cr.start : r.start;
      const end = cr ? cr.end : r.end;
      const full = start === 0 && total > 0 && end != null && end - start + 1 >= FULL_COVERAGE * total;
      if (!full) {
        const prev = tab.partials[key];
        tab.partials[key] = { url: r.url, total: total || (prev && prev.total) || null, type: ct, seen: now };
        trimPartials(tab);
        return { changed: markRelated(tab, r.url, now), fetch: null };
      }
    }
    if (total != null && total < MIN_FILE_BYTES) return { changed: markRelated(tab, r.url, now), fetch: null };

    addFile(tab, { url: r.url, key, type: ct, size: total, isAudio: U.isAudioOnly(r.url, ct) }, now, "touch");
    return { changed: true, fetch: null };
  };

  /**
   * A URL announced by page data or the DOM.
   * item = {url, kind:"file"|"stream", type, height, quality, isAudio, hasAudio,
   *         group, confirmed, text}
   * Unconfirmed announcements stay hidden until the page actually uses them:
   * feed APIs describe dozens of videos nobody plays.
   */
  G.observeAnnounced = function (tab, item, now) {
    const none = { changed: false, fetch: null };
    const url = item && item.url;
    if (!url || !/^https?:/i.test(url) || tab.blocked || U.isBlockedUrl(url) || U.isImageUrl(url)) return none;
    const confirmed = !!item.confirmed;
    const kind =
      U.classify(url, "") || (item.kind === "stream" ? (item.format === "mpd" ? "dash" : "hls") : "file");

    if (kind !== "file") {
      const res = noteStream(tab, url, kind, now, confirmed);
      if (confirmed && item.text) {
        G.applyManifest(tab, url, item.text, now);
        res.fetch = null;
      }
      return res;
    }
    if (U.isSegmentUrl(url, "")) return { changed: confirmed && markRelated(tab, url, now), fetch: null };

    const r = U.stripRange(url);
    const isAudio = item.isAudio != null ? !!item.isAudio : U.isAudioOnly(r.url, item.type);
    addFile(
      tab,
      {
        url: r.url,
        key: U.canonicalKey(r.url),
        type: item.type,
        height: item.height || null,
        quality: item.quality || null,
        isAudio,
        hasAudio: item.hasAudio ?? null,
        group: item.group || null,
      },
      now,
      confirmed ? "confirm" : null
    );
    return { changed: true, fetch: null };
  };

  /** Parse manifest text the page loaded and fold everything it lists into one video. */
  G.applyManifest = function (tab, url, text, now) {
    const key = U.canonicalKey(url);
    if (tab.parsed[key] || !text) return false;
    let v = videoOf(tab, tab.keys, key);
    if (!v) {
      const kind = U.classify(url, "") || (/^\s*#EXTM3U/.test(text) ? "hls" : "dash");
      noteStream(tab, url, kind, now, true);
      v = videoOf(tab, tab.keys, key);
      if (!v) return false;
    }
    const hls = U.parseHls(text, url);
    if (hls) {
      tab.parsed[key] = 1;
      applyHls(tab, v, key, hls, now);
      return true;
    }
    const dash = U.parseDash(text, url);
    if (dash) {
      tab.parsed[key] = 1;
      applyDash(tab, v, key, dash, now);
      return true;
    }
    return false;
  };

  function applyHls(tab, v, key, hls, now) {
    if (!hls.isMaster) {
      // Media playlist: learn duration and where its segments live.
      if (hls.duration && !v.duration) v.duration = hls.duration;
      for (const seg of hls.segments) addDir(v, seg);
      return;
    }
    v.sources[key].role = "master";
    v.sources[key].isAudio = false;
    const audioByGroup = {};
    for (const a of hls.audio) {
      const akey = U.canonicalKey(a.url);
      v = adopt(tab, v, akey);
      v = upsert(tab, v, {
        key: akey,
        url: a.url,
        kind: "hls",
        role: "audio",
        type: "application/x-mpegurl",
        isAudio: true,
        hasAudio: true,
        bandwidth: a.bandwidth,
        quality: a.name || null,
        masterKey: key,
        firstSeen: now,
        seen: 0, // never overrides a URL observed on the network
      });
      if (a.groupId && (!audioByGroup[a.groupId] || a.isDefault)) audioByGroup[a.groupId] = akey;
    }
    for (const vr of hls.variants) {
      const vkey = U.canonicalKey(vr.url);
      const codecs = vr.codecs || "";
      const codecAudio = codecs ? /mp4a|ac-3|ec-3|opus|flac/i.test(codecs) : null;
      const codecVideo = codecs ? /avc|hvc|hev|vp0?8|vp0?9|av01|dvh/i.test(codecs) : null;
      const audioOnly = codecAudio && codecVideo === false && !vr.height;
      const audioKey = vr.audioGroup ? audioByGroup[vr.audioGroup] || null : null;
      v = adopt(tab, v, vkey);
      v = upsert(tab, v, {
        key: vkey,
        url: vr.url,
        kind: "hls",
        role: audioOnly ? "audio" : "variant",
        type: "application/x-mpegurl",
        isAudio: !!audioOnly,
        height: vr.height,
        bandwidth: vr.bandwidth,
        codecs: vr.codecs || null,
        hasAudio: audioOnly ? true : audioKey ? false : codecAudio,
        audioKey,
        masterKey: key,
        firstSeen: now,
        seen: 0,
      });
    }
  }

  function applyDash(tab, v, key, dash, now) {
    if (dash.duration && !v.duration) v.duration = dash.duration;
    const files = dash.reps.filter((r) => r.url);
    const self = v.sources[key];
    if (!files.length) {
      // Template-based: only the manifest itself is a usable source.
      self.role = "dash";
      const heights = dash.reps.filter((r) => !r.isAudio && r.height).map((r) => r.height);
      self.height = heights.length ? Math.max(...heights) : self.height;
      self.hasAudio = dash.reps.some((r) => r.isAudio) ? true : null;
      return;
    }
    self.role = "dash-index";
    for (const r of files) {
      const fkey = U.canonicalKey(r.url);
      v = adopt(tab, v, fkey);
      v = upsert(tab, v, {
        key: fkey,
        url: r.url,
        kind: "file",
        role: "file",
        type: r.mime,
        height: r.isAudio ? null : r.height,
        bandwidth: r.bandwidth,
        codecs: r.codecs,
        isAudio: r.isAudio,
        hasAudio: r.isAudio ? true : false, // DASH representations carry one track
        firstSeen: now,
        seen: 0,
      });
    }
  }

  /** MSE SourceBuffer progress: s = {streamId, group, mimeType, totalBytes, isAudioOnly}. */
  G.observeCapture = function (tab, s, now) {
    if (!s || !s.streamId || tab.blocked) return false;
    const gid = s.group || s.streamId;
    let v = videoOf(tab, tab.captures, gid);
    if (!v) {
      // Attach to a manifest video only when timing leaves exactly one candidate.
      const cands = Object.values(tab.videos).filter((x) => {
        if (!x.confirmed || Object.values(x.sources).some((src) => src.kind === "capture")) return false;
        const t = streamFirstSeen(x, false);
        return t != null && t <= now + 500 && now - t <= CAPTURE_ATTACH_MS;
      });
      v = cands.length === 1 ? cands[0] : newVideo(tab, now);
      tab.captures[gid] = v.id;
    }
    const key = "capture:" + gid;
    let src = v.sources[key];
    if (!src) {
      src = v.sources[key] = {
        key,
        url: "mse://" + s.streamId,
        kind: "capture",
        role: "capture",
        type: "video/mp4",
        streamId: s.streamId,
        tracks: {},
        size: 0,
        height: null,
        hasAudio: null,
        isAudio: false,
        firstSeen: now,
        seen: now,
      };
      tab.keys[key] = v.id;
    }
    src.tracks[s.streamId] = {
      bytes: s.totalBytes || 0,
      audio: !!s.isAudioOnly,
      mime: s.mimeType || "",
      secs: Number.isFinite(s.capturedSeconds) ? s.capturedSeconds : null,
      dur: Number.isFinite(s.duration) && s.duration > 0 ? s.duration : null,
      fast: !!s.fast,
      complete: !!s.complete,
    };
    const tracks = Object.entries(src.tracks);
    const videoTrack = tracks.find(([, t]) => !t.audio);
    src.size = tracks.reduce((n, [, t]) => n + t.bytes, 0);
    src.hasAudio = tracks.some(([, t]) => t.audio) ? true : null;
    src.isAudio = !videoTrack;
    // A saved file is only as long as its shortest track.
    const secs = tracks.map(([, t]) => t.secs).filter((x) => x != null);
    const durs = tracks.map(([, t]) => t.dur).filter((x) => x != null);
    src.captured = secs.length ? Math.min(...secs) : null;
    src.total = durs.length ? Math.max(...durs) : null;
    src.capturing = tracks.some(([, t]) => t.fast);
    src.complete = tracks.every(([, t]) => t.complete);
    // Any member id exports the whole group; prefer the video track's.
    src.streamId = videoTrack ? videoTrack[0] : tracks[0][0];
    src.url = "mse://" + src.streamId;
    if (videoTrack) src.type = (videoTrack[1].mime.split(";")[0] || "video/mp4").trim();
    src.seen = now;
    touch(v, now);
    return true;
  };

  /** Earliest first-seen of a video's manifests (and optionally captures). */
  function streamFirstSeen(v, withCaptures) {
    let t = null;
    for (const s of Object.values(v.sources)) {
      const ok = s.kind === "hls" || s.kind === "dash" || (withCaptures && s.kind === "capture");
      if (ok && (t == null || s.firstSeen < t)) t = s.firstSeen;
    }
    return t;
  }

  /**
   * A visible <video> element played or loaded metadata.
   * info = {elementId, currentSrc, poster, duration, videoWidth, videoHeight, time, event}
   */
  G.observeElement = function (tab, info, now) {
    if (!info || tab.blocked) return false;
    const src = info.currentSrc || "";
    const elKey = (info.elementId || "") + "|" + src;
    let v = info.elementId ? videoOf(tab, tab.elements, elKey) : null;

    if (!v && /^https?:/i.test(src) && !U.isBlockedUrl(src)) {
      const r = U.stripRange(src);
      v = videoOf(tab, tab.keys, U.canonicalKey(r.url));
      if (!v) {
        const kind = U.classify(r.url, "") || "file";
        if (kind === "file") {
          v = addFile(tab, { url: r.url, key: U.canonicalKey(r.url), type: "video/mp4", isAudio: false }, now, "confirm");
        } else {
          noteStream(tab, r.url, kind, now, false);
          v = videoOf(tab, tab.keys, U.canonicalKey(r.url));
          if (v) confirm(v, now);
        }
      }
    }
    if (!v && info.time) {
      // blob: sources: match by time against manifest / MSE first sighting.
      const cands = Object.values(tab.videos).filter((x) => {
        const t = x.confirmed ? streamFirstSeen(x, true) : null;
        return t != null && Math.abs(t - info.time) <= ELEMENT_MATCH_MS;
      });
      if (cands.length === 1) v = cands[0];
    }
    if (!v) return false;

    if (info.elementId) tab.elements[elKey] = v.id;
    if (info.poster && /^https?:/i.test(info.poster)) v.thumbnail = info.poster;
    // Text from the post around the player beats the tab title, which is the
    // same for every video on a feed.
    if (info.title) v.title = String(info.title).slice(0, 120);
    if (Number.isFinite(info.duration) && info.duration > 0) v.duration = Math.round(info.duration * 10) / 10;
    if (info.videoHeight > 0) {
      for (const s of Object.values(v.sources)) {
        if (s.kind === "capture" && !s.height) s.height = info.videoHeight;
      }
    }
    if (info.event === "play" || info.event === "playing") touch(v, now);
    else confirm(v, now);
    return true;
  };

  // ---------------------------------------------------------------------------
  // Navigation and housekeeping
  // ---------------------------------------------------------------------------

  function pathOf(url) {
    try {
      const u = new URL(url);
      return u.origin + u.pathname;
    } catch {
      return String(url || "");
    }
  }

  /** Rebuild lookup indices from the videos that remain. */
  function reindex(tab) {
    const ids = new Set(Object.keys(tab.videos));
    const keys = {};
    const mids = {};
    for (const v of Object.values(tab.videos)) {
      for (const k of Object.keys(v.sources)) keys[k] = v.id;
      for (const m of v.mids) mids[m] = v.id;
    }
    const parsed = {};
    for (const k of Object.keys(tab.parsed)) if (keys[k]) parsed[k] = 1;
    tab.keys = keys;
    tab.mids = mids;
    tab.parsed = parsed;
    for (const map of [tab.groups, tab.captures, tab.elements]) {
      for (const k of Object.keys(map)) if (!ids.has(map[k])) delete map[k];
    }
  }

  /** SPA route change: drop videos that are not still playing. */
  G.onHistoryChange = function (tab, url, now) {
    // An unknown previous URL (state created before the page was known) is not a route change.
    const changed = !!tab.pageUrl && pathOf(tab.pageUrl) !== pathOf(url);
    tab.pageUrl = url;
    tab.blocked = U.isBlockedUrl(url);
    if (!changed) return false;
    for (const v of Object.values(tab.videos)) {
      if (!(v.lastActive && now - v.lastActive <= SPA_KEEP_MS)) delete tab.videos[v.id];
    }
    tab.partials = {};
    reindex(tab);
    return true;
  };

  /** Bound memory and storage: drop the least recently relevant videos. */
  G.prune = function (tab) {
    const vids = Object.values(tab.videos);
    if (vids.length > MAX_VIDEOS) {
      vids.sort((a, b) => (a.confirmed ? a.lastActive : 0) - (b.confirmed ? b.lastActive : 0) || a.firstSeen - b.firstSeen);
      for (const v of vids.slice(0, vids.length - MAX_VIDEOS)) delete tab.videos[v.id];
      reindex(tab);
    }
    trimPartials(tab);
  };

  // ---------------------------------------------------------------------------
  // Output (contract shared with the popup)
  // ---------------------------------------------------------------------------

  function compareInternal(a, b) {
    const ca = a.kind === "capture";
    const cb = b.kind === "capture";
    if (ca !== cb) return ca ? 1 : -1; // captures are partial: always last
    const ha = a.height || 0;
    const hb = b.height || 0;
    if (ha !== hb) return hb - ha;
    const aud = (s) => (s.hasAudio === true ? 0 : s.hasAudio == null ? 1 : 2);
    if (aud(a) !== aud(b)) return aud(a) - aud(b);
    if (KIND_RANK[a.kind] !== KIND_RANK[b.kind]) return KIND_RANK[a.kind] - KIND_RANK[b.kind];
    return (b.bandwidth || 0) - (a.bandwidth || 0) || (b.size || 0) - (a.size || 0);
  }

  function compareAudio(a, b) {
    if (a.kind !== b.kind) return KIND_RANK[a.kind] - KIND_RANK[b.kind];
    return (b.bandwidth || 0) - (a.bandwidth || 0) || (b.size || 0) - (a.size || 0);
  }

  function toOut(v, s, bestAudio) {
    let audioUrl = null;
    if (s.kind !== "capture" && s.hasAudio === false && !s.isAudio) {
      if (s.audioKey && v.sources[s.audioKey]) audioUrl = v.sources[s.audioKey].url;
      else if (bestAudio && (s.kind !== "file" || bestAudio.kind === "file")) audioUrl = bestAudio.url;
    }
    let quality = s.height ? s.height + "p" : s.quality || null;
    if (!quality && s.isAudio && s.bandwidth) quality = Math.round(s.bandwidth / 1000) + "kbps";
    return {
      url: s.url,
      kind: s.kind,
      type: s.type || (s.kind === "hls" ? "application/x-mpegurl" : "video/mp4"),
      height: s.height || null,
      quality,
      size: s.size || null,
      hasAudio: s.isAudio ? true : s.hasAudio ?? null,
      audioUrl,
      streamId: s.kind === "capture" ? s.streamId : null,
      // Captures only: seconds captured so far, and the video's length if known.
      captured: s.kind === "capture" ? s.captured ?? null : null,
      capturing: s.kind === "capture" ? !!s.capturing : false, // "Capture whole video" is running
      complete: s.kind === "capture" ? !!s.complete : false,
      // Some players never state a length on the stream; the <video> element does.
      total: s.kind === "capture" ? s.total ?? v.duration ?? null : null,
    };
  }

  function buildVideo(tab, v) {
    const all = Object.values(v.sources);
    const hasVariants = all.some((s) => s.role === "variant");
    const audioCands = all
      .filter((s) => s.isAudio && s.kind !== "capture" && !(s.kind === "file" && s.size != null && s.size < MIN_FILE_BYTES))
      .sort(compareAudio);
    const bestAudio = audioCands[0] || null;
    const vids = all
      .filter((s) => {
        if (s.isAudio) return false;
        if (s.kind === "capture") return (s.size || 0) >= MIN_CAPTURE_BYTES;
        // Also when first seen in the page and only later measured on the network.
        if (s.kind === "file" && s.size != null && s.size < MIN_FILE_BYTES) return false;
        if (s.role === "dash-index") return false;
        // The master's variants replace it; stray media playlists are its children.
        if (hasVariants && (s.role === "master" || s.role === "media")) return false;
        return true;
      })
      .sort(compareInternal);
    if (!vids.length && !bestAudio) return null;
    const audio = bestAudio ? toOut(v, bestAudio, null) : null;
    const sources = vids.length ? vids.map((s) => toOut(v, s, bestAudio)) : [audio];
    const site = U.siteOf(tab.pageUrl) || U.siteOf(sources[0].url) || "";
    return {
      id: v.id,
      title: v.title || tab.title || site,
      site,
      thumbnail: v.thumbnail || null,
      duration: v.duration || null,
      active: false,
      partial: !all.some((s) => s.kind !== "capture"),
      lastActive: v.lastActive,
      best: sources[0],
      sources,
      audio,
    };
  }

  /** Contract: videos sorted most recently active first, capture-only last. */
  G.listVideos = function (tab) {
    if (!tab || tab.blocked) return [];
    const out = [];
    for (const v of Object.values(tab.videos)) {
      if (!v.confirmed) continue;
      const o = buildVideo(tab, v);
      if (o) out.push(o);
    }
    let top = null;
    for (const o of out) if (o.lastActive && (!top || o.lastActive > top.lastActive)) top = o;
    if (top) top.active = true;
    out.sort(
      (a, b) =>
        a.partial - b.partial ||
        b.lastActive - a.lastActive ||
        (tab.videos[b.id].firstSeen || 0) - (tab.videos[a.id].firstSeen || 0)
    );
    return out;
  };

  // ---------------------------------------------------------------------------
  // Download planning (context menu)
  // ---------------------------------------------------------------------------

  G.safeName = function (title) {
    const s = String(title || "")
      .replace(/[\\/:*?"<>|\u0000-\u001f]+/g, " ")
      .replace(/\s+/g, " ")
      .trim()
      .replace(/^\.+|\.+$/g, "")
      .slice(0, 100)
      .trim();
    return s || "video";
  };

  function extFor(source, audio) {
    try {
      const m = /\.([a-z0-9]{2,4})$/i.exec(new URL(source.url).pathname);
      if (m && /^(mp4|m4v|m4a|webm|mov|mkv|mp3|aac|ogg|oga|opus|wav|flac|weba|3gp|flv|avi)$/i.test(m[1])) {
        return m[1].toLowerCase();
      }
    } catch {
      /* fall through */
    }
    const t = (source.type || "").toLowerCase();
    if (t.includes("webm")) return audio ? "weba" : "webm";
    if (t.includes("mpeg") && audio) return "mp3";
    return audio ? "m4a" : "mp4";
  }

  /**
   * What to do for "Download this video" (mode "video") or "Download audio only"
   * (mode "audio"). Returns one of
   *   {action:"download", url, filename}
   *   {action:"saver", params}         params for src/stream-download.html
   *   {action:"capture", streamId, name?, mode?}
   * or null when nothing suitable exists.
   */
  G.planDownload = function (tab, mode, opts) {
    const videos = G.listVideos(tab);
    if (!videos.length) return null;
    let video = null;
    const srcUrl = opts && opts.srcUrl;
    if (srcUrl && /^https?:/i.test(srcUrl)) {
      const id = tab.keys[U.canonicalKey(U.stripRange(srcUrl).url)];
      video = videos.find((o) => o.id === id) || null;
    }
    video = video || videos.find((o) => o.active) || videos[0];
    const name = G.safeName(video.title);

    if (mode === "audio") {
      const a = video.audio;
      if (!a) {
        const c = video.best.kind === "capture" ? video.best : null;
        return c ? { action: "capture", streamId: c.streamId, mode: "audio", ...(video.title ? { name } : {}) } : null;
      }
      // MP3 plays everywhere; other audio is converted in the saver page.
      const mp3 = /^audio\/(mpeg|mp3)/i.test(a.type || "") || /\.mp3(?:[?#]|$)/i.test(a.url);
      if (a.kind === "file" && mp3) return { action: "download", url: a.url, filename: `${name}.mp3` };
      if (a.kind === "file") return { action: "saver", params: { file: a.url, name, format: "mp3" } };
      if (a.kind === "hls") return { action: "saver", params: { url: a.url, name, mode: "audio", format: "mp3" } };
      return null;
    }

    // The saver has no DASH support, so skip template-based manifests.
    const s = video.sources.find((x) => x.kind !== "dash");
    if (!s) return null;
    // The page picks capture-<timestamp> itself when the video has no title.
    if (s.kind === "capture") return { action: "capture", streamId: s.streamId, ...(video.title ? { name } : {}) };
    if (s.kind === "hls") {
      let url = s.url;
      if (s.hasAudio === false && s.audioUrl) {
        // The saver pairs a variant with its audio itself when given the master.
        const internal = tab.videos[video.id];
        const src = Object.values(internal.sources).find((x) => x.url === s.url);
        const master = src && src.masterKey && internal.sources[src.masterKey];
        if (master) url = master.url;
      }
      return { action: "saver", params: { url, name, mode: "video" } };
    }
    if (s.hasAudio === false && s.audioUrl && !/\.m3u8(\?|#|$)/i.test(s.audioUrl)) {
      return { action: "saver", params: { video: s.url, audio: s.audioUrl, name } };
    }
    return { action: "download", url: s.url, filename: `${name}.${extFor(s, false)}` };
  };

  if (typeof module === "object" && module.exports) module.exports = Object.assign({}, U, G);
  else root.MGEngine = Object.assign(root.MGEngine || {}, G);
})(typeof self !== "undefined" ? self : globalThis);
