// Pure: raw AFD -> parsed sections -> speakable dialog -> chunks.
// Every transformation is a named step; the data lives in rules.data.js.

import {
  AFD_SPEC, SECTIONS, ACRONYMS, SHORTHAND, FAA_CONTRACTIONS, REGEX_RULES,
  DECADES, DAYS, DAY_FOLLOWERS, DAY_RANGE_WORDS, MONTHS, STATES,
} from "./rules.data.js";
import { spokenTime, spokenDate, parseClock, joinList, MONTH_INDEX } from "./words.js";

/**
 * @typedef {Object} AfdSection
 * @property {string} id         SECTIONS id, or "other"
 * @property {string} rawHeader  divider text between "." and "..."
 * @property {string} body
 *
 * @typedef {Object} ParsedAfd
 * @property {string|null} office      3-letter office code (from the AWIPS ID)
 * @property {string|null} officeLine  e.g. "San Francisco CA"
 * @property {Date|null} issuedAt      wall-clock issue time at the office
 * @property {string|null} issuedTz    e.g. "PST"
 * @property {string|null} headline
 * @property {AfdSection[]} sections
 * @property {string[]} signoff        forecaster names
 * @property {string[]} specIssues     places this AFD departs from NWSI 10-503
 * @property {string|null} error       set when the text can't be used at all
 *
 * @typedef {Object} Segment
 * @property {"greeting"|"local"|"discussion"} id
 * @property {string} text
 * @property {boolean} cache  false = never store its audio (5.3)
 * @property {SectionMark[]} [marks]  where each forecast section starts (discussion only)
 *
 * @typedef {Object} SectionMark
 * @property {number} at     character offset into the segment's text
 * @property {string} id     SECTIONS id, or "other"
 * @property {string} label  e.g. "Short Term"
 */

const escapeRegex = (s) => s.replace(/[.*+?^${}()|[\]\\/-]/g, "\\$&");

/** Whole-word alternation, longest key first so "temps" beats "temp". */
function wordPattern(keys, flags) {
  const alts = [...keys].sort((a, b) => b.length - a.length).map(escapeRegex).join("|");
  return new RegExp(`(?<![A-Za-z0-9])(?:${alts})(?![A-Za-z0-9])`, flags);
}

// ---------------------------------------------------------------- parsing

/** Finds divider lines. Returns [{ start, end, header, rest }]. */
function findDividers(lines) {
  const found = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    // NWSI 10-503 §2.5: dividers begin with "." and end with "..."
    if (!/^\.[A-Za-z]/.test(line)) continue;
    const m = line.match(/^\.(.*?)\.\.\.(.*)$/);
    if (m) {
      found.push({ start: i, end: i, header: m[1].trim(), rest: m[2] });
      continue;
    }
    // Not in NWSI 10-503: some offices (AFC) wrap a long divider onto a second line
    const next = (lines[i + 1] ?? "").match(/^(.{0,60}?)\.\.\.(.*)$/);
    if (next) {
      found.push({ start: i, end: i + 1, header: `${line.slice(1).trim()} ${next[1].trim()}`, rest: next[2] });
      i++;
    }
  }
  return found;
}

/** Header text -> the form compared against SECTIONS.match. */
export function normalizeHeader(header) {
  return header
    .replace(/\s*\/[^/]*\/\s*$/, "") // Not in NWSI 10-503: "/THROUGH MONDAY/" suffix
    .replace(/\s*\([^)]*\)?/g, "") // Not in NWSI 10-503: "(Tonight...)" suffix
    .replace(/\s+at\s+\S+$/i, "") // Not in NWSI 10-503: "UPDATE at 149am"
    .replace(/\s+\d+$/, "") // Not in NWSI 10-503: "PREV DISCUSSION 1135", "KEY MESSAGE 1"
    .replace(/\s+/g, " ")
    .trim()
    .toUpperCase();
}

const MATCHES = SECTIONS.flatMap((s) => s.match.map((m) => [m.toUpperCase(), s.id]));

/** Header -> SECTIONS id, or "other". */
export function sectionIdFor(header) {
  const name = normalizeHeader(header);
  const exact = (n) => MATCHES.find(([m]) => m === n)?.[1];
  // NWSI 10-503 §2.5.2: "{OFC} WATCHES/WARNINGS/ADVISORIES" carries a 3-letter office prefix
  const withoutOffice = name.replace(/^[A-Z]{3}\s+/, "");
  const prefix = MATCHES.filter(([m]) => name.startsWith(`${m} `)).sort((a, b) => b[0].length - a[0].length)[0];
  return exact(name) ?? exact(withoutOffice) ?? prefix?.[1] ?? "other";
}

/** Reads office line, issue time, and headline from the header block. */
function parseHeaderBlock(block) {
  const office = block.match(/^AFD([A-Z0-9]{3})\s*$/m)?.[1] ?? null;
  const officeLine = block.match(/^National Weather Service\s+(.+?)\s*$/m)?.[1] ?? null;
  // NWSI 10-503 Fig. 1: "<time> <AM/PM> <TZ> <day> <mon> <dd> <yyyy>"
  const issue = block.match(/^(\d{3,4}) (AM|PM) ([A-Za-z]{2,5}) [A-Z][a-z]{2} ([A-Z][a-z]{2}) (\d{1,2}) (\d{4})\s*$/m);
  let issuedAt = null;
  if (issue) {
    const clock = parseClock(issue[1], issue[2]);
    const month = MONTH_INDEX[issue[4]];
    if (clock && month !== undefined) {
      issuedAt = new Date(Number(issue[6]), month, Number(issue[5]), clock.hours, clock.minutes);
    }
  }
  // NWSI 10-503 Fig. 1: optional "...topical headline..." after the issue time
  let headline = null;
  if (issue) {
    const after = block.slice(block.indexOf(issue[0]) + issue[0].length);
    const lines = after.split(/\n\s*\n/).map((p) => p.replace(/\s*\n\s*/g, " ").trim());
    const heads = lines.filter((p) => /^\.\.\..+\.\.\.$/.test(p)).map((p) => p.replace(/^\.+|\.+$/g, "").trim());
    if (heads.length) headline = heads.join(". ");
  }
  return { office, officeLine, issuedAt, issuedTz: issue?.[3] ?? null, headline };
}

/** Footer -> forecaster names. Keeps tokens that look like names (2.7). */
export function signoffNames(footer) {
  const names = [];
  for (const raw of footer.split("\n")) {
    const line = raw.trim();
    if (!line || /https?:|www\.|\.(?:gov|com|org)\b/i.test(line)) continue;
    let part = line;
    if (line.includes("...")) part = line.slice(line.lastIndexOf("...") + 3);
    else if (line.includes(":")) part = line.slice(line.lastIndexOf(":") + 1);
    part = part.trim();
    if (!part || /\s/.test(part)) continue; // promo sentences, not names
    for (const token of part.split(/[/,&-]+/)) {
      if (/^[A-Z][a-z][A-Za-z]+$/.test(token) && !names.includes(token)) names.push(token);
    }
  }
  return names;
}

/**
 * Raw AFD text -> ParsedAfd. Never throws.
 * @param {string} raw
 * @returns {ParsedAfd}
 */
export function parseAfd(raw) {
  const result = { office: null, officeLine: null, issuedAt: null, issuedTz: null, headline: null,
    sections: [], signoff: [], specIssues: [], error: null };
  // Not in NWSI 10-503: a "...New" line at the top. Dropped before parsing so it isn't read as the headline.
  const text = typeof raw === "string" ? raw.replace(/\r\n?/g, "\n").replace(/^[ \t]*\.\.\.new\b.*\n?/gim, "") : "";
  if (!text.trim()) return { ...result, error: "The forecast text is empty." };

  // NWSI 10-503 Fig. 1: "$$" starts the footer (forecaster IDs)
  const footerAt = text.search(/^\s*\$\$\s*$/m);
  const main = footerAt >= 0 ? text.slice(0, footerAt) : text;
  if (footerAt >= 0) result.signoff = signoffNames(text.slice(footerAt).replace(/^\s*\$\$/, ""));
  else result.specIssues.push(`no "${AFD_SPEC.footerStart}" footer`);

  const lines = main.split("\n");
  const dividers = findDividers(lines);
  Object.assign(result, parseHeaderBlock(lines.slice(0, dividers[0]?.start ?? lines.length).join("\n")));
  if (!dividers.length) {
    return { ...result, error: "This doesn't look like an Area Forecast Discussion (no section dividers found)." };
  }

  dividers.forEach((d, i) => {
    const bodyLines = [d.rest, ...lines.slice(d.end + 1, dividers[i + 1]?.start ?? lines.length)];
    // NWSI 10-503 §2.5.1: each topic ends with "&&" on its own line
    const closed = bodyLines.some((l) => l.trim() === AFD_SPEC.topicEnd);
    const isLast = i === dividers.length - 1;
    if (!closed && !isLast) result.specIssues.push(`no "&&" after .${d.header}...`);
    const body = bodyLines.filter((l) => l.trim() !== AFD_SPEC.topicEnd).join("\n").trim();
    result.sections.push({ id: sectionIdFor(d.header), rawHeader: d.header, body });
  });

  const ids = result.sections.map((s) => s.id);
  if (!ids.includes("watches")) result.specIssues.push("no WATCHES/WARNINGS/ADVISORIES section");
  // NWSI 10-503 §2.5.1: PRELIMINARY POINT TEMPS/POPS must be the last topic divider
  const prelim = ids.indexOf("preliminaryPoint");
  if (prelim >= 0 && ids.slice(prelim + 1).some((id) => id !== "watches")) {
    result.specIssues.push("PRELIMINARY POINT TEMPS/POPS is not the last topic");
  }
  return result;
}

// ------------------------------------------------------- section speech

/** Header words become lowercase (ALL CAPS or Title Case) unless they're in ACRONYMS. */
function lowercaseHeaderWords(text) {
  return text.replace(/(?<![A-Za-z0-9])[A-Za-z][A-Za-z']*(?![A-Za-z0-9])/g,
    (word) => (Object.hasOwn(ACRONYMS, word) ? word : word.toLowerCase()));
}

/** ".SHORT TERM /THROUGH MONDAY/..." header text -> "Short term, through monday:" (2.6) */
export function speakableHeader(header, office = null) {
  let s = header.trim();
  if (office && s.toUpperCase().startsWith(`${office} `)) s = s.slice(office.length + 1);
  s = s.replace(/\s*\/([^/]+)\/\s*$/, ", $1");
  s = s.replace(/\s*\(([^)]*)\)?/g, ", $1");
  s = s.replace(/[A-Za-z]+(?:\/[A-Za-z]+)+/g, (m) => joinList(m.split("/")));
  s = lowercaseHeaderWords(s);
  const sentence = `${s.replace(/[\s,.:]+$/, "").replace(/\s*,\s*,/g, ",")}:`;
  return sentence.charAt(0).toUpperCase() + sentence.slice(1);
}

// Heading words in ALL CAPS or Title Case; connectors may stay lowercase ("Central and Eastern Interior...").
const HEADING_WORD = "(?:[A-Z0-9][A-Za-z0-9'&/()-]*,?|and|or|of|to|the|into|in|for|through|at|on)";
const INLINE_HEADER = new RegExp(`^[ \\t]*(${HEADING_WORD}(?:[ \\t]+${HEADING_WORD})*)(?:\\.{3}|:|(?<=[A-Z] \\d)\\.)[ \\t]*`, "gm");

/**
 * Inline sub-headers at line start get spoken: "KEY MESSAGE 1...", "MARINE...",
 * "Key Messages:", "WEATHER PATTERN OVERVIEW:", or an all-caps line on its own ("UPDATE").
 */
function speakInlineHeaders(body, office) {
  return body
    .replace(INLINE_HEADER, (_, header) => `${speakableHeader(header, office)}\n`)
    .replace(/^[ \t]*([A-Z][A-Z ]{4,}[A-Z])[ \t]*$/gm, (_, header) => speakableHeader(header, office));
}

/** NWSI 10-503 §2.5.2: one "ST...<hazards>" line per state; marine prefixes are dropped. */
function speakWarningStates(body) {
  return body.replace(/^\s*([A-Z]{2})\.\.\./gm, (_, code) => (STATES[code] ? `${STATES[code]}: ` : ""));
}

/** "Autauga-Barbour-Bibb-St. Clair" county lists -> commas. */
function speakCountyLists(body) {
  const name = "[A-Z][a-z.']+(?:[ \\n]+[A-Z][a-z.']+)?";
  return body.replace(new RegExp(`(?:${name}-\\n?){2,}${name}`, "g"), (m) => m.split(/-\n?/).join(", "));
}

/** Section -> its name for the dial: the SECTIONS label, or its own header. */
function sectionLabel(section) {
  return SECTIONS.find((s) => s.id === section.id)?.label ?? speakableHeader(section.rawHeader).replace(/:$/, "");
}

/** Section -> text ready for the cleanup pipeline. */
function sectionText(section, office) {
  let body = section.body;
  if (section.id === "watches") body = speakCountyLists(speakWarningStates(body));
  return `${speakableHeader(section.rawHeader, office)}\n\n${speakInlineHeaders(body, office)}`;
}

// ------------------------------------------------------ cleanup pipeline

/**
 * 1. Drop "Issued at ..." lines and "** MESOSCALE DISCUSSION **" markers
 * (CRS 09-2023), and forecaster initials left inside sections ("-TM", "LA").
 */
function dropIssuedLines(text) {
  return text
    .replace(/^[ \t]*(?:Issued|Updated) at [^\n]*$/gim, "")
    .replace(/\*\*\s*MESOSCALE DISCUSSION\s*\*\*/gi, "")
    .replace(/^[ \t]*(?:-?[A-Z]{2,4}(?:\/[A-Z]{2,4})*|\/\d+\/)[ \t]*$/gm, "")
    .replace(/(?<=[.!?])[ \t]+[A-Z]{2,3}[ \t]*$(?=\n[ \t]*\n|(?![\s\S]))/gm, "");
}

const BULLET = /^\s*(?:[-*•]|\d+[.)])\s+/;

/** 2. Join NWS hard-wrapped lines. Keeps blank lines and bullet lines. */
function unwrapHardWraps(text) {
  const out = [];
  let previousBlank = true;
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    if (!line) {
      if (!previousBlank) out.push("");
      previousBlank = true;
      continue;
    }
    if (previousBlank || BULLET.test(raw) || out.length === 0) out.push(line);
    else if (/[A-Za-z]-$/.test(out[out.length - 1])) out[out.length - 1] += line; // "south-\ncentral"
    else out[out.length - 1] += ` ${line}`;
    previousBlank = false;
  }
  return out.join("\n");
}

/** 2b. Bullets become sentences: marker dropped, period added if missing. */
function bulletsToSentences(text) {
  return text
    .split("\n")
    .map((line) => {
      if (!BULLET.test(line)) return line;
      const body = line.replace(BULLET, "").trim();
      return /[.!?]$/.test(body) ? body : `${body}.`;
    })
    .join("\n");
}

/** 3. "1224 PM EST", "2:32 PM", "10 PM PT" -> "twelve twenty-four PM" (the time zone is dropped). */
function speakTimes(text) {
  return text.replace(/(?<![\d:.])(\d{1,2}:\d{2}|\d{1,4}) ?(AM|PM)\b(?: [A-Z][A-Za-z]{0,3}T\b)?/g, (match, time, meridiem) => {
    const digits = time.replace(":", "");
    const clock = parseClock(digits, meridiem);
    return clock ? spokenTime(clock.hours, clock.minutes) : match;
  });
}

/** 4a. REGEX_RULES, in order. */
function applyRegexRules(text) {
  return REGEX_RULES.reduce((t, [pattern, replacement]) => t.replace(pattern, replacement), text);
}

/** 4b. "40s" -> "forties". */
function expandDecades(text) {
  return text.replace(/(?<![A-Za-z0-9.-])(\d{1,3}s)(?![A-Za-z0-9])/g, (m) => DECADES[m] ?? m);
}

const DAY_ALT = Object.keys(DAYS).sort((a, b) => b.length - a.length).join("|");
const FULL_DAYS = "sunday|monday|tuesday|wednesday|thursday|friday|saturday|today|tonight";
const MONTH_ALT = Object.keys(MONTHS).sort((a, b) => b.length - a.length).join("|");
const RANGE_ALT = DAY_RANGE_WORDS.map(escapeRegex).join("|");
const DAY_FOLLOWED = new RegExp(`\\b(${DAY_ALT})\\.?(?= (?:${DAY_FOLLOWERS.join("|")})\\b)`, "gi");
const DAY_RANGE = new RegExp(`\\b(${DAY_ALT}|${FULL_DAYS})\\.? ?(${RANGE_ALT}) ?(${DAY_ALT}|${FULL_DAYS})\\b`, "gi");
const DAY_DATE = new RegExp(`\\b(${DAY_ALT})\\.?(?= (?:${MONTH_ALT})\\b)`, "gi");
const MONTH_DATE = new RegExp(`\\b(${MONTH_ALT})\\.?(?= \\d{1,4}\\b)`, "gi");
const fullDay = (w) => DAYS[w.toLowerCase()] ?? w;

/** 4c. Day and month abbreviations, safe contexts only (2.10). */
function expandDaysAndMonths(text) {
  return text
    .replace(DAY_RANGE, (_, a, joiner, b) => `${fullDay(a)} ${joiner === "-" ? "through" : joiner} ${fullDay(b)}`)
    .replace(DAY_FOLLOWED, (_, d) => fullDay(d))
    .replace(DAY_DATE, (_, d) => fullDay(d))
    .replace(MONTH_DATE, (m, mon) => (/^[A-Z]/.test(mon) ? MONTHS[mon.toLowerCase()] ?? m : m));
}

const ACRONYM_RE = wordPattern(Object.keys(ACRONYMS), "g");
/** 5. ACRONYMS: case-sensitive, whole word. */
function applyAcronyms(text) {
  return text.replace(ACRONYM_RE, (w) => ACRONYMS[w]);
}

const SHORTHAND_LOWER = Object.fromEntries(Object.entries(SHORTHAND).map(([k, v]) => [k.toLowerCase(), v]));
const SHORTHAND_RE = wordPattern(Object.keys(SHORTHAND_LOWER), "gi");
/** 6a. SHORTHAND: case-insensitive, whole word. */
function applyShorthand(text) {
  return text.replace(SHORTHAND_RE, (w) => SHORTHAND_LOWER[w.toLowerCase()]);
}

const FAA_KEYS = Object.keys(FAA_CONTRACTIONS)
  .filter((k) => !Object.hasOwn(ACRONYMS, k) && !Object.hasOwn(SHORTHAND_LOWER, k.toLowerCase()));
const FAA_RE = FAA_KEYS.length ? wordPattern(FAA_KEYS, "g") : null;
/** 6b. FAA_CONTRACTIONS: lowest priority, uppercase whole word only. */
function applyFaaContractions(text) {
  return FAA_RE ? text.replace(FAA_RE, (w) => FAA_CONTRACTIONS[w]) : text;
}

/** 7. Collapse whitespace, space after bullet dashes, trim. */
function tidyWhitespace(text) {
  return text
    .split("\n")
    .map((line) => line.replace(/[ \t]+/g, " ").replace(/ ([,.;:!?])/g, "$1").replace(/,(?=[,.])/g, "")
      .replace(/(?<!\.)\.\.(?!\.)/g, ".") // doubled period from an expansion that ends in one
      .replace(/^([-*•])(?=\S)/, "$1 ").trim())
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/** The cleanup pipeline (2.8), in order. Reorder here. */
export const PIPELINE = [
  dropIssuedLines,
  unwrapHardWraps,
  bulletsToSentences,
  speakTimes,
  applyRegexRules,
  expandDecades,
  expandDaysAndMonths,
  applyAcronyms,
  applyShorthand,
  applyFaaContractions,
  tidyWhitespace,
];

/** Runs every pipeline step over the text. */
export function cleanText(text) {
  return PIPELINE.reduce((t, step) => step(t), text);
}

// ------------------------------------------------------------------ the dialog

/** Greeting for the listener's current time (2.4a). */
export function greeting(now) {
  const h = now.getHours();
  let hello = "Hello!";
  if (h >= 4 && h <= 11) hello = "Good morning!";
  else if (h >= 12 && h <= 17) hello = "Good afternoon!";
  else if (h >= 18) hello = "Good evening!";
  return `${hello} It's ${spokenTime(h, now.getMinutes())}, ${spokenDate(now)}.`;
}

/** "Denver/Boulder CO" -> "Denver and Boulder, Colorado". States expand only here. */
export function speakOfficeLine(line) {
  return line
    .replace(/,?\s+([A-Z]{2})(?=\s|\/|,|$)/g, (m, code) => (STATES[code] ? `, ${STATES[code]}` : m))
    .replace(/\s*\/\s*/g, " and ")
    .trim();
}

function introLine(afd) {
  if (!afd.officeLine && !afd.issuedAt) return "";
  let s = "Here's the area forecast discussion";
  if (afd.officeLine) s += ` from the ${speakOfficeLine(afd.officeLine)} office`;
  if (afd.issuedAt) {
    s += `, issued at ${spokenTime(afd.issuedAt.getHours(), afd.issuedAt.getMinutes())} on ${spokenDate(afd.issuedAt)}`;
  }
  if (afd.signoff.length) s += `, by ${joinList(afd.signoff)}`;
  return `${s}.`;
}

/**
 * Builds the three segments (2.4, 5.3).
 * @param {{ afd: ParsedAfd|null, grid: {name:string, detailedForecast:string}|null,
 *           now: Date, ignore: Record<string, boolean> }} input
 * @returns {Segment[]}
 */
export function buildDialog({ afd, grid, now, ignore }) {
  const segments = [{ id: "greeting", text: greeting(now), cache: false }];
  if (grid?.detailedForecast && !ignore.local) {
    segments.push({ id: "local", text: `Locally ${grid.name.toLowerCase()}: ${cleanText(grid.detailedForecast)}`, cache: true });
  }
  if (afd && !afd.error) {
    let text = "";
    /** @type {SectionMark[]} */
    const marks = [];
    const add = (part, section = null) => {
      if (!part) return;
      if (text) text += "\n\n";
      if (section) marks.push({ at: text.length, id: section.id, label: sectionLabel(section) });
      text += part;
    };
    add(introLine(afd));
    if (afd.headline) add(cleanText(speakableHeader(afd.headline)));
    for (const section of afd.sections) {
      if (section.id !== "other" && ignore[section.id]) continue;
      add(cleanText(sectionText(section, afd.office)), section);
    }
    add("End of forecast.");
    segments.push({ id: "discussion", text, cache: true, marks });
  }
  return segments;
}

/** Default ignore map from SECTIONS (the one source of defaults). */
export function defaultIgnore() {
  return Object.fromEntries(SECTIONS.map((s) => [s.id, s.defaultIgnore]));
}

// ---------------------------------------------------------------- chunking

const SPLITTERS = [
  [/\n+/, "\n"], // paragraphs and bullets
  [/(?<=[.!?])\s+/, " "], // sentences
  [/(?<=[;:,])\s+/, " "], // clauses
  [/\s+/, " "], // words
];

/** Splits text into pieces of at most maxChars, at the largest boundary that works (5.2). */
export function chunkText(text, maxChars, level = 0) {
  const trimmed = text.trim();
  if (!trimmed) return [];
  if (trimmed.length <= maxChars || level >= SPLITTERS.length) return [trimmed];
  const [pattern, joiner] = SPLITTERS[level];
  const chunks = [];
  let current = "";
  for (const part of trimmed.split(pattern)) {
    for (const piece of chunkText(part, maxChars, level + 1)) {
      const candidate = current ? current + joiner + piece : piece;
      if (candidate.length <= maxChars) current = candidate;
      else {
        if (current) chunks.push(current);
        current = piece;
      }
    }
  }
  if (current) chunks.push(current);
  return chunks;
}

/**
 * @typedef {{ segment: Segment, text: string }} Chunk
 * @returns {Chunk[]}
 */
export function chunkDialog(segments, maxChars) {
  return segments.flatMap((segment) => chunkText(segment.text, maxChars).map((text) => ({ segment, text })));
}

/**
 * Where each forecast section starts on the dial, 0..1 in the same units as the
 * player's progress (characters of chunk text). Chunking trims and rejoins
 * whitespace, so an offset into a segment is scaled to that segment's chunks.
 * @param {Chunk[]} chunks
 * @returns {{ at: number, id: string, label: string }[]}
 */
export function dialMarks(chunks) {
  const total = chunks.reduce((n, c) => n + c.text.length, 0);
  if (!total) return [];
  const marks = [];
  let before = 0;
  for (let i = 0; i < chunks.length;) {
    const { segment } = chunks[i];
    let length = 0;
    for (; i < chunks.length && chunks[i].segment === segment; i++) length += chunks[i].text.length;
    for (const m of segment.marks ?? []) {
      marks.push({ at: (before + (m.at / segment.text.length) * length) / total, id: m.id, label: m.label });
    }
    before += length;
  }
  return marks;
}

/**
 * Voices read straight through line breaks ("...forecast.\nRGass\nShort term:"),
 * so a line that doesn't already end in punctuation gets a period before its break.
 * Applied to the text sent to the voice only; chunks and the debug view keep the original.
 */
export function pauseAtLineBreaks(text) {
  return text.replace(/(?<=[^\s.!?:;,])[ \t]*\n/g, ".\n");
}
