// The one shared AudioContext, the voice/effects buses, the speaker-cone
// analyser, and the synthesized effects (key click, voice slide, tuning static).
// Effects are fire-and-forget: if audio isn't available they're skipped.

const CLICK = {
  gapS: 0.07, // two clicks about 70 ms apart
  cutoffsHz: [2000, 1000], // low-pass for the first and second click
  lengthS: 0.03,
  gain: 0.8,
};

// AM-band static: white noise squeezed into an AM receiver's narrow passband,
// with slow fading (signal strength wandering) and a faint heterodyne whistle
// that slides down as the station tunes in.
const STATIC = {
  bufferS: 30, // looped white-noise buffer
  noiseLevel: 0.4,
  burstsPerSecond: 0.8, // occasional louder crackles
  burstLengthS: [0.02, 0.12],
  highpassHz: 300, // AM receivers pass roughly 300 Hz..3-4 kHz
  sweepFromHz: 3800, // low-pass narrows from here...
  sweepToHz: 2200, // ...to here while tuning
  sweepS: 5,
  fadingHz: 0.35, // slow swell and sag, like skywave fading
  fadingDepth: 0.3, // 0 = steady, 1 = fades to silence
  whistle: { fromHz: 1400, toHz: 250, sweepS: 3, gain: 0.012 }, // gain 0 turns it off
  // [seconds from start, gain]: peaks, dips, rises again
  envelope: [[0, 0], [0.25, 0.14], [1.3, 0.035], [2.5, 0.1]],
  fadeOutS: 1, // plain stop (Stop key, setting turned off)
};

// Static -> voice handover once the first clip starts.
const CROSSFADE = {
  seconds: 1.2,
  voiceFrom: 0.15, // the voice starts this loud and rises to 1
};

let ctx = null;
let voiceBus = null;
let effectsBus = null;
let analyser = null;
let voiceFade = null; // after the analyser, so the cone sees the voice at full level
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
  voiceFade = ctx.createGain();
  analyser.connect(voiceFade).connect(master);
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

// Speech fundamentals live in lowHz..highHz. The analyser's byte levels sit
// around 0.6-0.8 while someone talks, so floor..ceil is stretched to 0..1.
const BASS = { lowHz: 60, highHz: 300, floor: 0.5, ceil: 0.8 };

/**
 * 0..1, how much bass the voice has right now, from the average of the
 * analyser's low frequency bins (already smoothed a little by the analyser).
 */
export function bassLevel() {
  if (!analyser) return 0;
  const data = new Uint8Array(analyser.frequencyBinCount);
  analyser.getByteFrequencyData(data);
  const binHz = ctx.sampleRate / analyser.fftSize;
  const from = Math.max(1, Math.floor(BASS.lowHz / binHz));
  const to = Math.max(from, Math.ceil(BASS.highHz / binHz));
  let sum = 0;
  for (let i = from; i <= to; i++) sum += data[i];
  const raw = sum / (to - from + 1) / 255;
  return Math.min(1, Math.max(0, (raw - BASS.floor) / (BASS.ceil - BASS.floor)));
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

/** Equal-power curve from `from` to `to`; `rising` uses sin, falling uses cos. */
function powerCurve(from, to, rising) {
  const n = 64;
  const curve = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const x = (i / (n - 1)) * (Math.PI / 2);
    const shape = rising ? Math.sin(x) : 1 - Math.cos(x);
    curve[i] = from + (to - from) * shape;
  }
  return curve;
}

/** Replaces whatever `param` was doing with `curve` over `seconds`, starting now. */
function glide(param, curve, seconds) {
  const now = ctx.currentTime;
  param.cancelScheduledValues(now);
  param.setValueAtTime(curve[0], now);
  param.setValueCurveAtTime(curve, now, seconds);
}

/**
 * Brings the voice up from quiet to full over the crossfade, as the static
 * goes. Call when the first clip starts while static is playing.
 */
export function fadeInVoice() {
  if (!usable() || !voiceFade) return;
  try {
    glide(voiceFade.gain, powerCurve(CROSSFADE.voiceFrom, 1, true), CROSSFADE.seconds);
  } catch (err) {
    voiceFade.gain.value = 1;
    console.warn("Voice fade-in skipped", err);
  }
}

/**
 * Starts the AM tuning static. Returns { stop({ crossfade }) }: a plain stop
 * fades it out; crossfade fades it under the voice (pair with fadeInVoice()).
 * @returns {{ stop: (opts?: { crossfade?: boolean }) => void }}
 */
export function startStatic() {
  const none = { stop() {} };
  if (!usable()) return none;
  try {
    staticNoise ??= makeStaticNoise();
    const t = ctx.currentTime;
    const sources = [];

    const src = ctx.createBufferSource();
    src.buffer = staticNoise;
    src.loop = true;
    sources.push(src);
    const highpass = new BiquadFilterNode(ctx, { type: "highpass", frequency: STATIC.highpassHz, Q: 0.7 });
    const lowpass = new BiquadFilterNode(ctx, { type: "lowpass", frequency: STATIC.sweepFromHz, Q: 0.7 });
    lowpass.frequency.setValueAtTime(STATIC.sweepFromHz, t);
    lowpass.frequency.exponentialRampToValueAtTime(STATIC.sweepToHz, t + STATIC.sweepS);

    // Fading: a slow sine wobbles the level between 1 - depth and 1.
    const fading = new GainNode(ctx, { gain: 1 - STATIC.fadingDepth / 2 });
    const lfo = new OscillatorNode(ctx, { frequency: STATIC.fadingHz });
    lfo.connect(new GainNode(ctx, { gain: STATIC.fadingDepth / 2 })).connect(fading.gain);
    sources.push(lfo);

    const gain = new GainNode(ctx, { gain: 0 });
    for (const [at, value] of STATIC.envelope) gain.gain.linearRampToValueAtTime(value, t + at);
    src.connect(highpass).connect(lowpass).connect(fading).connect(gain).connect(effectsBus);

    // Heterodyne whistle: the carrier beating against the receiver, gliding
    // down in pitch and away as the station comes in.
    const { whistle } = STATIC;
    if (whistle.gain > 0) {
      const tone = new OscillatorNode(ctx, { frequency: whistle.fromHz });
      tone.frequency.setValueAtTime(whistle.fromHz, t);
      tone.frequency.exponentialRampToValueAtTime(whistle.toHz, t + whistle.sweepS);
      const toneGain = new GainNode(ctx, { gain: 0 });
      toneGain.gain.setValueAtTime(0, t);
      toneGain.gain.linearRampToValueAtTime(whistle.gain, t + 0.3);
      toneGain.gain.linearRampToValueAtTime(0, t + whistle.sweepS);
      tone.connect(toneGain).connect(lowpass);
      tone.start(t);
      tone.stop(t + whistle.sweepS + 0.05);
    }

    sources.forEach((s) => s.start(t));
    let stopped = false;
    return {
      stop({ crossfade = false } = {}) {
        if (stopped) return;
        stopped = true;
        const seconds = crossfade ? CROSSFADE.seconds : STATIC.fadeOutS;
        try {
          glide(gain.gain, powerCurve(gain.gain.value, 0, false), seconds);
        } catch {
          gain.gain.linearRampToValueAtTime(0, ctx.currentTime + seconds);
        }
        const end = ctx.currentTime + seconds + 0.05;
        sources.forEach((s) => s.stop(end));
      },
    };
  } catch (err) {
    console.warn("Static effect skipped", err);
    return none;
  }
}
