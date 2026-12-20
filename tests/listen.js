// "Human listen": phrases that need an ear, not an assertion. Each case runs the real cleanup
// (cleanText) and plays the result through the chosen voice. Open /tests/listen.html.

import { cleanText, greeting, speakableHeader, speakOfficeLine } from "../js/dialog.js";
import { PROVIDERS } from "../js/voices.js";
import { loadSettings } from "../js/storage.js";
import * as audio from "../js/audio.js";

/**
 * raw: NWS-style input, run through cleanText. spoken: a function instead, for text built elsewhere.
 * listen: what to listen for. group: starts a new heading. Sources: REWRITE_INSTRUCTIONS 2.6-2.10, rules.data.js.
 */
const CASES = [
  { group: "Times" },
  { title: "PM before a two-letter zone", raw: "Dense fog continues through 10 PM PT this evening for the coast and valleys.",
    listen: "No long pause after \"ten PM\", no \"P T\"." },
  { title: "AM before a two-letter zone", raw: "Fog through 10 AM PT this morning as visibilities improve.",
    listen: "\"ten AM this morning\" flows as one phrase." },
  { title: "Two times in one sentence", raw: "Wind Advisory from 12 PM CT to 8 PM CT ahead of the front.",
    listen: "\"from noon to eight PM ahead of the front\", no zones spoken." },
  { title: "Time in parentheses", raw: "Showers end by 00Z (6 PM CT) this evening.",
    listen: "\"quad zero zulu\", then \"six PM\" inside the aside sounds natural." },
  { title: "Time with minutes, time at sentence end", raw: "High tide at 2:32 PM Sunday, wind until 6 PM CST. Calm after that.",
    listen: "\"two thirty-two PM Sunday\" with no stop; a normal sentence break after \"six PM\"." },
  { title: "Midnight and AM range", raw: "Frost Advisory from 12 AM to 9 AM PST Monday.",
    listen: "\"from midnight to nine AM Monday\"." },
  { title: "Long sentence (would split into chunks)", raw: "Dense fog continues through 10 PM PT this evening for the coast and some of the inland valleys where visibility may drop under a quarter mile at times overnight.",
    listen: "One smooth sentence, no break after \"ten PM\"." },
  { title: "Greeting", spoken: () => greeting(new Date(2026, 10, 29, 14, 5)),
    listen: "\"It's two oh five PM, Sunday...\" with only the comma pause." },

  { group: "Letters, words, and Zulu times" },
  { title: "Aviation letters and Zulu ranges", raw: "VFR with MVFR cigs and LLWS through 18Z, then IFR 04-08Z and again at 1800Z.",
    listen: "V-F-R / M-V-F-R / I-F-R as crisp letters; \"18 Zulu\", \"04 to 08 Zulu\", \"1800 Zulu\" read as times." },
  { title: "Met terms said as words", raw: "MUCAPE near 1500 J/kg, PWATs near 1.5 inches, and a 50 kt LLJ with WAA.",
    listen: "\"cape\" as a word (not C-A-P-E), \"joules per kilogram\", decimals read right." },
  { title: "Models", raw: "Models, e.g. GFS vs ECMWF and the NBM, agree on Wly winds becoming NWerly.",
    listen: "\"for example\" with no stop after it, G-F-S and N-B-M as letters, \"northwesterly\"." },
  { title: "State codes left alone in body text", raw: "An atmospheric river (AR) moves into LA and OR, OK for the US 101 corridor.",
    listen: "How each voice reads AR, LA, OR, OK, US. These are kept as written on purpose (2.8)." },

  { group: "Numbers, units, symbols" },
  { title: "Decades, pressure, heights", raw: "Highs in the upper 50s to lower 60s under a 500mb ridge, 5kft winds near 40 kts, 6SM visibility.",
    listen: "\"upper fifties\", \"five hundred millibar\", \"5 thousand feet\", \"statute miles\"." },
  { title: "Symbols and fractions", raw: "Gusts 20-30 mph, ~3 inches, <10% chance, 6+ inches, 1/2 mile, +/- 2.",
    listen: "\"20 to 30\", \"about\", \"less than\", \"or more\", \"one half\", \"plus or minus\"." },
  { title: "Degrees, percent, shorthand", raw: "t-storms with temps near 70F and RH near 20 percent. PoPs near 40%.",
    listen: "\"thunderstorms\", \"70 degrees\", \"relative humidity\", \"probabilities of precipitation\"." },

  { group: "Places, days, headers" },
  { title: "Point, Pacific, attempts", raw: "Pigeon Pt to Pt Pinos, the Pacific coast, and attempts at clearing.",
    listen: "\"Point\" twice; \"Pacific\" and \"attempts\" untouched (the old Pacificific bug)." },
  { title: "Days vs the Sun", raw: "Rain Mon night, dry Tue-Thu, then Fri through Sun. The Sun sets.",
    listen: "Days expanded; \"The Sun sets\" stays the sun." },
  { title: "Section header with Zulu times", spoken: () => cleanText(speakableHeader("AVIATION /18Z TAFS THROUGH 18Z MONDAY/")),
    listen: "Header with a natural pause at the colon, \"TAFs\" said right." },
  { title: "Header with a slash", spoken: () => cleanText(speakableHeader("TIDES/COASTAL FLOODING")),
    listen: "\"Tides and coastal flooding:\" sounds like a heading, not shouted." },
  { title: "Office line", spoken: () => `From the ${speakOfficeLine("San Francisco Bay Area/Monterey CA")} office.`,
    listen: "\"San Francisco Bay Area and Monterey, California\"." },
];

// Case numbers shown on the page, skipping group headings.
const NUMBER = new Map(CASES.filter((c) => !c.group).map((c, n) => [c, n + 1]));

const settings = loadSettings();
const els = {
  voice: document.getElementById("voice"),
  all: document.getElementById("all"),
  pause: document.getElementById("pause"),
  stop: document.getElementById("stop"),
  status: document.getElementById("status"),
  cases: document.getElementById("cases"),
};
const prepared = new Map();
let controller = null;
let current = null; // the clip that is playing
let paused = false;
let onResume = null; // resolves a wait for the Resume press

function setPaused(value) {
  paused = value;
  els.pause.textContent = paused ? "Resume" : "Pause";
  if (paused) current?.pause();
  else {
    current?.resume();
    onResume?.();
    onResume = null;
  }
}

const valuesFor = (p) => {
  const saved = settings.providers?.[p.id] ?? {};
  return Object.fromEntries(p.settings.map((s) => [s.key, saved[s.key] ?? s.default]));
};
const textFor = (c) => {
  return c.spoken ? c.spoken() : cleanText(c.raw);
};
const status = (text) => { els.status.textContent = text; };

function render() {
  els.cases.replaceChildren(...CASES.map((c, i) => {
    if (c.group) {
      const h = document.createElement("h2");
      h.className = "group";
      h.textContent = c.group;
      return h;
    }
    const div = document.createElement("div");
    div.className = "case";
    const h2 = document.createElement("h2");
    h2.textContent = `${NUMBER.get(c)}. ${c.title} `;
    const button = document.createElement("button");
    button.textContent = "Play";
    button.addEventListener("click", () => run([i]));
    h2.append(button);
    const line = (cls, label, text) => {
      const p = document.createElement("div");
      p.className = cls;
      p.textContent = `${label}: ${text}`;
      return p;
    };
    div.append(h2);
    if (c.raw) div.append(line("raw", "before (NWS text)", c.raw));
    div.append(line("spoken", "after processing (spoken)", textFor(c)), line("listen", "listen for", c.listen));
    return div;
  }));
}

async function playOne(provider, values, text, signal) {
  const clip = await provider.createClip(text, values, { signal, audio });
  // Paused while this case was generating: hold it until Resume (or Stop).
  if (paused && !signal.aborted) await new Promise((resolve) => { onResume = resolve; signal.addEventListener("abort", resolve, { once: true }); });
  if (signal.aborted) return;
  current = clip;
  await new Promise((resolve, reject) => {
    clip.on("ended", resolve);
    clip.on("error", reject);
    signal.addEventListener("abort", () => { clip.stop(); resolve(); }, { once: true });
    clip.play();
  });
  current = null;
}

async function run(indexes) {
  audio.unlock(); // inside the click, before any await
  const provider = PROVIDERS.find((p) => p.id === els.voice.value);
  provider.unlock?.();
  controller?.abort();
  current?.stop();
  setPaused(false);
  controller = new AbortController();
  const { signal } = controller;
  const values = valuesFor(provider);
  const rows = [...els.cases.children]; // one per CASES entry, group headings included
  try {
    if (provider.prepare && !prepared.has(provider.id)) {
      prepared.set(provider.id, provider.prepare(values, {
        signal, onProgress: ({ text }) => status(`${provider.label.join(" ")}: ${text}`),
      }).catch((err) => { prepared.delete(provider.id); throw err; }));
    }
    await prepared.get(provider.id);
    for (const i of indexes) {
      if (signal.aborted) break;
      rows.forEach((r, j) => r.classList.toggle("playing", j === i));
      status(`Generating ${NUMBER.get(CASES[i])}...`);
      const text = textFor(CASES[i]);
      await playOne(provider, values, text, signal);
      status("");
    }
  } catch (err) {
    if (err?.name !== "AbortError") status(String(err?.message ?? err));
  } finally {
    rows.forEach((r) => r.classList.remove("playing"));
  }
}

for (const p of PROVIDERS) els.voice.append(new Option(p.label.join(" "), p.id, false, p.id === settings.voice));
els.all.addEventListener("click", () => run(CASES.flatMap((c, i) => (c.group ? [] : [i]))));
els.pause.addEventListener("click", () => setPaused(!paused));
els.stop.addEventListener("click", () => { controller?.abort(); current?.stop(); setPaused(false); status("Stopped."); });
render();
