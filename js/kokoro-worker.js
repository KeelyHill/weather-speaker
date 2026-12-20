// Web Worker that runs kokoro-js (section 9). Messages in:
//   { id, type: "load" }  { id, type: "generate", text, voice }
// Messages out:
//   { type: "progress", loaded, total }  { type: "log", message }
//   { id, type: "ready", voices, device, dtype }
//   { id, type: "audio", samples, samplingRate }
//   { id, type: "error", stage, step, name, message, raw, stack } (see errorReply in worker-shared.js)

import { log, describe, withStack, errorReply, createQueue, postProgress, logUncaughtErrors } from "./worker-shared.js";

const KOKORO_MODULE = "https://cdn.jsdelivr.net/npm/kokoro-js@1.2.1/dist/kokoro.web.js";

const MODEL_ID = "onnx-community/Kokoro-82M-v1.0-ONNX";
// WebGPU is switched off for now: every load uses WASM + q4. Set to true to try WebGPU + fp16 again.
const TRY_WEBGPU = false;

let tts = null;
let runtime = { device: null, dtype: null };
const files = new Map(); // file -> { loaded, total }

const enqueue = createQueue(); // one generate() at a time

logUncaughtErrors();

function reportProgress(event) {
  if (event.status !== "progress" || !event.file) return;
  files.set(event.file, { loaded: event.loaded ?? 0, total: event.total ?? 0 });
  postProgress(files.values());
}

// Safari (WebKit) refuses a module worker's static `import` of a cross-origin script when the
// page is cross-origin isolated (COEP require-corp), even though jsDelivr sends CORS and CORP
// headers: https://bugs.webkit.org/show_bug.cgi?id=261734. fetch() is allowed, so download the
// bundle and import it from a same-origin blob: URL. kokoro.web.js is a single file with no
// imports of its own, so nothing in it resolves relative to its URL. The blob URL is kept,
// not revoked, because the bundled onnxruntime may look at import.meta.url later.
let kokoroModule = null;
function importKokoro() {
  kokoroModule ??= (async () => {
    const response = await fetch(KOKORO_MODULE);
    if (!response.ok) throw new Error(`could not download kokoro-js (HTTP ${response.status})`);
    const blob = new Blob([await response.text()], { type: "text/javascript" });
    return import(URL.createObjectURL(blob));
  })().catch((err) => {
    kokoroModule = null; // allow a retry
    throw err;
  });
  return kokoroModule;
}

async function hasWebGpu() {
  if (!TRY_WEBGPU) return false;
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
  let KokoroTTS;
  try {
    ({ KokoroTTS } = await importKokoro());
  } catch (err) {
    log(`loading kokoro-js failed: ${withStack(err)}`);
    throw err;
  }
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
      const audio = await enqueue(async () => {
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
      postMessage({ id, type: "audio", samples: audio.audio, samplingRate: audio.sampling_rate }, [audio.audio.buffer]);
    }
  } catch (err) {
    postMessage(errorReply(id, err, type));
  }
});
