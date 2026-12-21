// Voice providers as plain objects, in slider order (6.2). Nothing outside a
// provider's own object knows anything about its service.

import { createAudioClip, createSpeechClip } from "./player.js";

/**
 * @typedef {Object} ProviderSetting
 * @property {string} key
 * @property {string} label
 * @property {"text"|"password"|"select"} type
 * @property {string} default
 * @property {string} [helpUrl]
 * @property {string} [placeholder]
 *
 * @typedef {Object} CheckResult
 * @property {boolean|null} ok   true = ready, false = failed, null = nothing to show yet (bulb off)
 * @property {string} detail     status text for the panel / bulb title
 *
 * @typedef {Object} VoiceProvider
 * @property {string} id
 * @property {[string, string]} label                 two lines on the slider
 * @property {string} about                          one-line blurb on its settings panel: how it works
 * @property {{text: string, href: string}} aboutLink   the part of `about` that links to the product's page
 * @property {ProviderSetting[]} settings
 * @property {number} maxChars                        chunk size (5.2)
 * @property {boolean} [instant]                      check/synthesis never blink the bulb
 * @property {string} [prepareLabel]                  button text when prepare() exists
 * @property {(settings: object) => string|null} cacheKey   null = never cache
 * @property {(settings: object, signal?: AbortSignal) => Promise<CheckResult>} check
 * @property {(settings: object, hooks: { signal?: AbortSignal,
 *   onProgress?: (p: { fraction: number|null, text: string }) => void })
 *   => Promise<{ options?: Record<string, {value: string, label: string}[]> }|void>} [prepare]
 * @property {() => void} [unlock]                    runs inside the play click (6.3)
 * @property {(texts: string[]) => string} [estimate] what reading these chunk texts would cost, for its panel
 * @property {(text: string, settings: object, ctx: { signal: AbortSignal,
 *   audio: typeof import("./audio.js") }) => Promise<import("./player.js").Clip>} createClip
 */

function abortError() {
  return new DOMException("Aborted", "AbortError");
}

async function responseDetail(res) {
  try {
    const body = await res.json();
    const detail = body?.detail?.message ?? body?.detail ?? body?.message;
    if (typeof detail === "string") return `${res.status}: ${detail}`;
  } catch {
    /* not JSON */
  }
  return `${res.status} ${res.statusText}`.trim();
}

// ---------------------------------------------------------------- Classic

const hasSpeech = () => "speechSynthesis" in globalThis && "SpeechSynthesisUtterance" in globalThis;

function loadSpeechVoices() {
  const voices = speechSynthesis.getVoices();
  if (voices.length) return Promise.resolve(voices);
  return new Promise((resolve) => {
    const done = () => resolve(speechSynthesis.getVoices());
    speechSynthesis.addEventListener("voiceschanged", done, { once: true });
    setTimeout(done, 1000);
  });
}

function pickSpeechVoice(voices) {
  const english = voices.filter((v) => v.lang?.toLowerCase().startsWith("en"));
  // "Ralph" is macOS-only; fall back to the default English voice.
  return voices.find((v) => v.name === "Ralph") ?? english.find((v) => v.default) ?? english[0] ?? null;
}

/** @type {VoiceProvider} */
const classic = {
  id: "classic",
  label: ["Classic", "Voice"],
  about: "Built into browser.\nInstant and free, but robotic.",
  aboutLink: { text: "Built into browser", href: "https://developer.mozilla.org/en-US/docs/Web/API/Web_Speech_API" },
  settings: [],
  maxChars: 200, // Chrome stops a single utterance after ~15 s
  instant: true,
  cacheKey: () => null,
  async check() {
    if (!hasSpeech()) return { ok: false, detail: "This browser has no speech synthesis." };
    const voice = pickSpeechVoice(await loadSpeechVoices());
    return { ok: true, detail: voice ? `Browser speech ready (${voice.name})` : "Browser speech ready" };
  },
  unlock() {
    // 6.3 item 3: WebKit accepts later utterances after one spoken in the gesture.
    if (!hasSpeech()) return;
    const primer = new SpeechSynthesisUtterance(" ");
    primer.volume = 0;
    speechSynthesis.speak(primer);
  },
  async createClip(text) {
    if (!hasSpeech()) throw new Error("This browser has no speech synthesis. Try another voice.");
    const voice = pickSpeechVoice(await loadSpeechVoices());
    return createSpeechClip(text, { voice, pitch: 1.2, volume: 1 });
  },
};

// ------------------------------------------------- Shared by local-model voices

const megabytes = (bytes) => Math.round(bytes / 1e6);

/** Peak level and count of NaN/Infinity samples: silent or broken output shows up here. */
function audioStats(samples) {
  let peak = 0;
  let nonFinite = 0;
  for (const v of samples) {
    if (!Number.isFinite(v)) nonFinite++;
    else if (Math.abs(v) > peak) peak = Math.abs(v);
  }
  return { peak, nonFinite };
}

// Only one model worker is kept alive at a time. Each one runs onnxruntime-web, whose threaded
// WASM build reserves a large block of shared memory up front; on iPhone Safari a second runtime
// (e.g. Kokoro while Piper's worker is still alive) fails with "RangeError: Out of memory". So
// starting one worker ends the other, and its provider loads again (from the cache) when needed.
// Crash log from iPhone (iOS 18.7, 2026-12-20), Piper loaded first, then Kokoro failed every retry:
//   [piper]  (worker) runtime loaded (threads: 4); it starts with the first voice
//   [piper]  (worker) en_US-norman-medium ready in 2570 ms (threads: 4)
//   [kokoro] (worker) WebGPU not available; using wasm + q4
//   [kokoro] (worker) from_pretrained failed on wasm + q4: Error: no available backend found.
//            ERR: [wasm] RangeError: Out of memory
let residentModel = null;
let unloadHandler = null;

/** Called with a provider id when its model worker is ended to free memory for another one. */
export function onModelUnloaded(handler) {
  unloadHandler = handler;
}

/**
 * The Error for a worker's { type: "error" } reply, e.g.
 * "Piper generate failed while running the voice model on 412 phoneme ids (380 chars): WasmException: ...".
 */
export function workerError(errorName, { stage, step, name, message, raw, stack }) {
  const what = `${errorName}${stage ? ` ${stage}` : ""} failed${step ? ` while ${step}` : ""}`;
  const kind = name && name !== "Error" ? `${name}: ` : "";
  return Object.assign(new Error(`${what}: ${kind}${message}`), { stage, step, raw, workerStack: stack });
}

/**
 * A module worker that runs a model off the main thread. Requests carry an id and the reply with
 * the same id settles the promise; "progress" and "log" messages are handled here.
 * @param {string} name   shown in console logs
 * @param {string} file   worker script, relative to this module
 * @param {object} [options]
 * @param {string} [options.errorName]  shown in error messages (defaults to name)
 * @param {string} [options.providerId]  passed to the onModelUnloaded handler
 * @param {() => void} [options.onUnload]  resets the provider's state when the worker is ended
 */
function createModelWorker(name, file, { errorName = name, providerId = name, onUnload } = {}) {
  const state = { worker: null, nextId: 1, pending: new Map(), onProgress: null, loggedStep: -1 };
  const log = (...args) => console.log(`[${name} ${new Date().toLocaleTimeString([], { hour12: false })}]`, ...args);

  function start() {
    const worker = new Worker(new URL(file, import.meta.url), { type: "module" });
    worker.addEventListener("message", ({ data }) => {
      if (data.type === "progress") {
        const fraction = data.total ? data.loaded / data.total : null;
        const text = fraction == null ? "Loading model..."
          : `Downloading ${Math.floor(fraction * 100)}% (${megabytes(data.loaded)} / ${megabytes(data.total)} MB)`;
        const step = fraction == null ? -1 : Math.floor(fraction * 10);
        if (step !== state.loggedStep) {
          state.loggedStep = step;
          log(text);
        }
        state.onProgress?.({ fraction, text });
        return;
      }
      if (data.type === "log") {
        log("(worker)", data.message);
        return;
      }
      const waiter = state.pending.get(data.id);
      if (!waiter) return;
      state.pending.delete(data.id);
      if (data.type === "error") {
        const err = workerError(errorName, data);
        log(`worker error: ${err.message}`, data.raw !== undefined ? `\nraw thrown value: ${data.raw}` : "",
          `\nworker stack:\n${data.stack ?? "(none)"}`);
        waiter.reject(err);
      } else waiter.resolve(data);
    });
    worker.addEventListener("error", (e) => {
      log("worker crashed:", e.message, e.filename, e.lineno, e.error?.stack ?? "");
      const err = new Error(`${errorName} worker failed: ${e.message || "could not start"}`);
      state.pending.forEach((w) => w.reject(err));
      state.pending.clear();
    });
    return worker;
  }

  const model = {
    errorName,
    log,
    setProgressHandler(handler) {
      state.onProgress = handler;
    },
    ask(message) {
      const id = state.nextId++;
      return new Promise((resolve, reject) => {
        state.pending.set(id, { resolve, reject });
        if (!state.worker) {
          if (residentModel && residentModel !== model) residentModel.unload(errorName);
          state.worker = start();
          residentModel = model;
        }
        state.worker.postMessage({ ...message, id });
      });
    },
    /** Ends the worker and frees its memory; the next ask() starts a fresh one. */
    unload(forName) {
      if (!state.worker) return;
      log(`unloading to free memory for ${forName}`);
      state.worker.terminate();
      state.worker = null;
      state.loggedStep = -1;
      if (residentModel === model) residentModel = null;
      const err = Object.assign(new Error(`${errorName} was unloaded to free memory for ${forName}`), { unloaded: true });
      state.pending.forEach((w) => w.reject(err));
      state.pending.clear();
      onUnload?.();
      unloadHandler?.(providerId);
    },
  };
  return model;
}

/**
 * Asks a model worker for one chunk's samples, logs timing and level, and rejects output that is
 * empty, silent, or broken (NaN).
 * @param {string} where  added to the error message, e.g. " on wasm/q4" (or "")
 */
async function generateSamples(model, text, voice, where = "") {
  const started = performance.now();
  model.log(`generate (${text.length} chars, voice ${voice}):`, text);
  const { samples, samplingRate } = await model.ask({ type: "generate", text, voice });
  const { peak, nonFinite } = audioStats(samples);
  model.log(`  done in ${Math.round(performance.now() - started)} ms: ${samples.length} samples, `
    + `${(samples.length / samplingRate).toFixed(1)} s at ${samplingRate} Hz, peak ${peak.toFixed(3)}, `
    + `${nonFinite} bad samples`);
  if (nonFinite > 0 || peak === 0 || samples.length === 0) {
    throw new Error(`${model.errorName} produced ${samples.length === 0 ? "no" : nonFinite ? "broken (NaN)" : "silent"} audio${where}. `
      + "See the browser console for details.");
  }
  return { samples, samplingRate };
}

// ------------------------------------------------------------------ Piper

// The worker keeps one voice model in memory. `loaded` is the voice it holds now; `loading` is a
// load in flight. The voice list comes from the worker, like Kokoro's.
const piperState = {
  model: createModelWorker("piper", "./piper-worker.js", {
    errorName: "Piper",
    onUnload: () => Object.assign(piperState, { loaded: null, loading: null }),
  }),
  loaded: null, loading: null, options: null,
};

const PIPER_PAUSE_DEFAULT_S = 0.1; // shorter than native Piper's 0.2 s between sentences
const PIPER_PAUSE_MAX_S = 5;

/** Blank or unreadable input falls back to the default; anything else is clamped to 0..max. */
function piperPauseSeconds(value) {
  const seconds = Number.parseFloat(value);
  return Number.isFinite(seconds) ? Math.min(Math.max(seconds, 0), PIPER_PAUSE_MAX_S) : PIPER_PAUSE_DEFAULT_S;
}

/** The same samples followed by `seconds` of silence, so the player's next chunk starts after the pause. */
function withTrailingSilence(samples, samplingRate, seconds) {
  const padded = new Float32Array(samples.length + Math.round(seconds * samplingRate));
  padded.set(samples);
  return padded;
}

/** @type {VoiceProvider} */
const piper = {
  id: "piper",
  label: ["Piper", "Voice"],
  about: "Runs locally after a one-time download (~100–150 MB).\nFree and offline, medium quality.",
  aboutLink: { text: "Runs locally", href: "https://github.com/OHF-Voice/piper1-gpl" },
  settings: [
    { key: "voice", label: "Voice", type: "select", default: "en_US-norman-medium",
      helpUrl: "https://rhasspy.github.io/piper-samples/" },
    { key: "pauseSeconds", label: "Pause between chunks (seconds)", type: "text",
      default: String(PIPER_PAUSE_DEFAULT_S), placeholder: String(PIPER_PAUSE_DEFAULT_S) },
  ],
  // Chunk size in characters. Keep it small: Piper's memory use grows with chunk length (the text
  // encoder's attention grows with its square), and 2000 ran iPhone Safari out of memory.
  maxChars: 400,
  prepareLabel: "Download",
  cacheKey: () => null, // local and free: never cached
  async check(settings) {
    return piperState.loaded === settings.voice ? { ok: true, detail: "Ready" } : { ok: null, detail: "Not loaded" };
  },
  prepare(settings, { onProgress } = {}) {
    const { voice } = settings;
    const { log, ask, setProgressHandler } = piperState.model;
    if (onProgress) setProgressHandler(onProgress);
    if (piperState.loaded === voice) return Promise.resolve({ options: { voice: piperState.options } });
    if (piperState.loading?.voice === voice) return piperState.loading.promise;
    const started = performance.now();
    log(`loading voice ${voice}...`);
    const promise = ask({ type: "load", voice }).then(
      ({ voices }) => {
        piperState.loaded = voice;
        piperState.options = voices;
        log(`voice ${voice} ready in ${Math.round(performance.now() - started)} ms`);
        return { options: { voice: voices } };
      },
      (err) => {
        log("voice load failed:", err?.message ?? err);
        throw err; // the next prepare() starts a fresh load
      },
    );
    const entry = { voice, promise };
    piperState.loading = entry;
    const done = () => {
      if (piperState.loading === entry) piperState.loading = null;
    };
    promise.then(done, done);
    return promise;
  },
  async createClip(text, settings, { signal, audio }) {
    await piper.prepare(settings);
    if (signal.aborted) throw abortError();
    const { samples, samplingRate } = await generateSamples(piperState.model, text, settings.voice);
    if (signal.aborted) throw abortError();
    const padded = withTrailingSilence(samples, samplingRate, piperPauseSeconds(settings.pauseSeconds));
    return createAudioClip(audio.pcmBuffer(padded, samplingRate), audio);
  },
};

// ----------------------------------------------------------------- Kokoro

// The worker loads one model with every voice in it; `load` is that load's promise.
const kokoroState = {
  model: createModelWorker("kokoro", "./kokoro-worker.js", {
    errorName: "Kokoro",
    onUnload: () => Object.assign(kokoroState, { load: null, ready: false }),
  }),
  load: null, ready: false, device: null,
};

/** @type {VoiceProvider} */
const kokoro = {
  id: "kokoro",
  label: ["Kokoro", "Voice"],
  about: "Runs locally after a one-time download (~310 MB).\nFree and offline, good quality, but slower to generate.",
  aboutLink: { text: "Runs locally", href: "https://huggingface.co/hexgrad/Kokoro-82M" },
  settings: [{ key: "voice", label: "Voice", type: "select", default: "am_liam",
    helpUrl: "https://huggingface.co/onnx-community/Kokoro-82M-v1.0-ONNX#samples" }],
  maxChars: 250, // well under the 510-token context; tune by ear
  prepareLabel: "Download",
  cacheKey: () => null, // local and free: never cached
  async check() {
    return kokoroState.ready ? { ok: true, detail: "Ready" } : { ok: null, detail: "Not loaded" };
  },
  prepare(settings, { onProgress } = {}) {
    const { log, ask, setProgressHandler } = kokoroState.model;
    if (onProgress) setProgressHandler(onProgress);
    if (kokoroState.load) return kokoroState.load;
    const started = performance.now();
    log("loading model...");
    kokoroState.load = ask({ type: "load" }).then(
      ({ voices, device, dtype }) => {
        kokoroState.ready = true;
        kokoroState.device = `${device}/${dtype}`;
        log(`model ready in ${Math.round(performance.now() - started)} ms on ${device} (${dtype}), ${voices.length} voices`);
        return { options: { voice: voices } };
      },
      (err) => {
        log("model load failed:", err?.message ?? err);
        kokoroState.load = null; // allow a retry
        throw err;
      },
    );
    return kokoroState.load;
  },
  async createClip(text, settings, { signal, audio }) {
    await kokoro.prepare(settings);
    if (signal.aborted) throw abortError();
    const { samples, samplingRate } = await generateSamples(kokoroState.model, text, settings.voice, ` on ${kokoroState.device}`);
    if (signal.aborted) throw abortError();
    return createAudioClip(audio.pcmBuffer(samples, samplingRate), audio);
  },
};

// ------------------------------------------------------------- ElevenLabs

const ELEVENLABS_API = "https://api.elevenlabs.io/v1";
const ELEVENLABS_MODEL = "eleven_turbo_v2_5";
const ELEVENLABS_CREDITS_PER_CHAR = 0.5; // Turbo/Flash models; Multilingual v2/v3 cost 1 credit per character
const SPOKEN_CHARS_PER_MINUTE = 900; // ~150 words/min at ~6 characters per word
const ELEVENLABS_STABILITY = 0.5;
const ELEVENLABS_SIMILARITY = 0.5;

/** @type {VoiceProvider} */
const elevenlabs = {
  id: "elevenlabs",
  label: ["ElevenLabs", "Voice"],
  about: "Cloud API using your own ElevenLabs key.\nHighest quality and fast, but uses your account credits.",
  aboutLink: { text: "Cloud API", href: "https://elevenlabs.io/app/settings/api-keys" },
  settings: [
    { key: "apiKey", label: "API Key", type: "password", default: "",
      helpUrl: "https://elevenlabs.io/app/settings/api-keys", placeholder: "Enter your ElevenLabs API key" },
    { key: "voiceId", label: "Voice ID", type: "text", default: "CwhRBWXzGAHq8TQ4Fs17",
      helpUrl: "https://elevenlabs.io/app/voice-lab", placeholder: "e.g. 21m00Tcm4TlvDq8ikWAM" },
  ],
  maxChars: 40000,
  cacheKey: (s) => [s.voiceId, ELEVENLABS_MODEL, ELEVENLABS_STABILITY, ELEVENLABS_SIMILARITY].join("|"),
  async check(s, signal) {
    if (!s.apiKey) return { ok: null, detail: "No API key" };
    const res = await fetch(`${ELEVENLABS_API}/user`, { headers: { "xi-api-key": s.apiKey }, signal });
    if (!res.ok) return { ok: false, detail: `Key rejected (${await responseDetail(res)})` };
    const { character_count: used, character_limit: limit } = (await res.json()).subscription ?? {};
    const minutesLeft = Math.max(0, limit - used) / ELEVENLABS_CREDITS_PER_CHAR / SPOKEN_CHARS_PER_MINUTE;
    const usage = limit
      ? `, ${Math.round((used / limit) * 100)}% of credits used (~${Math.round(minutesLeft).toLocaleString()} min left)`
      : "";
    return { ok: true, detail: `Connected${usage}` };
  },
  estimate(texts) {
    const chars = texts.reduce((n, t) => n + t.length, 0);
    const credits = Math.ceil((chars * ELEVENLABS_CREDITS_PER_CHAR) / 100) * 100; // rough, so rounded up to the next 100
    const minutes = Math.max(1, Math.round(chars / SPOKEN_CHARS_PER_MINUTE));
    return `This forecast: ~${credits.toLocaleString()} credits (~${minutes} min)`;
  },
  async createClip(text, s, { signal, audio }) {
    if (!s.apiKey) throw new Error("Enter an ElevenLabs API key in its settings panel first.");
    const res = await fetch(`${ELEVENLABS_API}/text-to-speech/${encodeURIComponent(s.voiceId)}`, {
      method: "POST",
      signal,
      headers: { "xi-api-key": s.apiKey, "Content-Type": "application/json", Accept: "audio/mpeg" },
      body: JSON.stringify({
        text,
        model_id: ELEVENLABS_MODEL,
        voice_settings: { stability: ELEVENLABS_STABILITY, similarity_boost: ELEVENLABS_SIMILARITY },
      }),
    });
    if (!res.ok) throw new Error(`ElevenLabs request failed (${await responseDetail(res)})`);
    const blob = await res.blob();
    return createAudioClip(await audio.decode(blob), audio, blob);
  },
};

/** @type {VoiceProvider[]} */
export const PROVIDERS = [classic, piper, kokoro, elevenlabs];
