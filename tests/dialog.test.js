// Tests for the text pipeline (dialog, words, rules), plus app.test.js, which runs with them.
// Run python3 serve.py and open /tests/ in a browser. See tests/README.md.

import * as rules from "../js/rules.data.js";
import { parseAfd, buildDialog, cleanText, chunkText, chunkDialog, dialMarks, defaultIgnore, signoffNames, pauseAtLineBreaks,
  speakableHeader, sectionIdFor, greeting } from "../js/dialog.js";
import { numberToWords, ordinalWords, spokenTime } from "../js/words.js";
import { PROVIDERS } from "../js/voices.js";
import { audioCacheKey } from "../js/storage.js";
import { appTests } from "./app.test.js";

// ---------------------------------------------------------- tiny runner
const results = [];
const reports = [];
const test = (name, fn) => results.push({ name, fn });
const report = (title, lines) => reports.push({ title, lines });
function assert(cond, message = "assertion failed") {
  if (!cond) throw new Error(message);
}
function eq(actual, expected, message = "") {
  if (actual !== expected) throw new Error(`${message} expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
}
function includes(text, part) {
  if (!text.includes(part)) throw new Error(`expected to contain ${JSON.stringify(part)}:\n${text}`);
}
function excludes(text, part) {
  if (text.includes(part)) throw new Error(`expected NOT to contain ${JSON.stringify(part)}:\n${text}`);
}
async function run() {
  let failed = 0;
  const out = [];
  for (const { name, fn } of results) {
    try {
      await fn();
      out.push(`ok   ${name}`);
    } catch (err) {
      failed++;
      out.push(`FAIL ${name}\n     ${String(err.message).replace(/\n/g, "\n     ")}`);
    }
  }
  const summary = `${failed ? "FAIL" : "PASS"} ${results.length - failed}/${results.length}`;
  const text = [summary, "", ...out, "", ...reports.flatMap((r) => [`--- ${r.title}`, ...r.lines, ""])].join("\n");
  if (globalThis.document) {
    document.title = summary;
    document.getElementById("results").textContent = text;
  }
  console.log(text);
}

// ------------------------------------------------------------ fixtures
// Every fixtures/afd-*/ folder listed in fixtures/index.json (written by
// download_fixtures.py). Whole-set checks run on all of them; the golden checks
// that quote exact text read the first set, GOLDEN.
const FIXTURES = new URL("./fixtures/", import.meta.url);
const GOLDEN = "afd-2026-11-29";
const index = await (await fetch(new URL("index.json", FIXTURES))).json();
const fixtures = (await Promise.all(index.folders.map(async (folder) => {
  const dir = new URL(`${folder}/`, FIXTURES);
  const manifest = await (await fetch(new URL("manifest.json", dir))).json();
  return Promise.all(manifest.files.map(async (file) => {
    const office = file.replace(".txt", "");
    return { folder, office, label: `${manifest.date} ${office}`, raw: await (await fetch(new URL(file, dir))).text() };
  }));
}))).flat();
const NOW = new Date(2026, 10, 29, 14, 5);
const parsed = fixtures.map((f) => ({ ...f, afd: parseAfd(f.raw) }));
const dialogs = parsed.map((f) => ({ ...f,
  segments: buildDialog({ afd: f.afd, grid: null, now: NOW, ignore: defaultIgnore() }) }));
const golden = (list, office) => list.find((f) => f.folder === GOLDEN && f.office === office);
const textOf = (office) => golden(dialogs, office).segments.map((s) => s.text).join("\n\n");

// ------------------------------------------------------------- parsing
test(`all ${fixtures.length} fixtures (${index.folders.length} sets) parse without error`, () => {
  const bad = parsed.filter((f) => f.afd.error || !f.afd.sections.length).map((f) => `${f.label}: ${f.afd.error}`);
  eq(bad.join("; "), "");
});

test("every fixture has an office line and issue time", () => {
  const bad = parsed.filter((f) => !f.afd.officeLine || !f.afd.issuedAt).map((f) => f.label);
  eq(bad.join(","), "");
});

test("every section maps to a known id or other", () => {
  const ids = new Set([...rules.SECTIONS.map((s) => s.id), "other"]);
  for (const f of parsed) for (const s of f.afd.sections) assert(ids.has(s.id), `${f.label}: ${s.id}`);
});

test("parseAfd never throws on junk", () => {
  for (const junk of [undefined, null, "", "hello", "$$", ".X...", "\n\n&&\n$$\n"]) parseAfd(junk);
  assert(parseAfd("").error);
  assert(parseAfd("just some words").error);
});

test("header normalization", () => {
  eq(sectionIdFor("SHORT TERM /THROUGH MONDAY/"), "shortTerm");
  eq(sectionIdFor("Short Term(This evening through Tuesday)"), "shortTerm");
  eq(sectionIdFor("UPDATE at 149am"), "update");
  eq(sectionIdFor("PREV DISCUSSION 1135"), "discussion");
  eq(sectionIdFor("KEY MESSAGE 2"), "keyMessages");
  eq(sectionIdFor("KEY MESSAGES"), "keyMessages"); // KEY is also an office code
  eq(sectionIdFor("KEY WATCHES/WARNINGS/ADVISORIES"), "watches");
  eq(sectionIdFor("REV Watches/Warnings/Advisories"), "watches");
  eq(sectionIdFor("Marine/Surf"), "marine");
  eq(sectionIdFor("EASTERN MICRONESIA"), "other");
});

test("AFC two-line dividers are found", () => {
  const afc = golden(parsed, "AFC").afd;
  assert(afc.sections.length >= 3, `only ${afc.sections.length} sections`);
  assert(afc.sections.some((s) => /SOUTHWEST ALASKA/.test(s.rawHeader)));
});

// ------------------------------------------------------------ sign-off
test("sign-off keeps names only", () => {
  eq(signoffNames("SHORT TERM...Sarment\nLONG TERM....Sarment\nAVIATION...JM\n\nVisit us at www.weather.gov/sanfrancisco").join(","), "Sarment");
  eq(signoffNames("DISCUSSION...MLB\nAVIATION...Frazier/AK").join(","), "Frazier");
  eq(signoffNames("DISCUSSION...11").join(","), "");
  eq(signoffNames("Marianas: Mesa\nEast Micronesia: Whisnant").join(","), "Mesa,Whisnant");
  eq(signoffNames("www.weather.gov/Boise\nInteract with us via social media:").join(","), "");
  eq(signoffNames("FORECASTER...26-Grzywacz").join(","), "Grzywacz");
  eq(signoffNames("LaPlante").join(","), "LaPlante");
});

// ------------------------------------------------------------ dialog
test("intro line names the office, state, time, date, and forecaster", () => {
  includes(textOf("MTR"), "from the San Francisco, California office, issued at ten forty-three AM on Sunday November twenty-ninth, by Sarment.");
  includes(textOf("EPZ"), "El Paso, Texas and Santa Teresa, New Mexico office");
});

test("greeting hours (Q5)", () => {
  includes(greeting(new Date(2026, 10, 29, 4, 0)), "Good morning!");
  includes(greeting(new Date(2026, 10, 29, 12, 30)), "Good afternoon!");
  includes(greeting(new Date(2026, 10, 29, 18, 0)), "Good evening!");
  includes(greeting(new Date(2026, 10, 29, 2, 0)), "Hello!");
  eq(greeting(NOW), "Good afternoon! It's two oh five PM, Sunday November twenty-ninth.");
});

test("ignored sections are left out, toggles re-process", () => {
  const mtr = golden(parsed, "MTR").afd;
  const withAviation = buildDialog({ afd: mtr, grid: null, now: NOW, ignore: {} }).at(-1).text;
  const without = buildDialog({ afd: mtr, grid: null, now: NOW, ignore: { aviation: true } }).at(-1).text;
  assert(withAviation.length > without.length);
  includes(withAviation.toLowerCase(), "aviation");
});

test("local forecast segment", () => {
  const segs = buildDialog({ afd: null, grid: { name: "This Afternoon", detailedForecast: "Rain. High near 55, with temps falling. Winds 10-15 mph." }, now: NOW, ignore: {} });
  eq(segs.map((s) => s.id).join(","), "greeting,local");
  eq(segs[1].text, "Locally this afternoon: Rain. High near 55, with temperatures falling. Winds 10 to 15 miles per hour.");
  eq(segs[0].cache, false);
});

// -------------------------------------------------------------- golden
test("dictionary replacement is whole-word (no Pacificific, attemperatures)", () => {
  const out = cleanText("The Pacific low attempts to deepen; Pac NW temps fall.");
  includes(out, "The Pacific low attempts");
  includes(out, "Pacific NW".replace("NW", "northwest"));
  includes(out, "temperatures fall");
});

test("AR is not Arkansas in body text; states only in office line", () => {
  excludes(cleanText("An AR will bring heavy rain to OR and WA."), "Arkansas");
  excludes(cleanText("An AR will bring heavy rain to OR and WA."), "Oregon");
});

test("spoken headers", () => {
  eq(speakableHeader("SHORT TERM /THROUGH MONDAY/"), "Short term, through monday:");
  eq(speakableHeader("TIDES/COASTAL FLOODING"), "Tides and coastal flooding:");
  eq(speakableHeader("KEY MESSAGE 1"), "Key message 1:");
  eq(speakableHeader("Central and Eastern Interior..."), "Central and eastern interior:");
  eq(cleanText(speakableHeader("AVIATION /18Z TAFS THROUGH 18Z MONDAY/")), "Aviation, 18 Zulu TAFs through 18 Zulu monday:");
  eq(speakableHeader("PBZ WATCHES/WARNINGS/ADVISORIES", "PBZ"), "Watches, warnings, and advisories:");
});

test("Zulu times only when certainly a time", () => {
  eq(cleanText("VFR through 18Z."), "V-F-R through 18 Zulu.");
  eq(cleanText("Winds from 04-08Z and at 1800Z."), "Winds from 04 to 08 Zulu and at 1800 Zulu.");
  eq(cleanText("Around 6z tonight."), "Around 6 Zulu tonight.");
  eq(cleanText("At 00Z, 0000Z, 00-06Z, and 18-00Z."), "At quad zero zulu, quad zero zulu, quad zero to 06 Zulu, and 18 to quad zero zulu.");
  eq(cleanText("Code AZ1800Z or 99Z or 2575Z."), "Code AZ1800Z or 99Z or 2575Z.");
});

test("every Zulu-looking token in the fixtures is converted", () => {
  const left = [];
  for (const s of dialogs) for (const seg of s.segments) {
    for (const m of seg.text.matchAll(/(?<![A-Za-z0-9])\d{1,4}[Zz](?![A-Za-z0-9])/g)) left.push(`${s.label}:${m[0]}`);
  }
  eq(left.slice(0, 20).join(" "), "");
});

test("numbers, units, symbols", () => {
  eq(cleanText("Highs in the upper 40s to low 50s."), "Highs in the upper forties to low fifties.");
  eq(cleanText("Near 50F, 10 deg colder."), "Near 50 degrees, 10 degrees colder.");
  eq(cleanText("At 500mb and 850 mb."), "At 500 millibar and 850 millibar.");
  eq(cleanText("Ceilings near 5kft, vis 6SM."), "Ceilings near 5 thousand feet, visibility 6 statute miles.");
  eq(cleanText("Within 10 nm, about 0.25in or 1/2 inch."), "Within 10 nautical miles, about 0.25 inches or one half inch.");
  eq(cleanText("Gusts 20-30 mph, ~3 inches, <10% chance, >60kts, 6+ inches, +/- 2, rain & snow."),
    "Gusts 20 to 30 miles per hour, about 3 inches, less than 10 percent chance, more than 60 knots, 6 or more inches, plus or minus 2, rain and snow.");
  eq(cleanText("Models, e.g. GFS vs ECMWF."), "Models, for example G-F-S versus European model.");
  eq(cleanText("Wly winds become NWerly."), "westerly winds become northwesterly.");
});

test("times and days", () => {
  eq(cleanText("Updated 1224 PM EST Sun Nov 29 2026"), "Updated twelve twenty-four PM Sunday November 29 2026");
  eq(cleanText("Rain Mon night, dry Tue-Thu, then Fri through Sun. The Sun sets."),
    "Rain Monday night, dry Tuesday through Thursday, then Friday through Sunday. The Sun sets.");
  eq(cleanText("Issued at 1042 AM PST Sun Nov 29 2026\nSnow tonight."), "Snow tonight.");
  eq(cleanText("High tide at 2:32 PM Sunday, wind until 6 PM CST."), "High tide at two thirty-two PM Sunday, wind until six PM.");
});

test("times read without periods, short time zones dropped", () => {
  eq(cleanText("Fog through 10 AM PT this morning."), "Fog through ten AM this morning.");
  eq(cleanText("From 12 PM CT to 8 PM CT ahead of storms."), "From noon to eight PM ahead of storms.");
  eq(cleanText("Until 9 PM PDT, then 7 AM ET Monday."), "Until nine PM, then seven AM Monday.");
  eq(cleanText("Through 00Z (6 PM CT) this evening."), "Through quad zero zulu (six PM) this evening.");
  excludes(cleanText("Winds ease after 4 PM."), "..");
});

test("chunker does not split right after a time", () => {
  const text = cleanText("Dense fog continues through 10 PM PT this evening for the coast and some of the inland valleys where visibility may drop under a quarter mile at times overnight.");
  for (const max of [60, 80, 120, 200]) {
    for (const c of chunkText(text, max)) assert(!/\b[AP]M$/.test(c), `${max}: ${JSON.stringify(c)}`);
  }
});

test("hard wraps unwrap, bullets become sentences", () => {
  eq(cleanText(" - Rain, wind, and a slight\n   chance of thunder\n\n - Minor coastal\n   flooding"),
    "Rain, wind, and a slight chance of thunder.\n\nMinor coastal flooding.");
  eq(cleanText("Outlook:\n\n- Dry today!\n\n- Snow tonight\n\nThen cold."),
    "Outlook:\n\nDry today!\n\nSnow tonight.\n\nThen cold.");
});

test("watches block is off by default", () => {
  excludes(textOf("ABQ").toLowerCase(), "watches, warnings, and advisories:");
});

test("watches block drops zone codes, speaks states", () => {
  // Off by default, so turn it on for this check.
  const withWatches = (office) => buildDialog({ afd: golden(parsed, office).afd, grid: null, now: NOW,
    ignore: { ...defaultIgnore(), watches: false } }).map((s) => s.text).join("\n\n");
  const out = withWatches("SGF");
  includes(out, "Kansas: Wind Advisory until six PM this evening.");
  excludes(out, "KSZ");
  includes(withWatches("ABQ").toLowerCase(), "watches, warnings, and advisories:");
});

// ------------------------------------------------------------- chunking
test("no chunk exceeds maxChars, nothing is lost", () => {
  for (const p of PROVIDERS) {
    for (const s of dialogs) {
      const chunks = chunkDialog(s.segments, p.maxChars);
      for (const c of chunks) assert(c.text.length <= p.maxChars, `${p.id} ${s.label}: ${c.text.length} ${JSON.stringify(c.text)}`);
      const words = (t) => t.split(/\s+/).filter(Boolean).join(" ");
      eq(words(chunks.map((c) => c.text).join(" ")), words(s.segments.map((x) => x.text).join(" ")), `${p.id} ${s.label}`);
    }
  }
});

test("dial marks: one per section read, in order, each where its header is spoken", () => {
  for (const s of dialogs) {
    const discussion = s.segments.find((x) => x.id === "discussion");
    if (!discussion) continue;
    const read = s.afd.sections.filter((x) => x.id === "other" || !defaultIgnore()[x.id]);
    eq(discussion.marks.length, read.length, `${s.label} marks`);
    for (const m of discussion.marks) {
      // the mark's offset is the first character of that section's spoken header
      assert(/^[A-Z]/.test(discussion.text.slice(m.at)), `${s.label} ${m.id}: ${JSON.stringify(discussion.text.slice(m.at, m.at + 30))}`);
      assert(discussion.text.slice(m.at - 2, m.at) === "\n\n", `${s.label} ${m.id} starts a paragraph`);
    }
    for (const p of PROVIDERS) {
      const marks = dialMarks(chunkDialog(s.segments, p.maxChars));
      eq(marks.length, read.length, `${p.id} ${s.label}`);
      marks.forEach((m, i) => assert(m.at > 0 && m.at < 1 && (i === 0 || m.at > marks[i - 1].at), `${p.id} ${s.label} ${m.id} ${m.at}`));
    }
  }
  eq(dialMarks([]).length, 0);
});

test("chunker never splits numbers or words", () => {
  const chunks = chunkText("Rainfall of 1,250.75 inches is not expected, though 0.25 is.", 20);
  for (const c of chunks) assert(!/^[\d.,]/.test(c) || /^\d/.test(c), c);
  assert(chunks.some((c) => c.includes("1,250.75")), chunks.join("|"));
});

test("line breaks become pauses for the voice", () => {
  eq(pauseAtLineBreaks("no major changes.\n\nRGass\n\nShort term:\n\n(Tonight through Monday)\nEnd of forecast."),
    "no major changes.\n\nRGass.\n\nShort term:\n\n(Tonight through Monday).\nEnd of forecast.");
  eq(pauseAtLineBreaks("one, \ntwo"), "one, \ntwo");
});

// --------------------------------------------------------------- words
test("number words", () => {
  eq(numberToWords(42), "forty-two");
  eq(numberToWords(1205), "one thousand two hundred five");
  eq(ordinalWords(29), "twenty-ninth");
  eq(ordinalWords(1), "first");
  eq(ordinalWords(20), "twentieth");
  eq(spokenTime(0, 0), "midnight");
  eq(spokenTime(12, 0), "noon");
  eq(spokenTime(22, 43), "ten forty-three PM");
});

// ------------------------------------------------------ rules stay data
test("rules.data.js exports only data", () => {
  const isData = (v) => v === null || ["string", "number", "boolean"].includes(typeof v) || v instanceof RegExp
    || (Array.isArray(v) && v.every(isData))
    || (Object.getPrototypeOf(v) === Object.prototype && Object.values(v).every(isData));
  for (const [name, value] of Object.entries(rules)) assert(isData(value), `${name} holds non-data`);
});

test("SECTIONS entries are complete", () => {
  eq(rules.SECTIONS.length, 19);
  for (const s of rules.SECTIONS) {
    for (const k of ["id", "label", "match", "defaultIgnore", "spec", "note"]) assert(k in s, `${s.id} missing ${k}`);
  }
});

// ----------------------------------------------------------- cache keys
test("cache keys change with text and sound settings, not the API key", async () => {
  const eleven = PROVIDERS.find((p) => p.id === "elevenlabs");
  const base = { apiKey: "k1", voiceId: "v1" };
  const key = await audioCacheKey(eleven, base, "hello");
  assert(typeof key === "string" && key.length === 64);
  assert(key !== (await audioCacheKey(eleven, base, "hello!")), "text");
  assert(key !== (await audioCacheKey(eleven, { ...base, voiceId: "v2" }, "hello")), "voice");
  eq(await audioCacheKey(eleven, { ...base, apiKey: "k2" }, "hello"), key, "api key");
  for (const id of ["classic", "piper", "kokoro"]) {
    eq(await audioCacheKey(PROVIDERS.find((p) => p.id === id), {}, "hello"), null, id);
  }
});

// -------------------------------------------- app (see app.test.js)
appTests({ test, assert, eq, includes });

// ------------------------------------------------------------- reports
{
  const issues = parsed.filter((f) => f.afd.specIssues.length).map((f) => `${f.label}: ${f.afd.specIssues.join("; ")}`);
  report(`Spec deviations (NWSI 10-503), ${issues.length} fixtures`, issues);

  const others = new Map();
  for (const f of parsed) for (const s of f.afd.sections) {
    if (s.id === "other") others.set(s.rawHeader, [...(others.get(s.rawHeader) ?? []), f.label]);
  }
  report("Headers spoken as 'other'", [...others].map(([h, o]) => `${h}  (${o.join(", ")})`));

  const kept = new Set([...Object.values(rules.ACRONYMS), "AM", "PM"]); // spoken times are meant to stay
  const counts = new Map();
  const examples = new Map();
  for (const s of dialogs) for (const seg of s.segments) {
    for (const m of seg.text.matchAll(/(?<![A-Za-z0-9])[A-Z][A-Z0-9]*[A-Z][A-Za-z0-9]*(?![A-Za-z0-9])/g)) {
      const w = m[0];
      if (kept.has(w) || /^[A-Z]-/.test(w)) continue;
      counts.set(w, (counts.get(w) ?? 0) + 1);
      if (!examples.has(w)) examples.set(w, `${s.label}: ...${seg.text.slice(Math.max(0, m.index - 40), m.index + 40).replace(/\n/g, " ")}...`);
    }
  }
  const worst = [...counts].sort((a, b) => b[1] - a[1]);
  report("Worst words: all-caps tokens left in the output (to-do list for rules.data.js)",
    [worst.slice(0, 80).map(([w, n]) => `${w}:${n}`).join(" "), "", ...worst.slice(0, 30).map(([w]) => `${w}  ${examples.get(w)}`)]);
}

await run();
