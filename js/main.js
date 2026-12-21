// Entry point. Wires up the DOM, holds app state, and maps state to the
// indicators (section 7). Knows no voice service by name.

import "./crashlog.js"; // first, so it records everything after it
import * as audio from "./audio.js";
import { PROVIDERS, onModelUnloaded } from "./voices.js";
import { createPlayer, cachedClip } from "./player.js";
import * as nowPlaying from "./nowplaying.js";
import { fetchLatestAfd, fetchGridForecast, fetchPoint } from "./nws.js";
import { parseAfd, buildDialog, chunkDialog, dialMarks, defaultIgnore, pauseAtLineBreaks } from "./dialog.js";
import { SECTIONS } from "./rules.data.js";
import {
  loadSettings, saveSettings, resetSettings, readLocationParams, writeLocationParams,
  audioCacheKey, cacheGet, cachePut, pruneCache,
} from "./storage.js";

const $ = (id) => document.getElementById(id);
const els = {
  locateKey: $("locate-key"),
  locateHint: $("locate-hint"),
  playKey: $("play-key"),
  pauseKey: $("pause-key"),
  stopKey: $("stop-key"),
  office: $("office"),
  gridX: $("grid-x"),
  gridY: $("grid-y"),
  needle: $("needle"),
  dialMarks: $("dial-marks"),
  tuneBulb: $("tune-bulb"),
  voiceSelector: $("voice-selector"),
  speaker: $("speaker"),
  errorBox: $("error-box"),
  settings: $("settings"),
  forecastStatus: $("forecast-status"),
  sectionToggles: $("section-toggles"),
  loadingStatic: $("loading-static"),
  resetSettings: $("reset-settings"),
  shareCrashlog: $("share-crashlog"),
  rawText: $("raw-text"),
  processedText: $("processed-text"),
  processedCount: $("processed-count"),
  ttsChunks: $("tts-chunks"),
  ttsChunksSummary: $("tts-chunks-summary"),
};

const CACHE = { key: audioCacheKey, get: cacheGet, put: cachePut };
const DEFAULT_VOICE = "piper"; // slider position until the user picks one

const settings = loadSettings();
settings.ignore = { ...defaultIgnore(), ...settings.ignore };
if (!PROVIDERS.some((p) => p.id === settings.voice)) settings.voice = DEFAULT_VOICE;

const app = {
  raw: "",
  afd: null,
  grid: null,
  gridError: null,
  fetchController: null,
  prepared: new Map(), // provider id -> prepare promise
  busy: new Map(), // provider id -> chunks being synthesized
  generation: new Map(), // provider id -> { done, total } chunks generated for the current play
  checkToken: new Map(), // provider id -> latest check number
  bulbs: new Map(), // provider id -> bulb element
  panels: new Map(), // provider id -> { status, button, progress, generation, generationLabel, selects }
  staticSound: null,
  coneFrame: 0,
  lastState: "idle",
  pausedBySystem: false, // the system (not the pause key) paused playback; see onStateChange below
};

// ------------------------------------------------------------ indicators

/** The only function that touches a bulb. state: off | busy | on | fault */
function setBulb(el, state, text) {
  el.dataset.state = state;
  el.title = text;
  el.setAttribute("aria-label", text);
}

const keyState = { play: false, pause: false }; // latching keys; locate and stop are momentary
const keyEls = { play: els.playKey, pause: els.pauseKey };

/**
 * The only function that changes key state. One click per call that changes
 * anything (Q9), whoever caused it. `press` = a momentary key was pressed.
 */
function setKeys(next, { press = false } = {}) {
  let changed = press;
  for (const [name, down] of Object.entries(next)) {
    if (keyState[name] === down) continue;
    keyState[name] = down;
    keyEls[name].setAttribute("aria-pressed", String(down));
    changed = true;
  }
  if (changed) audio.playClick();
}

const TAP_MS = 150; // a quick click is shorter than the CSS travel, so momentary keys hold down this long

/** Momentary keys (stop, locate): dip down, then spring back up. */
function tapKey(el) {
  clearTimeout(el.tapTimer);
  el.classList.add("is-tapped");
  el.tapTimer = setTimeout(() => el.classList.remove("is-tapped"), TAP_MS);
}

function showError(message) {
  els.errorBox.textContent = message;
  els.errorBox.hidden = false;
}

function clearError() {
  els.errorBox.hidden = true;
  els.errorBox.textContent = "";
}

const providerName = (p) => p.label.join(" ");
const currentProvider = () => PROVIDERS.find((p) => p.id === settings.voice);

function providerSettings(p) {
  const saved = settings.providers[p.id] ?? {};
  return Object.fromEntries(p.settings.map((s) => [s.key, saved[s.key] ?? s.default]));
}

function setPanelStatus(p, text) {
  const panel = app.panels.get(p.id);
  if (panel) panel.status.textContent = text;
}

/** Shows how many of this play's chunks the voice has generated. Pass null to hide the bar. */
function renderGeneration(p, counts) {
  const panel = app.panels.get(p.id);
  if (!panel?.generation) return;
  if (!counts) {
    panel.generation.hidden = true;
    panel.generationLabel.hidden = true;
    return;
  }
  panel.generation.max = Math.max(counts.total, 1);
  panel.generation.value = counts.done;
  panel.generation.hidden = false;
  panel.generationLabel.textContent = `Generating voice: ${counts.done} / ${counts.total} chunks`;
  panel.generationLabel.hidden = false;
}

function resetGeneration() {
  for (const p of PROVIDERS) {
    app.generation.delete(p.id);
    renderGeneration(p, null);
  }
}

// ---------------------------------------------------------- voice checks

async function checkProvider(p) {
  const token = (app.checkToken.get(p.id) ?? 0) + 1;
  app.checkToken.set(p.id, token);
  const bulb = app.bulbs.get(p.id);
  if (!p.instant) setBulb(bulb, "busy", `${providerName(p)}: checking...`);
  let result;
  try {
    result = await p.check(providerSettings(p));
  } catch (err) {
    result = { ok: false, detail: `Check failed: ${err.message}` };
  }
  if (app.checkToken.get(p.id) !== token) return; // a newer check won
  const state = result.ok === true ? "on" : result.ok === false ? "fault" : "off";
  setBulb(bulb, state, `${providerName(p)}: ${result.detail}`);
  setPanelStatus(p, result.detail);
}

function applyOptions(p, options = {}) {
  const panel = app.panels.get(p.id);
  for (const [key, list] of Object.entries(options)) {
    const select = panel?.selects.get(key);
    if (!select || !list?.length) continue;
    const value = providerSettings(p)[key];
    select.replaceChildren(...list.map(({ value: v, label }) => new Option(label, v, false, v === value)));
    if (!list.some((o) => o.value === value)) select.value = list[0].value;
  }
}

/** Runs a provider's prepare() once (e.g. model download), with panel progress. */
function prepareProvider(p) {
  if (!p.prepare) return Promise.resolve();
  if (app.prepared.has(p.id)) return app.prepared.get(p.id);
  const bulb = app.bulbs.get(p.id);
  const panel = app.panels.get(p.id);
  const name = providerName(p);
  setBulb(bulb, "busy", `${name}: loading model...`);
  setPanelStatus(p, "Loading model...");
  if (panel) {
    panel.button.disabled = true;
    panel.progress.hidden = false;
    panel.progress.removeAttribute("value");
  }
  const onProgress = ({ fraction, text }) => {
    if (panel && fraction != null) panel.progress.value = fraction;
    setPanelStatus(p, text);
    setBulb(bulb, bulb.dataset.state, `${name}: ${text}`);
  };
  const promise = p.prepare(providerSettings(p), { onProgress }).then(
    (result) => {
      applyOptions(p, result?.options);
      setBulb(bulb, "on", `${name}: ready`);
      setPanelStatus(p, "Ready");
      if (panel) {
        panel.progress.value = 1;
        panel.progress.hidden = true;
        panel.button.textContent = "Downloaded";
      }
    },
    (err) => {
      if (err.unloaded) { // another voice's model took its place: not a failure
        forgetPrepared(p);
        throw err;
      }
      app.prepared.delete(p.id);
      setBulb(bulb, "fault", `${name}: failed: ${err.message}`);
      setPanelStatus(p, `Failed: ${err.message}`);
      if (panel) {
        panel.button.disabled = false;
        panel.progress.hidden = true;
      }
      throw err;
    },
  );
  app.prepared.set(p.id, promise);
  return promise;
}

/** Forgets a provider's prepare() and re-arms its panel button. */
function forgetPrepared(p) {
  app.prepared.delete(p.id);
  const panel = app.panels.get(p.id);
  if (panel) {
    panel.button.textContent = p.prepareLabel ?? "Prepare";
    panel.button.disabled = false;
    panel.progress.hidden = true;
  }
}

// Only one local model stays in memory (see voices.js). When one is unloaded to make room for
// another, show it as not loaded; it loads again from the cache the next time it's used.
onModelUnloaded((id) => {
  const p = PROVIDERS.find((v) => v.id === id);
  if (!p) return;
  forgetPrepared(p);
  checkProvider(p);
});

/**
 * A select setting changed (e.g. which model to use), so whatever prepare() did may no longer
 * apply. Forget it, re-arm the button, and prepare again now if this voice is on the dial.
 */
function reprepareProvider(p) {
  if (!p.prepare) return;
  forgetPrepared(p);
  const playing = els.voiceSelector.disabled; // set while tuning, playing, or paused
  if (p.id === settings.voice && !playing) prepareProvider(p).catch(() => {});
}

/**
 * Synthesizes one chunk, keeping the provider's bulb honest (7.2). Several
 * chunks run at once (prefetch), so the bulb follows the whole batch: busy
 * while any run, fault if any failed (it stays red), otherwise on. Chunks
 * cancelled by a stop put the bulb back the way it was.
 */
async function synthesize(p, values, chunk, signal) {
  const bulb = app.bulbs.get(p.id);
  const name = providerName(p);
  let batch = app.busy.get(p.id);
  if (!batch) {
    batch = { running: 0, failed: false, ok: false, before: { state: bulb.dataset.state, text: bulb.title } };
    app.busy.set(p.id, batch);
  }
  batch.running++;
  if (!p.instant && !batch.failed) setBulb(bulb, "busy", `${name}: generating...`);
  try {
    const clip = await cachedClip({ provider: p, settings: values, chunk, signal, audio, cache: CACHE });
    batch.ok = true;
    const counts = app.generation.get(p.id);
    if (counts && !signal.aborted) {
      counts.done++;
      renderGeneration(p, counts);
    }
    return clip;
  } catch (err) {
    if (!signal.aborted && !batch.failed) {
      batch.failed = true;
      console.error(`[${p.id}] synthesis failed:`, err);
      setBulb(bulb, "fault", `${name}: ${err.message}`);
    }
    throw err;
  } finally {
    batch.running--;
    if (batch.running === 0) {
      app.busy.delete(p.id);
      if (!p.instant && !batch.failed) {
        if (batch.ok) setBulb(bulb, "on", `${name}: ready`);
        else setBulb(bulb, batch.before.state, batch.before.text);
      }
    }
  }
}

// -------------------------------------------------------------- forecast

function readLocation() {
  return { office: els.office.value.trim().toUpperCase(), x: els.gridX.value.trim(), y: els.gridY.value.trim() };
}

function currentDialog() {
  return buildDialog({ afd: app.afd, grid: app.grid, now: new Date(), ignore: settings.ignore });
}

/**
 * Hands the diagnostic log (js/crashlog.js) to the share sheet as a .txt file, so a user can send it
 * by Mail, Messages, AirDrop or save it to Files. Falls back to sharing plain text, then to a
 * download where the Web Share API is missing (desktop Firefox, or plain http).
 */
async function shareCrashLog() {
  const text = globalThis.crashLogText?.() ?? "No diagnostic log: this browser blocks localStorage.\n";
  const stamp = new Date().toISOString().slice(0, 19).replaceAll(":", "-");
  const file = new File([text], `weather-speaker-diagnostic-log-${stamp}.txt`, { type: "text/plain" });
  const title = "Weather Speaker diagnostic log";
  try {
    if (navigator.canShare?.({ files: [file] })) return await navigator.share({ files: [file], title });
    if (navigator.share) return await navigator.share({ title, text });
  } catch (err) {
    if (err.name === "AbortError") return; // the user closed the share sheet
    console.warn("Could not share the diagnostic log, downloading it instead", err);
  }
  const link = Object.assign(document.createElement("a"), { href: URL.createObjectURL(file), download: file.name });
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 10_000);
}

/** Re-processes the text already loaded (no re-fetch) and updates the debug view. */
function renderText() {
  els.rawText.textContent = app.raw;
  const dialog = app.afd ? currentDialog() : [];
  const processed = dialog.map((s) => s.text).join("\n\n");
  els.processedText.textContent = processed;
  els.processedCount.textContent = processed.length.toLocaleString();
  renderChunks(chunkDialog(dialog, currentProvider().maxChars));
  renderEstimates(dialog);
}

/** Voices that bill by text show what reading the processed text would cost, using the exact text they'd be sent. */
function renderEstimates(dialog) {
  for (const p of PROVIDERS) {
    const panel = app.panels.get(p.id);
    if (!p.estimate || !panel?.estimate) continue;
    const texts = chunkDialog(dialog, p.maxChars).map((c) => pauseAtLineBreaks(c.text));
    panel.estimate.hidden = texts.length === 0;
    panel.estimate.textContent = texts.length ? p.estimate(texts) : "";
  }
}

/** Debug view: the exact text pieces sent to the current voice. */
function renderChunks(chunks) {
  const provider = currentProvider();
  els.ttsChunksSummary.textContent = `${chunks.length} chunks for ${providerName(provider)} `
    + `(max ${provider.maxChars.toLocaleString()} characters each)`;
  els.ttsChunks.textContent = chunks
    .map((c, i) => `#${i + 1} [${c.segment.id}, ${c.text.length} chars]\n${c.text}`)
    .join("\n\n");
  renderDialMarks(chunks);
}

/** Small ticks on the dial where each forecast section starts; the needle passes them as it reads. */
function renderDialMarks(chunks) {
  els.dialMarks.replaceChildren(...dialMarks(chunks).map((m) => {
    const tick = document.createElement("span");
    tick.className = "dial-mark";
    tick.dataset.section = m.id;
    tick.title = m.label;
    tick.style.left = `${(m.at * 100).toFixed(2)}%`;
    return tick;
  }));
}

/** Fetches the AFD (and grid forecast if x,y). Sets the tune-in bulb. Throws on failure. */
async function loadForecast(signal) {
  const { office, x, y } = readLocation();
  if (!/^[A-Z]{3}$/.test(office)) {
    const message = "Enter a three-letter office code (for example MTR), or press the locate key.";
    setBulb(els.tuneBulb, "fault", `Forecast: ${message}`);
    throw new Error(message);
  }
  setBulb(els.tuneBulb, "busy", `Forecast: fetching ${office}...`);
  els.forecastStatus.textContent = `Fetching ${office}...`;
  try {
    const gridPromise = x && y
      ? fetchGridForecast(office, x, y, signal).then((grid) => ({ grid }), (error) => ({ error }))
      : Promise.resolve({ grid: null });
    const [raw, gridResult] = await Promise.all([fetchLatestAfd(office, signal), gridPromise]);
    const afd = parseAfd(raw);
    Object.assign(app, { raw, afd, grid: gridResult.grid ?? null, gridError: gridResult.error ?? null });
    renderText();
    if (afd.error) throw new Error(`${office}: ${afd.error}`);
    const chars = els.processedText.textContent.length.toLocaleString();
    const gridNote = app.gridError ? ` Local forecast unavailable: ${app.gridError.message}` : "";
    els.forecastStatus.textContent = `${office} loaded, ${chars} characters.${gridNote}`;
    setBulb(els.tuneBulb, "on", `Forecast: ${office} loaded`);
  } catch (err) {
    if (signal?.aborted) {
      setBulb(els.tuneBulb, "off", "Forecast: fetch cancelled");
      els.forecastStatus.textContent = "Fetch cancelled.";
    } else {
      setBulb(els.tuneBulb, "fault", `Forecast: ${err.message}`);
      els.forecastStatus.textContent = `Failed: ${err.message}`;
    }
    throw err;
  }
}

/** Fetch without playing (page load, office change, locate). */
async function refreshForecast() {
  app.fetchController?.abort();
  const controller = new AbortController();
  app.fetchController = controller;
  clearError();
  try {
    await loadForecast(controller.signal);
  } catch (err) {
    if (!controller.signal.aborted) showError(err.message);
  }
}

function onLocationChange() {
  els.office.value = els.office.value.toUpperCase().replace(/[^A-Z]/g, "");
  const location = readLocation();
  writeLocationParams(location);
  if (location.office.length === 3) refreshForecast();
}

const GEO_ERRORS = {
  1: "Location permission was denied. Enter an office code instead.",
  2: "Your location isn't available right now. Enter an office code instead.",
  3: "Finding your location took too long. Try again, or enter an office code.",
};

async function onLocate() {
  audio.unlock();
  clearError();
  if (!("geolocation" in navigator)) {
    showError("This browser can't share its location. Enter an office code instead.");
    return;
  }
  setKeys({}, { press: true }); // momentary: clicks, doesn't stay down
  tapKey(els.locateKey);
  setBulb(els.tuneBulb, "busy", "Forecast: finding your location...");
  try {
    const position = await new Promise((resolve, reject) =>
      navigator.geolocation.getCurrentPosition(resolve, reject, { timeout: 15000, maximumAge: 600000 }));
    const { office, x, y } = await fetchPoint(position.coords.latitude, position.coords.longitude);
    els.office.value = office;
    els.gridX.value = x;
    els.gridY.value = y;
    writeLocationParams({ office, x, y });
    await refreshForecast();
  } catch (err) {
    const message = GEO_ERRORS[err.code] ?? err.message;
    setBulb(els.tuneBulb, "fault", `Forecast: ${message}`);
    showError(message);
  }
}

const LOCATE_HINT_MS = 3000; // new users: point at Locate if the office is still empty after this

/** Show the big arrow at the Locate key if no office is set soon after load. */
function setupLocateHint() {
  const hide = () => {
    clearTimeout(timer);
    els.locateHint.hidden = true;
  };
  const timer = setTimeout(() => {
    if (!els.office.value.trim()) els.locateHint.hidden = false;
  }, LOCATE_HINT_MS);
  els.locateKey.addEventListener("click", hide, { once: true });
  els.office.addEventListener("input", () => { if (els.office.value.trim()) hide(); });
}

// ------------------------------------------------------------- transport

const player = createPlayer({ onChange: renderTransport });

const CONE = { attack: 0.75, release: 0.23, maxScale: 0.06 }; // per-frame easing toward the bass level

function startCone() {
  if (app.coneFrame) return;
  let level = 0;
  const tick = () => {
    const target = audio.bassLevel();
    level += (target - level) * (target > level ? CONE.attack : CONE.release);
    els.speaker.style.setProperty("--cone", (1 + level * CONE.maxScale).toFixed(3));
    app.coneFrame = requestAnimationFrame(tick);
  };
  app.coneFrame = requestAnimationFrame(tick);
}

function stopCone() {
  cancelAnimationFrame(app.coneFrame);
  app.coneFrame = 0;
  els.speaker.style.setProperty("--cone", "1");
}

function stopStatic() {
  app.staticSound?.stop();
  app.staticSound = null;
}

/** Maps the Player's state to keys, needle, static, cone, and the error box. */
function renderTransport(snap) {
  const { state } = snap;
  const previous = app.lastState;
  app.lastState = state;

  const dancing = state === "tuning" || (state === "playing" && snap.waiting);
  if (dancing) els.needle.dataset.mode = "dance";
  else delete els.needle.dataset.mode;
  els.needle.style.setProperty("--progress", `${(snap.progress * 100).toFixed(2)}%`);

  if (state === "tuning" && previous !== "tuning" && settings.loadingStatic) app.staticSound ??= audio.startStatic();
  if (state === "playing" && app.staticSound) {
    // Crossfade: the static sinks as the voice rises (Classic can't be faded,
    // so for it the static just fades under it).
    if (snap.analysable) audio.fadeInVoice();
    app.staticSound.stop({ crossfade: true });
    app.staticSound = null;
  }
  if (state === "idle" || state === "error") {
    stopStatic();
    resetGeneration();
  }

  if (state === "playing" && snap.analysable) startCone();
  else stopCone();

  if (state === "paused") setKeys({ play: false, pause: true }); // pause pops play up; play (resume) pops pause up
  else if (state === "playing" || state === "tuning") setKeys({ play: true, pause: false });
  else setKeys({ play: false, pause: false });

  els.voiceSelector.disabled = state === "tuning" || state === "playing" || state === "paused";
  if (state === "error" && snap.error) showError(snap.error);
  nowPlaying.setPlaybackState(state);
}

function onPlay() {
  audio.unlock(); // 6.3: first thing in the handler, before any await
  app.pausedBySystem = false;
  const provider = currentProvider();
  provider.unlock?.();
  const { state } = player.snapshot();
  if (state === "paused") return player.resume();
  if (state === "tuning" || state === "playing") return undefined;
  clearError();
  app.fetchController?.abort();
  setKeys({ play: true });
  const { office } = readLocation();
  if (office) nowPlaying.setNowPlaying({ office, voice: providerName(provider) });
  const values = providerSettings(provider);
  return player.play(async (signal) => {
    await loadForecast(signal);
    await prepareProvider(provider);
    const chunks = chunkDialog(currentDialog(), provider.maxChars);
    renderChunks(chunks);
    resetGeneration();
    if (provider.prepare) {
      const counts = { done: 0, total: chunks.length };
      app.generation.set(provider.id, counts);
      renderGeneration(provider, counts);
    }
    return {
      chunks,
      clipFor: (chunk, sig) => synthesize(provider, values, chunk, sig),
    };
  });
}

function onPause() {
  audio.unlock();
  app.pausedBySystem = false;
  const { state } = player.snapshot();
  if (state === "playing") player.pause();
  else if (state === "paused") player.resume();
}

function onStop() {
  audio.unlock();
  app.pausedBySystem = false;
  setKeys({ play: false, pause: false }, { press: true });
  tapKey(els.stopKey);
  app.fetchController?.abort();
  player.stop();
}

// iOS can suspend the context (phone call, lock screen pause): show paused. When the system
// resumes it (lock screen play, call ended), carry on; a pause from the radio's key stays paused.
audio.onStateChange((state) => {
  const snap = player.snapshot();
  if (state !== "running" && snap.state === "playing" && snap.analysable) {
    app.pausedBySystem = true;
    player.pause();
  } else if (state === "running" && app.pausedBySystem && snap.state === "paused") {
    app.pausedBySystem = false;
    player.resume();
  }
});

// ------------------------------------------------------------- building

function selectVoice(id, { userAction = false } = {}) {
  const index = PROVIDERS.findIndex((p) => p.id === id);
  const fromIndex = PROVIDERS.findIndex((p) => p.id === settings.voice);
  settings.voice = id;
  els.voiceSelector.style.setProperty("--pos", String(index));
  els.voiceSelector.querySelector(`input[value="${id}"]`).checked = true;
  if (userAction) {
    saveSettings(settings);
    audio.playSlide({ distance: fromIndex < 0 ? 1 : Math.abs(index - fromIndex) });
  }
  renderText(); // chunk sizes depend on the voice
  const p = PROVIDERS[index];
  if (p.prepare) prepareProvider(p).catch(() => {}); // shown in the panel and bulb
  else checkProvider(p);
}

function buildVoiceSelector() {
  const template = $("voice-option-template");
  els.voiceSelector.style.setProperty("--count", String(PROVIDERS.length));
  for (const p of PROVIDERS) {
    const option = template.content.firstElementChild.cloneNode(true);
    const input = option.querySelector("input");
    input.value = p.id;
    input.setAttribute("aria-label", providerName(p));
    const label = option.querySelector(".voice-label");
    label.append(p.label[0]); // just the name; aria-label above still says "… Voice"
    const bulb = option.querySelector(".bulb");
    setBulb(bulb, "off", `${providerName(p)}: not checked`);
    app.bulbs.set(p.id, bulb);
    input.addEventListener("change", () => {
      audio.unlock();
      selectVoice(p.id, { userAction: true });
    });
    els.voiceSelector.append(option);
  }
}

function settingInput(setting, value) {
  if (setting.type === "select") {
    const select = document.createElement("select");
    select.append(new Option(value, value, true, true)); // filled in by prepare()
    return select;
  }
  const input = document.createElement("input");
  input.type = setting.type;
  input.value = value;
  input.placeholder = setting.placeholder ?? "";
  input.autocomplete = "off";
  input.spellcheck = false;
  return input;
}

/** A link that opens in a new tab. */
function externalLink(href, text, className) {
  const link = Object.assign(document.createElement("a"), { href, target: "_blank", rel: "noopener", textContent: text });
  if (className) link.className = className;
  return link;
}

/** The panel's one-line blurb, with its aboutLink text turned into a link. */
function aboutParagraph(p) {
  const about = Object.assign(document.createElement("p"), { className: "panel-about" });
  const { text, href } = p.aboutLink;
  const [start, ...rest] = p.about.split(text);
  about.append(start, externalLink(href, text), rest.join(text));
  return about;
}

/** One labeled setting. Edits are saved as typed; a select re-prepares, other inputs re-check on change. */
function settingField(p, setting, value) {
  const field = document.createElement("div");
  field.className = "field";
  const id = `${p.id}-${setting.key}`;
  const label = document.createElement("label");
  label.htmlFor = id;
  const labelText = `${setting.label}:`;
  if (setting.helpUrl) label.append(externalLink(setting.helpUrl, labelText, "help-link"));
  else label.textContent = labelText;
  const input = settingInput(setting, value);
  input.id = id;
  const isSelect = setting.type === "select";
  input.addEventListener(isSelect ? "change" : "input", () => {
    settings.providers[p.id] = { ...settings.providers[p.id], [setting.key]: input.value.trim() };
    saveSettings(settings);
    if (isSelect) reprepareProvider(p);
  });
  if (!isSelect) input.addEventListener("change", () => checkProvider(p));
  field.append(label, input);
  return { field, input };
}

function buildVoicePanels() {
  const before = els.settings.firstElementChild;
  for (const p of PROVIDERS) {
    const section = document.createElement("section");
    section.className = "settings-section";
    const heading = document.createElement("h2");
    heading.textContent = `${p.label[0]} Text to Speech`;
    const form = document.createElement("form"); // keeps password managers happy
    form.addEventListener("submit", (e) => e.preventDefault());
    section.append(heading, aboutParagraph(p), form);
    const selects = new Map();
    const values = providerSettings(p);
    for (const setting of p.settings) {
      const { field, input } = settingField(p, setting, values[setting.key]);
      if (setting.type === "select") selects.set(setting.key, input);
      form.append(field);
    }
    const panel = { status: document.createElement("p"), button: null, progress: null,
      generation: null, generationLabel: null, estimate: null, selects };
    if (p.prepare) {
      panel.button = Object.assign(document.createElement("button"), {
        type: "button", className: "panel-button", textContent: p.prepareLabel ?? "Prepare",
      });
      panel.button.addEventListener("click", () => prepareProvider(p).catch(() => {}));
      panel.progress = Object.assign(document.createElement("progress"), { className: "panel-progress", max: 1, hidden: true });
      panel.generationLabel = Object.assign(document.createElement("p"), { className: "panel-status", hidden: true });
      panel.generation = Object.assign(document.createElement("progress"),
        { className: "panel-progress", max: 1, value: 0, hidden: true });
      section.append(panel.button, panel.progress, panel.generationLabel, panel.generation);
    }
    panel.status.className = "panel-status";
    panel.status.setAttribute("aria-live", "polite");
    section.append(panel.status);
    if (p.estimate) {
      panel.estimate = Object.assign(document.createElement("p"), { className: "panel-status", hidden: true });
      section.append(panel.estimate);
    }

    app.panels.set(p.id, panel);
    els.settings.insertBefore(section, before);
  }
}

/** The local (grid) forecast isn't an AFD section, so it gets its own toggle: ignore.local. */
const LOCAL_FORECAST_TOGGLE = { id: "local", label: "Local Forecast", note: "The short forecast for your grid point, read before the discussion" };

function buildSectionToggles() {
  for (const section of [LOCAL_FORECAST_TOGGLE, ...SECTIONS]) {
    const label = document.createElement("label");
    if (section === LOCAL_FORECAST_TOGGLE) label.classList.add("special-toggle");
    const box = Object.assign(document.createElement("input"), { type: "checkbox", checked: !settings.ignore[section.id] });
    box.addEventListener("change", () => {
      settings.ignore[section.id] = !box.checked;
      saveSettings(settings);
      renderText(); // 2.5: re-process the loaded text, no re-fetch
    });
    label.append(box, ` ${section.label}`);
    if (section.note) label.title = section.note;
    els.sectionToggles.append(label);
  }
}

function init() {
  buildVoiceSelector();
  buildVoicePanels();
  buildSectionToggles();
  els.loadingStatic.checked = settings.loadingStatic;
  els.loadingStatic.addEventListener("change", () => {
    settings.loadingStatic = els.loadingStatic.checked;
    saveSettings(settings);
    if (!settings.loadingStatic) stopStatic();
  });
  els.resetSettings.addEventListener("click", () => {
    resetSettings();
    // Reload without the query (office, x, y) so nothing from before carries over.
    // loadSettings() and the voice panels fill in the defaults again.
    window.location.replace(window.location.pathname);
  });
  els.shareCrashlog.addEventListener("click", shareCrashLog);
  for (const p of PROVIDERS) if (p.id !== settings.voice) checkProvider(p);
  selectVoice(settings.voice);

  els.locateKey.addEventListener("click", onLocate);
  els.playKey.addEventListener("click", onPlay);
  els.pauseKey.addEventListener("click", onPause);
  els.stopKey.addEventListener("click", onStop);
  // Lock screen play/pause press the radio's keys. Their pause only pauses (onPause toggles).
  nowPlaying.setSystemControls({
    play: () => { if (player.snapshot().state !== "playing") onPlay(); },
    pause: () => { if (player.snapshot().state === "playing") onPause(); },
  });
  for (const input of [els.office, els.gridX, els.gridY]) input.addEventListener("change", onLocationChange);
  for (const input of [els.gridX, els.gridY]) {
    input.addEventListener("input", () => { input.value = input.value.replace(/\D/g, ""); });
  }
  els.office.addEventListener("input", () => { els.office.value = els.office.value.toUpperCase(); });

  if (!audio.isSupported()) {
    showError("This browser has no Web Audio, so only the Classic voice can play.");
  }

  const location = readLocationParams();
  els.office.value = location.office;
  els.gridX.value = location.x;
  els.gridY.value = location.y;
  if (location.office) refreshForecast(); // fetch, never autoplay (6.3)
  setupLocateHint();

  pruneCache();
}

init();
