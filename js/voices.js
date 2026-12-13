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

/**
 * A module worker that runs a model off the main thread. Requests carry an id and the reply with
 * the same id settles the promise; "progress" and "log" messages are handled here.
 * @param {string} name   shown in console logs and error messages
 * @param {string} file   worker script, relative to this module
 */
function createModelWorker(name, file) {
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
        log("worker error:", data.message, data.stack ?? "");
        waiter.reject(new Error(`${name}: ${data.message}`));
      } else waiter.resolve(data);
    });
    worker.addEventListener("error", (e) => {
      log("worker crashed:", e.message, e.filename, e.lineno, e.error?.stack ?? "");
      const err = new Error(`${name} worker failed: ${e.message || "could not start"}`);
      state.pending.forEach((w) => w.reject(err));
      state.pending.clear();
    });
    return worker;
  }

  return {
    log,
    setProgressHandler(handler) {
      state.onProgress = handler;
    },
    ask(message) {
      const id = state.nextId++;
      return new Promise((resolve, reject) => {
        state.pending.set(id, { resolve, reject });
        state.worker ??= start();
        state.worker.postMessage({ ...message, id });
      });
    },
  };
}

// ------------------------------------------------------------------ Piper

// The worker keeps one voice model in memory. `loaded` is the voice it holds now; `loading` is a
// load in flight. The voice list comes from the worker, like Kokoro's.
const piperState = { model: createModelWorker("piper", "./piper-worker.js"), loaded: null, loading: null, options: null };

const PIPER_PAUSE_DEFAULT_S = 0.2; // what native Piper puts between sentences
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
  settings: [
    { key: "voice", label: "Voice", type: "select", default: "en_US-norman-medium",
      helpUrl: "https://rhasspy.github.io/piper-samples/" },
    { key: "pauseSeconds", label: "Pause between chunks (seconds)", type: "text",
      default: String(PIPER_PAUSE_DEFAULT_S), placeholder: String(PIPER_PAUSE_DEFAULT_S) },
  ],
  maxChars: 2000, // chunk size in characters; sentence-sized is safest, VITS gets less natural on long inputs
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
    const { log, ask } = piperState.model;
    const started = performance.now();
    log(`generate (${text.length} chars, voice ${settings.voice}):`, text);
    const { samples, samplingRate } = await ask({ type: "generate", text, voice: settings.voice });
    const { peak, nonFinite } = audioStats(samples);
    log(`  done in ${Math.round(performance.now() - started)} ms: ${samples.length} samples, `
      + `${(samples.length / samplingRate).toFixed(1)} s at ${samplingRate} Hz, peak ${peak.toFixed(3)}, `
      + `${nonFinite} bad samples`);
    if (nonFinite > 0 || peak === 0 || samples.length === 0) {
      throw new Error(`Piper produced ${samples.length === 0 ? "no" : nonFinite ? "broken (NaN)" : "silent"} audio. `
        + "See the browser console for details.");
    }
    if (signal.aborted) throw abortError();
    const padded = withTrailingSilence(samples, samplingRate, piperPauseSeconds(settings.pauseSeconds));
    return createAudioClip(audio.pcmBuffer(padded, samplingRate), audio);
  },
};

// ----------------------------------------------------------------- Kokoro

const kokoroState = { worker: null, load: null, ready: false, device: null, nextId: 1,
  pending: new Map(), onProgress: null, loggedStep: -1 };

const kokoroLog = (...args) => console.log(`[kokoro ${new Date().toLocaleTimeString([], { hour12: false })}]`, ...args);

function kokoroWorker() {
  if (kokoroState.worker) return kokoroState.worker;
  const worker = new Worker(new URL("./kokoro-worker.js", import.meta.url), { type: "module" });
  worker.addEventListener("message", ({ data }) => {
    if (data.type === "progress") {
      const fraction = data.total ? data.loaded / data.total : null;
      const text = fraction == null ? "Loading model..."
        : `Downloading ${Math.floor(fraction * 100)}% (${megabytes(data.loaded)} / ${megabytes(data.total)} MB)`;
      const step = fraction == null ? -1 : Math.floor(fraction * 10);
      if (step !== kokoroState.loggedStep) {
        kokoroState.loggedStep = step;
        kokoroLog(text);
      }
      kokoroState.onProgress?.({ fraction, text });
      return;
    }
    if (data.type === "log") {
      kokoroLog("(worker)", data.message);
      return;
    }
    const waiter = kokoroState.pending.get(data.id);
    if (!waiter) return;
    kokoroState.pending.delete(data.id);
    if (data.type === "error") {
      kokoroLog("worker error:", data.message, data.stack ?? "");
      waiter.reject(new Error(`Kokoro: ${data.message}`));
    } else waiter.resolve(data);
  });
  worker.addEventListener("error", (e) => {
    kokoroLog("worker crashed:", e.message, e.filename, e.lineno, e.error?.stack ?? "");
    const err = new Error(`Kokoro worker failed: ${e.message || "could not start"}`);
    kokoroState.pending.forEach((w) => w.reject(err));
    kokoroState.pending.clear();
  });
  kokoroState.worker = worker;
  return worker;
}

function askKokoro(message) {
  const id = kokoroState.nextId++;
  return new Promise((resolve, reject) => {
    kokoroState.pending.set(id, { resolve, reject });
    kokoroWorker().postMessage({ ...message, id });
  });
}

/** @type {VoiceProvider} */
const kokoro = {
  id: "kokoro",
  label: ["Kokoro", "Voice"],
  settings: [{ key: "voice", label: "Voice", type: "select", default: "am_liam",
    helpUrl: "https://huggingface.co/onnx-community/Kokoro-82M-v1.0-ONNX#samples" }],
  maxChars: 250, // well under the 510-token context; tune by ear
  prepareLabel: "Download",
  cacheKey: () => null, // local and free: never cached
  async check() {
    return kokoroState.ready ? { ok: true, detail: "Ready" } : { ok: null, detail: "Not downloaded" };
  },
  prepare(settings, { onProgress } = {}) {
    if (onProgress) kokoroState.onProgress = onProgress;
    if (kokoroState.load) return kokoroState.load;
    const started = performance.now();
    kokoroLog("loading model...");
    kokoroState.load = askKokoro({ type: "load" }).then(
      ({ voices, device, dtype }) => {
        kokoroState.ready = true;
        kokoroState.device = `${device}/${dtype}`;
        kokoroLog(`model ready in ${Math.round(performance.now() - started)} ms on ${device} (${dtype}), ${voices.length} voices`);
        return { options: { voice: voices } };
      },
      (err) => {
        kokoroLog("model load failed:", err?.message ?? err);
        kokoroState.load = null; // allow a retry
        throw err;
      },
    );
    return kokoroState.load;
  },
  async createClip(text, settings, { signal, audio }) {
    await kokoro.prepare(settings);
    if (signal.aborted) throw abortError();
    const started = performance.now();
    kokoroLog(`generate (${text.length} chars, voice ${settings.voice}):`, text);
    const { samples, samplingRate } = await askKokoro({ type: "generate", text, voice: settings.voice });
    const { peak, nonFinite } = audioStats(samples);
    kokoroLog(`  done in ${Math.round(performance.now() - started)} ms: ${samples.length} samples, `
      + `${(samples.length / samplingRate).toFixed(1)} s at ${samplingRate} Hz, peak ${peak.toFixed(3)}, `
      + `${nonFinite} bad samples`);
    if (nonFinite > 0 || peak === 0 || samples.length === 0) {
      throw new Error(`Kokoro produced ${samples.length === 0 ? "no" : nonFinite ? "broken (NaN)" : "silent"} audio `
        + `on ${kokoroState.device}. See the browser console for details.`);
    }
    if (signal.aborted) throw abortError();
    return createAudioClip(audio.pcmBuffer(samples, samplingRate), audio);
  },
};

// ------------------------------------------------------------- ElevenLabs

const ELEVENLABS_API = "https://api.elevenlabs.io/v1";
const ELEVENLABS_MODEL = "eleven_turbo_v2_5";
const ELEVENLABS_STABILITY = 0.5;
const ELEVENLABS_SIMILARITY = 0.5;

/** @type {VoiceProvider} */
const elevenlabs = {
  id: "elevenlabs",
  label: ["ElevenLabs", "Voice"],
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
    const usage = limit ? `, ${Math.round((used / limit) * 100)}% of characters used` : "";
    return { ok: true, detail: `Connected${usage}` };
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
