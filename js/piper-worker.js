// Web Worker that runs Piper TTS. Messages in:
//   { id, type: "load", voice }  { id, type: "generate", text, voice }
// Messages out:
//   { type: "progress", loaded, total }  { type: "log", message }
//   { id, type: "ready", voices: [{ value, label }], device, dtype }
//   { id, type: "audio", samples, samplingRate }  { id, type: "error", message, stack }
//
// Two pieces, both pinned CDN modules, no server:
//   - piper-phonemize (espeak-ng compiled to WASM): text -> phoneme ids
//   - onnxruntime-web (WASM): phoneme ids -> samples, using a Piper voice model
// Large downloads go through the Cache API, so they happen once and work offline after.
// Only one voice model is kept in memory at a time; switching voices reloads from the cache.

const ORT_BASE = "https://cdn.jsdelivr.net/npm/onnxruntime-web@1.22.0/dist/";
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
let queue = Promise.resolve(); // loads and generates run one at a time

const log = (message) => postMessage({ type: "log", message });
const describe = (err) => (err instanceof Error ? `${err.name}: ${err.message}` : String(err));
const withStack = (err) => (err?.stack ? `${describe(err)}\n${err.stack}` : describe(err));
const enqueue = (task) => {
  const run = queue.then(task);
  queue = run.catch(() => {});
  return run;
};

// Errors outside a message handler (module load failures, unhandled promise rejections)
// would otherwise vanish or show up as an empty "worker crashed" line on the page.
self.addEventListener("error", (e) => {
  log(`uncaught error: ${e.message} at ${e.filename}:${e.lineno}:${e.colno}`);
});
self.addEventListener("unhandledrejection", (e) => {
  log(`unhandled rejection: ${withStack(e.reason)}`);
});

/** One overall percentage for everything a single load downloads. */
function reportProgress(progress) {
  let loaded = 0;
  let total = 0;
  for (const f of progress.values()) {
    loaded += f.loaded;
    total += f.total;
  }
  postMessage({ type: "progress", loaded, total });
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
    const [wasm, data] = await Promise.all([
      fetchFile(PHONEMIZER_WASM, progress),
      fetchFile(PHONEMIZER_DATA, progress),
    ]);
    const ort = await import(`${ORT_BASE}ort.wasm.min.mjs`);
    ort.env.wasm.wasmPaths = ORT_BASE;
    // Without cross-origin isolation (serve.py sets it) ORT quietly falls back to one thread.
    ort.env.wasm.numThreads = Math.min(4, self.navigator.hardwareConcurrency || 1);
    const phonemize = await createPhonemizer(URL.createObjectURL(wasm), URL.createObjectURL(data));
    log(`runtime ready (threads: ${ort.env.wasm.numThreads})`);
    return { ort, phonemize };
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
  const [model, configBlob] = await Promise.all([fetchFile(spec.model, progress), fetchFile(spec.config, progress)]);
  const { ort } = await runtime;
  const config = JSON.parse(await configBlob.text());
  const session = await ort.InferenceSession.create(await model.arrayBuffer(), { executionProviders: ["wasm"] });
  log(`${id} ready in ${Math.round(performance.now() - started)} ms`);
  return { session, config };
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
  const ids = phonemize(text, config.espeak?.voice ?? "en-us");
  const { noise_scale: noise = 0.667, length_scale: length = 1, noise_w: noiseW = 0.8 } = config.inference ?? {};
  const feeds = {
    input: new ort.Tensor("int64", BigInt64Array.from(ids, BigInt), [1, ids.length]),
    input_lengths: new ort.Tensor("int64", BigInt64Array.of(BigInt(ids.length)), [1]),
    scales: new ort.Tensor("float32", Float32Array.of(noise, length, noiseW), [3]),
  };
  const { output } = await session.run(feeds);
  // Copy: output.data may be backed by memory we can't transfer.
  return { samples: normalize(Float32Array.from(output.data)), samplingRate: config.audio?.sample_rate ?? 22050 };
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
          log(`${tag} generated ${audio.samples.length} samples in ${Math.round(performance.now() - started)} ms: ${JSON.stringify(preview)}`);
          return audio;
        } catch (err) {
          log(`${tag} generate failed after ${Math.round(performance.now() - started)} ms: ${JSON.stringify(preview)}\n${withStack(err)}`);
          throw err;
        }
      });
      postMessage({ id, type: "audio", samples, samplingRate }, [samples.buffer]);
    }
  } catch (err) {
    postMessage({ id, type: "error", message: err?.message ?? String(err), stack: err?.stack });
  }
});
