// The one shared AudioContext, the voice/effects buses, the speaker-cone
// analyser, and the synthesized effects (key click, voice slide, tuning static).
// Effects are fire-and-forget: if audio isn't available they're skipped.

const CLICK = {
  gapS: 0.07, // two clicks about 70 ms apart
  cutoffsHz: [2000, 1000], // low-pass for the first and second click
  lengthS: 0.03,
  gain: 0.8,
};

const STATIC = {
  bufferS: 30, // looped white-noise buffer
  noiseLevel: 0.4,
  burstsPerSecond: 0.8, // occasional louder bursts
  burstLengthS: [0.02, 0.12],
  sweepFromHz: 4000,
  sweepToHz: 1000,
  sweepS: 5,
  // [seconds from start, gain]: peaks at 0.1, dips to 0.025, rises again
  envelope: [[0, 0], [0.25, 0.1], [1.3, 0.025], [2.5, 0.07]],
  fadeOutS: 1,
};

let ctx = null;
let voiceBus = null;
let effectsBus = null;
let analyser = null;
let staticNoise = null;
let clickNoise = null;
const stateListeners = new Set();

export const isSupported = () => Boolean(globalThis.AudioContext ?? globalThis.webkitAudioContext);

function ensureContext() {
  if (ctx) return ctx;
  const Ctor = globalThis.AudioContext ?? globalThis.webkitAudioContext;
  if (!Ctor) return null;
  ctx = new Ctor();
  const master = ctx.createGain();
  master.connect(ctx.destination);
  voiceBus = ctx.createGain();
  effectsBus = ctx.createGain();
  analyser = ctx.createAnalyser();
  analyser.fftSize = 1024;
  // Only the voice bus feeds the analyser, so clicks and static never move the cone.
  voiceBus.connect(analyser);
  analyser.connect(master);
  effectsBus.connect(master);
  ctx.addEventListener("statechange", () => stateListeners.forEach((fn) => fn(ctx.state)));
  return ctx;
}

const usable = () => ctx && ctx.state !== "closed";

/**
 * 6.3: call first thing in a click handler, before any await. Creates and
 * resumes the shared context and plays one silent sample so later
 * source.start() calls (after fetches) are allowed on iOS.
 */
export function unlock() {
  try {
    // iOS: keep the radio audible with the ring/silent switch on silent.
    if (navigator.audioSession) navigator.audioSession.type = "playback";
  } catch {
    /* not supported */
  }
  const c = ensureContext();
  if (!c) return;
  if (c.state !== "running") c.resume().catch(() => {});
  const silent = c.createBufferSource();
  silent.buffer = c.createBuffer(1, 1, c.sampleRate);
  silent.connect(c.destination);
  silent.start();
}

/** The shared context (created on demand), or null without Web Audio. */
export const context = () => ensureContext();

/** Node that generated voices connect to. */
export function voiceOutput() {
  ensureContext();
  return voiceBus;
}

/** Called with the context state when it changes (e.g. iOS interruption). */
export function onStateChange(fn) {
  stateListeners.add(fn);
  return () => stateListeners.delete(fn);
}

/** Current voice loudness, 0..1 (RMS of the waveform). */
export function voiceLevel() {
  if (!analyser) return 0;
  const data = new Float32Array(analyser.fftSize);
  analyser.getFloatTimeDomainData(data);
  let sum = 0;
  for (const v of data) sum += v * v;
  return Math.min(1, Math.sqrt(sum / data.length) * 3);
}

/** Encoded audio (mp3, wav...) -> AudioBuffer. */
export async function decode(blob) {
  const c = ensureContext();
  if (!c) throw new Error("This browser can't play generated audio (no Web Audio).");
  return c.decodeAudioData(await blob.arrayBuffer());
}

/** Mono Float32 PCM -> AudioBuffer. */
export function pcmBuffer(samples, sampleRate) {
  const c = ensureContext();
  if (!c) throw new Error("This browser can't play generated audio (no Web Audio).");
  const buffer = c.createBuffer(1, samples.length, sampleRate);
  buffer.copyToChannel(samples, 0);
  return buffer;
}

// -------------------------------------------------------------- effects

function makeStaticNoise() {
  const length = Math.floor(STATIC.bufferS * ctx.sampleRate);
  const buffer = ctx.createBuffer(1, length, ctx.sampleRate);
  const data = buffer.getChannelData(0);
  const burstChance = STATIC.burstsPerSecond / ctx.sampleRate;
  const [minBurst, maxBurst] = STATIC.burstLengthS;
  let burstLeft = 0;
  for (let i = 0; i < length; i++) {
    if (burstLeft <= 0 && Math.random() < burstChance) {
      burstLeft = Math.floor((minBurst + Math.random() * (maxBurst - minBurst)) * ctx.sampleRate);
    }
    const amp = burstLeft-- > 0 ? 1 : STATIC.noiseLevel;
    data[i] = (Math.random() * 2 - 1) * amp;
  }
  return buffer;
}

function makeClickNoise() {
  const length = Math.floor(CLICK.lengthS * ctx.sampleRate);
  const buffer = ctx.createBuffer(1, length, ctx.sampleRate);
  const data = buffer.getChannelData(0);
  for (let i = 0; i < length; i++) data[i] = (Math.random() * 2 - 1) * (1 - i / length) ** 4;
  return buffer;
}

/** The key click: two quick decaying filtered-noise clicks. */
export function playClick() {
  if (!usable()) return;
  try {
    clickNoise ??= makeClickNoise();
    const start = ctx.currentTime;
    CLICK.cutoffsHz.forEach((cutoff, i) => {
      const at = start + i * CLICK.gapS;
      const src = ctx.createBufferSource();
      src.buffer = clickNoise;
      const filter = new BiquadFilterNode(ctx, { type: "lowpass", frequency: cutoff });
      const gain = new GainNode(ctx, { gain: CLICK.gain });
      src.connect(filter).connect(gain).connect(effectsBus);
      src.start(at);
    });
  } catch (err) {
    console.warn("Click effect skipped", err);
  }
}

// ------------------------------------------------- voice selector slide
// Detent ticks spaced evenly along the track, timed to the slider's own
// motion (CSS "transition: transform 0.3s ease"), so they bunch up as the
// slider speeds through the middle and spread out as it settles.

const SLIDE = {
  durationS: 0.3, // keep in step with .voice-selector-slider in style.css
  curvePoints: 256,
  ticksPerStep: 6, // ticks per voice position moved
  tickRate: [1.3, 0.3], // click-noise playback rate: base + random spread
  tickHz: [2600, 500], // band-pass center: base + random spread
  tickQ: 1.5,
  topCutHz: 4000, // low-pass that trims the top end
  gain: 0.36,
};

let slidePositions = null;

/**
 * CSS "ease" is cubic-bezier(0.25, 0.1, 0.25, 1). Returns the slider's
 * position (0..1) sampled at n even time steps across the transition.
 */
function easePositions(n) {
  const bez = (a, b, t) => 3 * a * (1 - t) ** 2 * t + 3 * b * (1 - t) * t ** 2 + t ** 3;
  const steps = 2000;
  const xs = [];
  const ys = [];
  for (let i = 0; i <= steps; i++) {
    xs.push(bez(0.25, 0.25, i / steps));
    ys.push(bez(0.1, 1, i / steps));
  }
  const pos = new Float32Array(n);
  let j = 0;
  for (let k = 0; k < n; k++) {
    const x = k / (n - 1);
    while (j < steps && xs[j + 1] < x) j++;
    pos[k] = ys[j];
  }
  return pos;
}

/**
 * The voice selector sliding: a ratchet of small ticks.
 * @param {number} distance  positions moved (1 = neighbor); more ticks for longer slides
 */
export function playSlide({ distance = 1 } = {}) {
  if (!usable()) return;
  try {
    clickNoise ??= makeClickNoise();
    slidePositions ??= easePositions(SLIDE.curvePoints);
    const pos = slidePositions;
    const t = ctx.currentTime + 0.005;
    const steps = Math.max(1, distance);
    const gainValue = SLIDE.gain * Math.min(1.3, 0.85 + 0.15 * steps); // longer slides a bit louder
    const total = SLIDE.ticksPerStep * steps;
    let next = 1;
    for (let k = 0; k < pos.length && next < total; k++) {
      if (pos[k] < next / total) continue;
      const src = ctx.createBufferSource();
      src.buffer = clickNoise;
      src.playbackRate.value = SLIDE.tickRate[0] + Math.random() * SLIDE.tickRate[1];
      const frequency = SLIDE.tickHz[0] + Math.random() * SLIDE.tickHz[1];
      const filter = new BiquadFilterNode(ctx, { type: "bandpass", frequency, Q: SLIDE.tickQ });
      const topCut = new BiquadFilterNode(ctx, { type: "lowpass", frequency: SLIDE.topCutHz });
      const gain = new GainNode(ctx, { gain: gainValue });
      src.connect(filter).connect(topCut).connect(gain).connect(effectsBus);
      src.start(t + (k / (pos.length - 1)) * SLIDE.durationS);
      next++;
    }
  } catch (err) {
    console.warn("Slide effect skipped", err);
  }
}

/**
 * Starts the tuning static. Returns { stop() } that fades it out.
 * @returns {{ stop: () => void }}
 */
export function startStatic() {
  const none = { stop() {} };
  if (!usable()) return none;
  try {
    staticNoise ??= makeStaticNoise();
    const t = ctx.currentTime;
    const src = ctx.createBufferSource();
    src.buffer = staticNoise;
    src.loop = true;
    const filter = new BiquadFilterNode(ctx, { type: "lowpass", frequency: STATIC.sweepFromHz });
    filter.frequency.setValueAtTime(STATIC.sweepFromHz, t);
    filter.frequency.exponentialRampToValueAtTime(STATIC.sweepToHz, t + STATIC.sweepS);
    const gain = new GainNode(ctx, { gain: 0 });
    for (const [at, value] of STATIC.envelope) gain.gain.linearRampToValueAtTime(value, t + at);
    src.connect(filter).connect(gain).connect(effectsBus);
    src.start(t);
    let stopped = false;
    return {
      stop() {
        if (stopped) return;
        stopped = true;
        const now = ctx.currentTime;
        gain.gain.cancelScheduledValues(now);
        gain.gain.setValueAtTime(gain.gain.value, now);
        gain.gain.linearRampToValueAtTime(0, now + STATIC.fadeOutS);
        src.stop(now + STATIC.fadeOutS + 0.05);
      },
    };
  } catch (err) {
    console.warn("Static effect skipped", err);
    return none;
  }
}
