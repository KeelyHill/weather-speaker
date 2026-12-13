// Web Worker that runs kokoro-js (section 9). Messages in:
//   { id, type: "load" }  { id, type: "generate", text, voice }
// Messages out:
//   { type: "progress", loaded, total }  { type: "log", message }
//   { id, type: "ready", voices, device, dtype }
//   { id, type: "audio", samples, samplingRate }  { id, type: "error", message, stack }

import { KokoroTTS } from "https://cdn.jsdelivr.net/npm/kokoro-js@1.2.1/dist/kokoro.web.js";

const MODEL_ID = "onnx-community/Kokoro-82M-v1.0-ONNX";

let tts = null;
let runtime = { device: null, dtype: null };
let queue = Promise.resolve(); // one generate() at a time
const files = new Map(); // file -> { loaded, total }

const log = (message) => postMessage({ type: "log", message });
const describe = (err) => (err instanceof Error ? `${err.name}: ${err.message}` : String(err));
const withStack = (err) => (err?.stack ? `${describe(err)}\n${err.stack}` : describe(err));

// Errors outside a message handler (module load failures, unhandled promise rejections)
// would otherwise vanish or show up as an empty "worker crashed" line on the page.
self.addEventListener("error", (e) => {
  log(`uncaught error: ${e.message} at ${e.filename}:${e.lineno}:${e.colno}`);
});
self.addEventListener("unhandledrejection", (e) => {
  log(`unhandled rejection: ${withStack(e.reason)}`);
});

function reportProgress(event) {
  if (event.status !== "progress" || !event.file) return;
  files.set(event.file, { loaded: event.loaded ?? 0, total: event.total ?? 0 });
  let loaded = 0;
  let total = 0;
  for (const f of files.values()) {
    loaded += f.loaded;
    total += f.total;
  }
  postMessage({ type: "progress", loaded, total });
}

async function hasWebGpu() {
  return false;
  try {
    return Boolean(self.navigator.gpu && (await self.navigator.gpu.requestAdapter()));
  } catch (err) {
    log(`WebGPU check failed: ${describe(err)}`);
    return false;
  }
}

async function load() {
  if (tts) return tts;
  postMessage({ type: "progress", loaded: 0, total: 0 });
  const webgpu = await hasWebGpu();
  runtime = { device: webgpu ? "webgpu" : "wasm", dtype: webgpu ? "fp16" : "q4" };
  log(`WebGPU ${webgpu ? "available" : "not available"}; using ${runtime.device} + ${runtime.dtype}`);
  log(`loading ${MODEL_ID}...`);
  const started = performance.now();
  try {
    tts = await KokoroTTS.from_pretrained(MODEL_ID, { ...runtime, progress_callback: reportProgress });
  } catch (err) {
    log(`from_pretrained failed on ${runtime.device} + ${runtime.dtype}: ${withStack(err)}`);
    throw err;
  }
  log(`model loaded in ${Math.round(performance.now() - started)} ms`);
  return tts;
}

function voiceOptions(model) {
  return Object.entries(model.voices)
    .filter(([id]) => id.startsWith("a") || id.startsWith("b")) // English voices
    .map(([id, v]) => ({ value: id, label: `${id} (${v.overallGrade ?? "?"})` }));
}

self.addEventListener("message", async ({ data }) => {
  const { id, type } = data;
  try {
    if (type === "load") {
      postMessage({ id, type: "ready", voices: voiceOptions(await load()), ...runtime });
    } else if (type === "generate") {
      const run = queue.then(async () => {
        const model = await load();
        const preview = data.text.length > 60 ? `${data.text.slice(0, 60)}...` : data.text;
        const tag = `[#${id}]`;
        log(`${tag} generating ${data.text.length} chars with voice ${data.voice}: ${JSON.stringify(preview)}`);
        const started = performance.now();
        try {
          const audio = await model.generate(data.text, { voice: data.voice });
          log(`${tag} generated ${audio.audio.length} samples in ${Math.round(performance.now() - started)} ms: ${JSON.stringify(preview)}`);
          return audio;
        } catch (err) {
          log(`${tag} generate failed after ${Math.round(performance.now() - started)} ms: ${JSON.stringify(preview)}\n${withStack(err)}`);
          throw err;
        }
      });
      queue = run.catch(() => {});
      const audio = await run;
      postMessage({ id, type: "audio", samples: audio.audio, samplingRate: audio.sampling_rate }, [audio.audio.buffer]);
    }
  } catch (err) {
    postMessage({ id, type: "error", message: err?.message ?? String(err), stack: err?.stack });
  }
});
