// The one playback abstraction: Clips, a queue of clip promises, and the
// transport state. Same code path for every voice (section 6).

import { pauseAtLineBreaks } from "./dialog.js";

/**
 * One playable piece. Every voice produces Clips; nothing else.
 * @typedef {Object} Clip
 * @property {() => void} play
 * @property {() => void} pause
 * @property {() => void} resume
 * @property {() => void} stop
 * @property {(type: "progress"|"ended"|"error", fn: (value?: any) => void) => void} on
 * @property {boolean} analysable  true when it plays through the voice bus (moves the cone)
 * @property {Blob|null} [blob]    encoded audio, when it came from one (for the cache)
 */

/** @typedef {"idle"|"tuning"|"playing"|"paused"|"error"} TransportState */

const PREFETCH = 2; // chunks synthesized ahead of the one playing
const log = (...args) => console.info("[player]", ...args);

function emitter() {
  const handlers = {};
  return {
    on(type, fn) { (handlers[type] ??= []).push(fn); },
    emit(type, value) { (handlers[type] ?? []).forEach((fn) => fn(value)); },
  };
}

/**
 * AudioBuffer played through the shared context's voice bus.
 * @param {AudioBuffer} buffer
 * @param {typeof import("./audio.js")} audio
 * @param {Blob|null} [blob]
 * @returns {Clip}
 */
export function createAudioClip(buffer, audio, blob = null) {
  const { on, emit } = emitter();
  const ctx = audio.context();
  let source = null;
  let startedAt = 0;
  let offset = 0;
  let timer = null;
  let finished = false;

  const halt = () => {
    clearInterval(timer);
    if (!source) return;
    source.onended = null;
    try { source.stop(); } catch { /* already stopped */ }
    source.disconnect();
    source = null;
  };
  const start = () => {
    if (finished || source) return;
    source = ctx.createBufferSource();
    source.buffer = buffer;
    source.connect(audio.voiceOutput());
    source.onended = () => {
      halt();
      finished = true;
      emit("progress", 1);
      emit("ended");
    };
    startedAt = ctx.currentTime - offset;
    if (ctx.state !== "running") {
      console.warn(`[player] AudioContext is "${ctx.state}"; this clip won't be heard until it resumes.`);
    }
    log(`audio clip start: ${buffer.duration.toFixed(1)} s from ${offset.toFixed(1)} s, context ${ctx.state}`);
    source.start(0, offset);
    timer = setInterval(() => emit("progress", Math.min(1, (ctx.currentTime - startedAt) / buffer.duration)), 100);
  };

  return {
    on, blob, analysable: true,
    play: start,
    pause() {
      if (!source) return;
      offset = ctx.currentTime - startedAt;
      halt();
    },
    resume: start,
    stop() {
      finished = true;
      halt();
    },
  };
}

/**
 * One SpeechSynthesisUtterance. Progress comes from word boundaries.
 * @returns {Clip}
 */
export function createSpeechClip(text, { voice = null, pitch = 1, rate = 1, volume = 1 } = {}) {
  const { on, emit } = emitter();
  const synth = globalThis.speechSynthesis;
  const utterance = new SpeechSynthesisUtterance(text);
  Object.assign(utterance, { voice, pitch, rate, volume });
  let finished = false;
  utterance.onboundary = (e) => emit("progress", e.charIndex / text.length);
  utterance.onend = () => {
    if (finished) return;
    finished = true;
    emit("progress", 1);
    emit("ended");
  };
  utterance.onerror = (e) => {
    if (finished || e.error === "canceled" || e.error === "interrupted") return;
    finished = true;
    emit("error", new Error(`The browser voice failed (${e.error}).`));
  };
  return {
    on, analysable: false, blob: null,
    play: () => synth.speak(utterance),
    pause: () => synth.pause(),
    resume: () => synth.resume(),
    stop() {
      finished = true;
      synth.cancel();
    },
  };
}

/**
 * A chunk's clip, from the audio cache when the provider allows it (5.3).
 * The greeting segment (cache: false) is never stored.
 */
export async function cachedClip({ provider, settings, chunk, signal, audio, cache }) {
  const key = chunk.segment.cache ? await cache.key(provider, settings, chunk.text) : null;
  if (key) {
    const blob = await cache.get(key);
    if (blob) {
      try {
        return createAudioClip(await audio.decode(blob), audio, blob);
      } catch (err) {
        console.warn("Cached audio unreadable; synthesizing again", err);
      }
    }
  }
  const clip = await provider.createClip(pauseAtLineBreaks(chunk.text), settings, { signal, audio });
  if (key && clip.blob) cache.put(key, clip.blob);
  return clip;
}

function abortable(promise, signal) {
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(signal.reason ?? new DOMException("Aborted", "AbortError"));
    if (signal.aborted) return onAbort();
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(resolve, reject).finally(() => signal.removeEventListener("abort", onAbort));
  });
}

/**
 * @typedef {Object} PlayerSnapshot
 * @property {TransportState} state
 * @property {number} progress   0..1 over the whole dialog, by characters
 * @property {boolean} waiting   waiting on synthesis (needle dances)
 * @property {boolean} analysable  the playing clip moves the cone
 * @property {string|null} error
 */

/**
 * @param {{ onChange: (s: PlayerSnapshot) => void }} options
 */
export function createPlayer({ onChange }) {
  /** @type {PlayerSnapshot} */
  let snap = { state: "idle", progress: 0, waiting: false, analysable: false, error: null };
  let controller = null;
  let current = null;
  let resumeGate = null;
  let openGate = null;

  const update = (patch) => {
    snap = { ...snap, ...patch };
    onChange(snap);
  };

  function playClip(clip, onProgress, signal) {
    return new Promise((resolve, reject) => {
      clip.on("progress", onProgress);
      clip.on("ended", resolve);
      clip.on("error", reject);
      signal.addEventListener("abort", () => resolve(), { once: true });
      clip.play();
    });
  }

  /**
   * Plays a job. The job runs inside "tuning" and returns the chunks plus a
   * function that turns a chunk into a Clip promise.
   * @param {(signal: AbortSignal) => Promise<{ chunks: import("./dialog.js").Chunk[],
   *   clipFor: (chunk: import("./dialog.js").Chunk, signal: AbortSignal) => Promise<Clip> }>} job
   */
  async function play(job) {
    if (snap.state === "paused") return resume();
    if (snap.state !== "idle" && snap.state !== "error") return;
    controller = new AbortController();
    const { signal } = controller;
    update({ state: "tuning", progress: 0, waiting: true, error: null, analysable: false });
    try {
      const { chunks, clipFor } = await job(signal);
      if (!chunks.length) throw new Error("There's nothing to read.");
      const total = chunks.reduce((n, c) => n + c.text.length, 0);
      log(`${chunks.length} chunks, ${total} characters`);
      const pending = [];
      const request = (i) => {
        if (i >= chunks.length || pending[i]) return;
        pending[i] = clipFor(chunks[i], signal);
        pending[i].catch(() => {}); // handled when awaited
      };
      let done = 0;
      for (let i = 0; i < chunks.length; i++) {
        for (let k = i; k <= i + PREFETCH; k++) request(k);
        update({ waiting: true });
        log(`chunk ${i + 1}/${chunks.length} (${chunks[i].segment.id}): waiting for audio`);
        const clip = await abortable(pending[i], signal);
        log(`chunk ${i + 1}/${chunks.length}: playing`);
        if (resumeGate) await abortable(resumeGate, signal);
        current = clip;
        const length = chunks[i].text.length;
        update({ state: "playing", waiting: false, analysable: clip.analysable });
        await playClip(clip, (p) => update({ progress: (done + p * length) / total }), signal);
        if (signal.aborted) return;
        pending[i] = null; // played: let its audio be freed
        done += length;
      }
      current = null;
      update({ state: "idle", progress: 0, waiting: false, analysable: false });
    } catch (err) {
      if (signal.aborted) return;
      console.error("[player] playback failed:", err);
      current?.stop();
      current = null;
      controller.abort();
      update({ state: "error", waiting: false, analysable: false, error: err?.message ?? String(err) });
    }
  }

  function pause() {
    if (snap.state !== "playing") return;
    current?.pause();
    resumeGate = new Promise((resolve) => { openGate = resolve; });
    update({ state: "paused" });
  }

  function resume() {
    if (snap.state !== "paused") return;
    openGate?.();
    resumeGate = null;
    current?.resume();
    update({ state: "playing" });
  }

  function stop() {
    controller?.abort();
    current?.stop();
    current = null;
    openGate?.();
    resumeGate = null;
    update({ state: "idle", progress: 0, waiting: false, analysable: false, error: null });
  }

  return { play, pause, resume, stop, snapshot: () => snap };
}
