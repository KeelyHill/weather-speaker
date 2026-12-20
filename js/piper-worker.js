// Web Worker that runs Piper TTS. Messages in:
//   { id, type: "load", voice }  { id, type: "generate", text, voice }
// Messages out:
//   { type: "progress", loaded, total }  { type: "log", message }
//   { id, type: "ready", voices: [{ value, label }], device, dtype }
//   { id, type: "audio", samples, samplingRate }
//   { id, type: "error", stage, step, name, message, raw, stack } (see errorReply in worker-shared.js)
//
// Two pieces, both pinned CDN modules, no server:
//   - piper-phonemize (espeak-ng compiled to WASM): text -> phoneme ids
//   - onnxruntime-web (WASM): phoneme ids -> samples, using a Piper voice model
// Large downloads go through the Cache API, so they happen once and work offline after.
// Only one voice model is kept in memory at a time; switching voices reloads from the cache.

import { log, describe, withStack, atStep, errorReply, createQueue, postProgress, logUncaughtErrors } from "./worker-shared.js";

const ORT_BASE = "https://cdn.jsdelivr.net/npm/onnxruntime-web@1.22.0/dist/";
// Fallback for devices that can't start the one above. Since 1.19 ORT ships only a multithreaded
// build, whose shared WebAssembly memory reserves its 4 GB maximum up front; older iPads (and
// other low-memory devices) refuse that with "RangeError: Out of memory" before anything runs.
// 1.18 still has a single-threaded build with ordinary, growable memory.
const ORT_FALLBACK_BASE = "https://cdn.jsdelivr.net/npm/onnxruntime-web@1.18.0/dist/";
const PHONEMIZE_MODULE = "https://cdn.jsdelivr.net/npm/@diffusionstudio/vits-web@1.0.3/dist/piper-DeOu3H9E.js";
const PHONEMIZE_BASE = "https://cdn.jsdelivr.net/npm/@diffusionstudio/piper-wasm@1.0.0/build/piper_phonemize";
const VOICE_BASE = "https://huggingface.co/rhasspy/piper-voices/resolve/main/en/en_US";
const CACHE_NAME = "weather-speaker-piper-v1";

// Sizes are fallbacks for the progress bar when a CDN hides Content-Length from CORS.
const file = (url, type, size) => ({ url, type, size });
const PHONEMIZER_WASM = file(`${PHONEMIZE_BASE}.wasm`, "application/wasm", 635212);
const PHONEMIZER_DATA = file(`${PHONEMIZE_BASE}.data`, "application/octet-stream", 18077249);

/** Piper voices (all single-speaker), in dropdown order. The first is the default. */
const VOICES = {
  "en_US-norman-medium": voice("Norman (US, medium)", "norman/medium/en_US-norman-medium", 63531379, 4968),
  "en_US-ljspeech-high": voice("LJSpeech (US, high)", "ljspeech/high/en_US-ljspeech-high", 114199011, 4970),
  "en_US-ryan-high": voice("Ryan (US, high)", "ryan/high/en_US-ryan-high", 120786792, 4166),
};

function voice(label, path, modelSize, configSize) {
  return {
    label,
    model: file(`${VOICE_BASE}/${path}.onnx`, "application/octet-stream", modelSize),
    config: file(`${VOICE_BASE}/${path}.onnx.json`, "application/json", configSize),
  };
}

const MIN_PEAK = 0.01; // Piper itself never boosts anything quieter than this
const TARGET_PEAK = 0.9;

let shared = null; // Promise of { ort, phonemize }: the same for every voice
let current = null; // { id, promise of { session, config } }: the one voice in memory

const enqueue = createQueue(); // loads and generates run one at a time

logUncaughtErrors();

/** One overall percentage for everything a single load downloads. */
function reportProgress(progress) {
  postProgress(progress.values());
}

async function readWithProgress(res, spec, progress) {
  const entry = progress.get(spec.url);
  const length = Number(res.headers.get("Content-Length")) || 0;
  if (length) entry.total = length;
  const chunks = [];
  let lastReport = 0;
  const reader = res.body.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    entry.loaded += value.length;
    const now = performance.now();
    if (now - lastReport > 100) {
      lastReport = now;
      reportProgress(progress);
    }
  }
  entry.total = entry.loaded; // exact now, whatever the estimate was
  reportProgress(progress);
  return new Blob(chunks, { type: spec.type });
}

/** Returns the file as a Blob: from the cache if present, otherwise downloaded (with progress) and cached. */
async function fetchFile(spec, progress) {
  const cache = await caches.open(CACHE_NAME);
  const hit = await cache.match(spec.url);
  if (hit) {
    const blob = await hit.blob();
    const entry = progress.get(spec.url);
    entry.loaded = entry.total = blob.size;
    reportProgress(progress);
    return blob.type === spec.type ? blob : new Blob([blob], { type: spec.type });
  }
  const res = await fetch(spec.url);
  if (!res.ok) throw new Error(`Download failed (${res.status} ${res.statusText}): ${spec.url}`);
  const blob = await readWithProgress(res, spec, progress);
  try {
    await cache.put(spec.url, new Response(blob, { headers: { "Content-Type": spec.type } }));
  } catch (err) {
    log(`could not cache ${spec.url} (it will download again next time): ${describe(err)}`);
  }
  return blob;
}

async function createPhonemizer(wasmUrl, dataUrl) {
  const { createPiperPhonemize } = await import(PHONEMIZE_MODULE);
  let lines = [];
  const module = await createPiperPhonemize({
    print: (line) => lines.push(line),
    printErr: (line) => log(`phonemizer: ${line}`),
    locateFile: (name) => (name.endsWith(".wasm") ? wasmUrl : name.endsWith(".data") ? dataUrl : name),
  });
  return (text, espeakVoice) => {
    lines = [];
    const input = JSON.stringify([{ text: text.trim() }]);
    module.callMain(["-l", espeakVoice, "--input", input, "--espeak_data", "/espeak-ng-data"]);
    const ids = lines.map((line) => JSON.parse(line).phoneme_ids).find((v) => v?.length);
    if (!ids) throw new Error(`The phonemizer produced nothing for ${JSON.stringify(text)}`);
    return ids;
  };
}

/** The phonemizer and ONNX runtime: loaded once, with the first voice's progress. */
function loadShared(progress) {
  shared ??= (async () => {
    const [wasm, data] = await atStep("downloading the phonemizer", () => Promise.all([
      fetchFile(PHONEMIZER_WASM, progress),
      fetchFile(PHONEMIZER_DATA, progress),
    ]));
    // Without cross-origin isolation (serve.py sets it) ORT quietly falls back to one thread.
    const ort = await atStep("loading onnxruntime-web",
      () => importOrt(ORT_BASE, "ort.wasm.min.mjs", Math.min(4, self.navigator.hardwareConcurrency || 1)));
    const phonemize = await atStep("starting the phonemizer",
      () => createPhonemizer(URL.createObjectURL(wasm), URL.createObjectURL(data)));
    log(`runtime loaded (threads: ${ort.env.wasm.numThreads}); it starts with the first voice`);
    // ort is replaced by the fallback runtime if this one can't start.
    return { ort, phonemize, fallback: false };
  })().catch((err) => {
    shared = null; // allow a retry
    throw err;
  });
  return shared;
}

async function loadVoiceFiles(id) {
  const spec = VOICES[id];
  const progress = new Map();
  const specs = [spec.model, spec.config];
  if (!shared) specs.push(PHONEMIZER_WASM, PHONEMIZER_DATA);
  for (const s of specs) progress.set(s.url, { loaded: 0, total: s.size });
  reportProgress(progress);

  const started = performance.now();
  log(`loading ${id}...`);
  const runtime = loadShared(progress);
  const [model, configBlob] = await atStep(`downloading voice ${id}`,
    () => Promise.all([fetchFile(spec.model, progress), fetchFile(spec.config, progress)]));
  const rt = await runtime;
  const config = await atStep(`reading voice ${id}'s config`, async () => JSON.parse(await configBlob.text()));
  const bytes = await atStep(`reading voice ${id}'s model file`, async () => new Uint8Array(await model.arrayBuffer()));
  let session;
  try {
    session = await atStep(`starting voice ${id} in onnxruntime-web`, () => createSession(rt.ort, bytes));
  } catch (err) {
    // ORT can't retry a failed start, so a fallback needs its own copy of the library.
    if (rt.fallback || !/no available backend/i.test(err?.message ?? "")) throw err;
    log(`runtime could not start (${describe(err)}); retrying with single-threaded onnxruntime-web 1.18`);
    rt.ort = await atStep("loading fallback onnxruntime-web 1.18", () => importOrt(ORT_FALLBACK_BASE, "esm/ort.wasm.min.js", 1));
    rt.fallback = true;
    session = await atStep(`starting voice ${id} in fallback onnxruntime-web 1.18`, () => createSession(rt.ort, bytes));
  }
  log(`${id} ready in ${Math.round(performance.now() - started)} ms (threads: ${rt.ort.env.wasm.numThreads}${rt.fallback ? ", fallback runtime" : ""})`);
  return { session, config };
}

function createSession(ort, bytes) {
  // No memory arena or pattern: chunks differ in length, and the arena keeps (and fragments)
  // the largest buffers it ever needed. WASM memory never shrinks, so on iPhone that runs out.
  return ort.InferenceSession.create(bytes, {
    executionProviders: ["wasm"],
    enableCpuMemArena: false,
    enableMemPattern: false,
  });
}

async function importOrt(base, file, numThreads) {
  const ort = await import(`${base}${file}`);
  ort.env.wasm.wasmPaths = base;
  ort.env.wasm.numThreads = numThreads;
  return ort;
}

/** Must run inside the queue: it swaps the in-memory voice. */
async function useVoice(id) {
  if (!VOICES[id]) throw new Error(`Unknown voice "${id}"`);
  if (current?.id !== id) {
    const previous = current;
    current = null;
    await previous?.promise.then(({ session }) => session.release(), () => {});
    current = { id, promise: loadVoiceFiles(id) };
    current.promise.catch(() => {
      if (current?.id === id) current = null; // allow a retry
    });
  }
  const [{ session, config }, { ort, phonemize }] = await Promise.all([current.promise, shared]);
  return { session, config, ort, phonemize };
}

/** Piper scales each utterance so its peak is at full volume. We do the same, a little under full. */
function normalize(samples) {
  let peak = 0;
  for (const v of samples) if (Math.abs(v) > peak) peak = Math.abs(v);
  const gain = TARGET_PEAK / Math.max(MIN_PEAK, peak);
  for (let i = 0; i < samples.length; i++) samples[i] *= gain;
  return samples;
}

async function synthesize(text, voiceId) {
  const { session, config, ort, phonemize } = await useVoice(voiceId);
  const ids = await atStep(`turning ${text.length} chars into phonemes`, () => phonemize(text, config.espeak?.voice ?? "en-us"));
  const { noise_scale: noise = 0.667, length_scale: length = 1, noise_w: noiseW = 0.8 } = config.inference ?? {};
  const feeds = {
    input: new ort.Tensor("int64", BigInt64Array.from(ids, BigInt), [1, ids.length]),
    input_lengths: new ort.Tensor("int64", BigInt64Array.of(BigInt(ids.length)), [1]),
    scales: new ort.Tensor("float32", Float32Array.of(noise, length, noiseW), [3]),
  };
  const where = `running the voice model on ${ids.length} phoneme ids (${text.length} chars)`;
  const { output } = await atStep(where, () => session.run(feeds));
  // Copy: output.data may be backed by memory we can't transfer.
  const samples = normalize(Float32Array.from(output.data));
  output.dispose?.(); // free the output tensor now, not whenever GC gets to it
  return { samples, samplingRate: config.audio?.sample_rate ?? 22050, phonemes: ids.length };
}

const voiceOptions = () => Object.entries(VOICES).map(([value, { label }]) => ({ value, label }));

self.addEventListener("message", async ({ data }) => {
  const { id, type } = data;
  try {
    if (type === "load") {
      await enqueue(async () => {
        try {
          await useVoice(data.voice);
        } catch (err) {
          log(`load failed: ${withStack(err)}`);
          throw err;
        }
      });
      postMessage({ id, type: "ready", voices: voiceOptions(), device: "wasm", dtype: "fp32" });
    } else if (type === "generate") {
      const preview = data.text.length > 60 ? `${data.text.slice(0, 60)}...` : data.text;
      const tag = `[#${id}]`;
      const { samples, samplingRate } = await enqueue(async () => {
        const started = performance.now();
        try {
          const audio = await synthesize(data.text, data.voice);
          log(`${tag} generated ${audio.samples.length} samples from ${audio.phonemes} phoneme ids in ${Math.round(performance.now() - started)} ms: ${JSON.stringify(preview)}`);
          return audio;
        } catch (err) {
          log(`${tag} generate failed after ${Math.round(performance.now() - started)} ms: ${JSON.stringify(preview)}\n${withStack(err)}`);
          throw err;
        }
      });
      postMessage({ id, type: "audio", samples, samplingRate }, [samples.buffer]);
    }
  } catch (err) {
    postMessage(errorReply(id, err, type));
  }
});
