/**
 * Media Grabber - track muxing helpers
 *
 * Thin wrapper around the vendored Mediabunny library (mediabunny.min.mjs, MPL-2.0,
 * see THIRD-PARTY-NOTICES.md). Everything here is a stream copy: encoded video and
 * audio packets are moved into a new MP4 container, never decoded or re-encoded.
 *
 *   mergeTracks(videoBlob, audioBlob)  -> one MP4 with the video of the first and
 *                                         the audio of the second
 *   remuxToMp4(blob)                   -> the same tracks in an MP4 container
 *                                         (used for MPEG-TS streams)
 *   extractAudio(blob)                 -> the audio track alone, as .m4a
 *   toMp3(blob)                        -> the audio converted to MP3. The one
 *                                         function here that re-encodes: many
 *                                         players and devices cannot play .m4a.
 *                                         Extension pages only (needs a worker).
 *
 * Inputs are Blobs read through BlobSource, so nothing is loaded into one big
 * ArrayBuffer up front. Outputs larger than DISK_OUTPUT_BYTES are written to the
 * origin private file system (OPFS) when it is available, so the finished file
 * does not have to fit in memory; smaller outputs are built in memory.
 * Temporary OPFS files are deleted by cleanUpTemporaryFiles() once they are an hour old.
 *
 * Options shared by all three: {signal, onProgress, format: "mp4"|"webm", inPage}.
 * inPage is for callers running inside a web page (the content script): OPFS there
 * would belong to the site, so the output is collected as Blob pieces instead
 * (see createBlobTarget).
 */

import {
  Input,
  Output,
  Conversion,
  BlobSource,
  BufferTarget,
  StreamTarget,
  Mp4OutputFormat,
  WebMOutputFormat,
  Mp3OutputFormat,
  ALL_FORMATS,
} from "./mediabunny.min.mjs";

// Mediabunny may start a small helper worker. By default it builds that worker
// from a blob: URL, which the Manifest V3 page CSP does not allow, so point it
// at the packaged copy of the upstream worker file instead.
globalThis[Symbol.for("mediabunny:workerUrl")] = new URL("./mediabunny.worker.js", import.meta.url).href;

// Outputs above this size are written to OPFS instead of memory. Measured in
// headless Chrome 2026-12: building a 290 MB MP4 in memory peaked at about 1.2 GB
// private memory in the tab's process, while a 578 MB MP4 written to OPFS peaked at
// about 220 MB. So the disk path is used well below the 500 MB "large" mark.
export const DISK_OUTPUT_BYTES = 200 * 1024 * 1024;

// Downloads above this size get a "large download" note in the page.
export const LARGE_OUTPUT_BYTES = 500 * 1024 * 1024;

const OPFS_PREFIX = "merge-";
const OPFS_MAX_AGE_MS = 60 * 60 * 1000;

/** Thrown when the user cancels while muxing. */
export class MuxCancelledError extends Error {
  constructor() {
    super("cancelled");
    this.name = "MuxCancelledError";
  }
}

function openInput(blob) {
  return new Input({ source: new BlobSource(blob), formats: ALL_FORMATS });
}

/**
 * Remove temporary output files left in OPFS by earlier saves. Files are kept for
 * a while after a save because the browser reads them while the download runs.
 */
export async function cleanUpTemporaryFiles() {
  try {
    const root = await navigator.storage.getDirectory();
    for await (const [name, handle] of root.entries()) {
      if (!name.startsWith(OPFS_PREFIX) || handle.kind !== "file") continue;
      const file = await handle.getFile();
      if (Date.now() - file.lastModified > OPFS_MAX_AGE_MS) await root.removeEntry(name);
    }
  } catch {
    // OPFS is optional; nothing to clean if it is unavailable.
  }
}

/**
 * Output collected as a list of Blobs, one per write. Creating a Blob copies the
 * bytes into the browser's blob storage (which spills to a temporary file when
 * large), so the page keeps little of the output in its own memory and never
 * touches the site's storage. The muxer seeks back to patch headers at the end;
 * such writes replace the covered range by slicing the neighbouring Blobs.
 */
function createBlobTarget(mime) {
  let parts = []; // contiguous Blobs, in file order
  let end = 0;

  function place(data, position) {
    const bytes = new Blob([data]);
    if (position >= end) {
      if (position > end) parts.push(new Blob([new Uint8Array(position - end)]));
      parts.push(bytes);
      end = position + data.byteLength;
      return;
    }
    const stop = position + data.byteLength;
    const next = [];
    let at = 0;
    let placed = false;
    for (const p of parts) {
      const pEnd = at + p.size;
      if (pEnd <= position || at >= stop) {
        if (!placed && at >= stop) {
          next.push(bytes);
          placed = true;
        }
        next.push(p);
      } else {
        if (at < position) next.push(p.slice(0, position - at));
        if (!placed) {
          next.push(bytes);
          placed = true;
        }
        if (pEnd > stop) next.push(p.slice(stop - at));
      }
      at = pEnd;
    }
    if (!placed) next.push(bytes);
    parts = next;
    end = Math.max(end, stop);
  }

  const writable = new WritableStream({
    write(chunk) {
      place(chunk.data, chunk.position);
    },
  });
  return {
    kind: "memory",
    // chunked: the muxer gathers small writes into larger ones before they reach us.
    target: new StreamTarget(writable, { chunked: true }),
    fastStart: false,
    result: async () => new Blob(parts, { type: mime }),
    discard: async () => {
      parts = [];
    },
  };
}

/** Pick where the output bytes go: OPFS for big files when possible, else memory. */
async function createTarget(expectedBytes, { inPage, mime }) {
  if (inPage) return createBlobTarget(mime);
  if (expectedBytes > DISK_OUTPUT_BYTES && navigator.storage?.getDirectory) {
    try {
      const root = await navigator.storage.getDirectory();
      const name = `${OPFS_PREFIX}${Date.now()}-${Math.random().toString(36).slice(2, 8)}.mp4`;
      const handle = await root.getFileHandle(name, { create: true });
      const writable = await handle.createWritable();
      return {
        kind: "disk",
        // fastStart: false writes media first and the index at the end, so no
        // part of the file has to be held back in memory.
        target: new StreamTarget(writable, { chunked: true }),
        fastStart: false,
        result: async () => handle.getFile(),
        discard: async () => {
          try { await writable.abort(); } catch { /* already closed */ }
          try { await root.removeEntry(name); } catch { /* already gone */ }
        },
      };
    } catch {
      // Fall through to the in-memory target.
    }
  }
  const target = new BufferTarget();
  return {
    kind: "memory",
    target,
    fastStart: "in-memory",
    result: async () => new Blob([target.buffer], { type: "video/mp4" }),
    discard: async () => {},
  };
}

/**
 * Core: run one composable stream-copy conversion per input into a shared MP4
 * output. Each source says which kind of track it contributes.
 *
 * @param {{blob: Blob, keep: "video"|"audio"|"both"}[]} sources
 * @param {{signal?: AbortSignal, onProgress?: (fraction: number) => void,
 *          mime?: string, format?: "mp4"|"webm", inPage?: boolean}} options
 * @returns {Promise<{blob: Blob, storage: "memory"|"disk"}>}
 */
async function mux(sources, { signal, onProgress, format = "mp4", inPage = false, mime } = {}) {
  const webm = format === "webm";
  mime = mime || (webm ? "video/webm" : "video/mp4");
  if (signal?.aborted) throw new MuxCancelledError();

  const inputs = sources.map((s) => ({ ...s, input: openInput(s.blob) }));
  const conversions = [];
  const onAbort = () => {
    for (const c of conversions) c.cancel().catch(() => {});
  };
  signal?.addEventListener("abort", onAbort, { once: true });
  let out = null;
  let output = null;

  try {
    // Check that every input holds the track we are about to take from it, and
    // find one common start time so tracks from separate files stay in sync.
    let start = Infinity;
    for (const s of inputs) {
      const tracks = [];
      if (s.keep !== "audio") {
        const v = await s.input.getPrimaryVideoTrack();
        if (!v) throw new Error("no video track found in the video data");
        tracks.push(v);
      }
      if (s.keep !== "video") {
        const a = await s.input.getPrimaryAudioTrack();
        // When remuxing a whole stream ("both"), a stream without sound is still valid.
        if (!a && s.keep === "audio") throw new Error("no audio track found in the audio data");
        if (a) tracks.push(a);
      }
      for (const t of tracks) {
        const first = await t.getFirstTimestampOrNull();
        if (first !== null) start = Math.min(start, first);
      }
    }
    if (!Number.isFinite(start)) throw new Error("the downloaded tracks contain no media");
    start = Math.max(0, start);

    const expectedBytes = sources.reduce((n, s) => n + s.blob.size, 0);
    out = await createTarget(expectedBytes, { inPage, mime });
    output = new Output({
      format: webm ? new WebMOutputFormat() : new Mp4OutputFormat({ fastStart: out.fastStart }),
      target: out.target,
    });

    const progress = inputs.map(() => 0);
    for (const [i, s] of inputs.entries()) {
      const conversion = await Conversion.init({
        input: s.input,
        output,
        composable: true,
        tracks: "primary",
        video: s.keep === "audio" ? { discard: true } : {},
        audio: s.keep === "video" ? { discard: true } : {},
        // Never re-encode: a track that cannot be copied is discarded, and the
        // check below turns that into an error so the caller can fall back.
        copy: { mode: "forced" },
        trim: { start },
        showWarnings: false,
      });
      const lost = conversion.discardedTracks.filter((d) => d.reason !== "discarded_by_user");
      if (lost.length) {
        const what = lost.map((d) => `${d.track.type} (${d.reason})`).join(", ");
        throw new Error(`cannot copy ${what} into ${webm ? "WebM" : "MP4"}`);
      }
      conversion.onProgress = (p) => {
        progress[i] = p;
        onProgress?.(progress.reduce((x, y) => x + y, 0) / progress.length);
      };
      conversions.push(conversion);
    }
    if (signal?.aborted) throw new MuxCancelledError();

    await output.start();
    await Promise.all(conversions.map((c) => c.execute()));
    if (signal?.aborted) throw new MuxCancelledError();
    await output.finalize();

    const file = await out.result();
    const blob = file.type === mime ? file : new Blob([file], { type: mime });
    return { blob, storage: out.kind };
  } catch (err) {
    if (output) {
      try { await output.cancel(); } catch { /* not started or already finished */ }
    }
    if (out) await out.discard();
    if (signal?.aborted) throw new MuxCancelledError();
    throw err;
  } finally {
    signal?.removeEventListener("abort", onAbort);
    for (const s of inputs) {
      try { s.input.dispose(); } catch { /* ignore */ }
    }
  }
}

/** Video from one Blob, audio from another, into a single MP4 (or WebM). */
export function mergeTracks(videoBlob, audioBlob, options) {
  return mux(
    [
      { blob: videoBlob, keep: "video" },
      { blob: audioBlob, keep: "audio" },
    ],
    options
  );
}

/** Copy the primary video and audio tracks of one file into MP4 (e.g. from MPEG-TS). */
export function remuxToMp4(blob, options) {
  return mux([{ blob, keep: "both" }], options);
}

// Browsers cannot encode MP3 themselves; Mediabunny's MP3 extension brings LAME
// compiled to WebAssembly. Loaded on first use only (about 860 KB).
const MP3_BITRATE = 192000; // well above typical 128 kbps sources, so little is lost
let mp3Ready = null;
function loadMp3Encoder() {
  if (!mp3Ready) {
    globalThis[Symbol.for("@mediabunny/mp3-encoder:workerUrl")] =
      new URL("./mediabunny-mp3-encoder.worker.js", import.meta.url).href;
    mp3Ready = import("./mediabunny-mp3-encoder.min.mjs").then((m) => m.registerMp3Encoder());
  }
  return mp3Ready;
}

/** Convert the audio of any file Mediabunny reads (M4A, MP4, WebM, TS...) to MP3. */
export async function toMp3(blob, { signal, onProgress } = {}) {
  if (signal?.aborted) throw new MuxCancelledError();
  await loadMp3Encoder();
  const input = openInput(blob);
  const target = new BufferTarget();
  const output = new Output({ format: new Mp3OutputFormat(), target });
  let conversion = null;
  const onAbort = () => conversion?.cancel().catch(() => {});
  signal?.addEventListener("abort", onAbort, { once: true });
  try {
    if (!(await input.getPrimaryAudioTrack())) throw new Error("no audio track found");
    conversion = await Conversion.init({
      input,
      output,
      video: { discard: true },
      audio: { codec: "mp3", bitrate: MP3_BITRATE },
      showWarnings: false,
    });
    const lost = conversion.discardedTracks.filter((d) => d.track.type === "audio");
    if (lost.length) throw new Error(`cannot convert the audio to MP3 (${lost[0].reason})`);
    conversion.onProgress = (p) => onProgress?.(p);
    await conversion.execute();
    if (signal?.aborted) throw new MuxCancelledError();
    return { blob: new Blob([target.buffer], { type: "audio/mpeg" }), storage: "memory" };
  } catch (err) {
    if (signal?.aborted) throw new MuxCancelledError();
    throw err;
  } finally {
    signal?.removeEventListener("abort", onAbort);
    try { input.dispose(); } catch { /* ignore */ }
  }
}

/** Keep only the audio track, as an .m4a file (or audio-only WebM). */
export function extractAudio(blob, options) {
  const mime = options?.format === "webm" ? "audio/webm" : "audio/mp4";
  return mux([{ blob, keep: "audio" }], { ...options, mime });
}
