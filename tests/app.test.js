// Tests for the app around the text: modules load, voice panels, settings, ElevenLabs credits,
// and the crash log. dialog.test.js imports this file and passes in its runner, so they run
// together at /tests/ (and under tools/run-tests-node.mjs).

import { PROVIDERS, workerError } from "../js/voices.js";
import { toError, atStep, describe, errorReply } from "../js/worker-shared.js";
import { loadSettings, saveSettings, resetSettings } from "../js/storage.js";

/** A localStorage stand-in. */
function memoryStorage(entries = {}) {
  const map = new Map(Object.entries(entries));
  return {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => void map.set(k, String(v)),
    removeItem: (k) => void map.delete(k),
    clear: () => map.clear(),
    get length() { return map.size; },
  };
}

/** Runs fn with globalThis[name] replaced, then puts the original back (or removes it). */
async function withGlobals(replacements, fn) {
  const saved = Object.keys(replacements).map((name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)]);
  try {
    for (const [name, value] of Object.entries(replacements)) {
      Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
    }
    return await fn();
  } finally {
    for (const [name, descriptor] of saved) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor);
      else delete globalThis[name];
    }
  }
}

/** Runs fn with console.log/info/warn/error captured instead of printed. */
async function quietConsole(fn) {
  const levels = ["log", "info", "warn", "error"];
  const original = Object.fromEntries(levels.map((l) => [l, console[l]]));
  const lines = [];
  for (const l of levels) console[l] = (...args) => lines.push(`${l} ${args.join(" ")}`);
  try {
    return await fn(lines);
  } finally {
    Object.assign(console, original);
  }
}

// ------------------------------------------------------- modules load
// A clash such as two `const` with the same name in one scope is a SyntaxError that stops the
// whole page from loading, before any code runs. main.js and the workers can't be imported here
// (they need the page's DOM or a worker scope), so each file is parsed without running it: its
// static imports become `let` bindings (so a local name that clashes with an import is still
// caught) and the body goes through the AsyncFunction constructor, which parses but doesn't call.

/** Every local .js file reachable from main.js: imports, and worker files named in strings. */
async function appModules() {
  const found = new Map(); // url -> source
  const queue = [new URL("../js/main.js", import.meta.url).href];
  while (queue.length) {
    const url = queue.shift();
    if (found.has(url)) continue;
    const res = await fetch(url);
    if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`);
    const source = await res.text();
    found.set(url, source);
    for (const m of source.matchAll(/["'](\.\.?\/[\w./-]+\.js)["']/g)) queue.push(new URL(m[1], url).href);
  }
  return found;
}

function importBindings(clause) {
  const names = [];
  const braces = clause.match(/\{([\s\S]*)\}/);
  if (braces) {
    for (const part of braces[1].split(",")) {
      const name = part.trim().split(/\s+as\s+/).at(-1);
      if (name) names.push(name);
    }
  }
  const rest = clause.replace(/\{[\s\S]*\}/, "");
  for (const part of rest.split(",")) {
    const name = part.trim().replace(/^\*\s+as\s+/, "");
    if (name) names.push(name);
  }
  return names;
}

/** Module source -> a function body that parses the same way (strict, top-level await). */
export function asFunctionBody(source) {
  return `"use strict";\n${source
    .replace(/^import\s+([\w$*{][\s\S]*?)\s+from\s*["'][^"']+["'];?/gm,
      (_, clause) => `let ${importBindings(clause).join(", ")};`)
    .replace(/^import\s*["'][^"']+["'];?/gm, "")
    .replace(/^export\s*\*\s*from\s*["'][^"']+["'];?/gm, "")
    .replace(/^export\s*\{[^}]*\}(\s*from\s*["'][^"']+["'])?;?/gm, "")
    .replace(/^export\s+(default\s+)?/gm, "")
    .replace(/\bimport\.meta\b/g, "({ url: \"\" })")}`;
}

export function appTests({ test, assert, eq, includes }) {
  const AsyncFunction = (async () => {}).constructor;
  const parses = (body) => {
    try {
      new AsyncFunction(body);
      return true;
    } catch (err) {
      if (err instanceof SyntaxError) return false;
      throw err;
    }
  };

  test("the module check catches a duplicate declaration", () => {
    assert(parses(asFunctionBody("import { a } from './x.js';\nexport function f() { const b = 1; return a + b; }")));
    assert(!parses(asFunctionBody("function f() {\n  const link = 1;\n  const link = 2;\n}")), "duplicate const");
    assert(!parses(asFunctionBody("import {\n  a, b as link,\n} from './x.js';\nconst link = 1;")), "clash with an import");
  });

  test("every app module and worker parses", async () => {
    const modules = await appModules();
    for (const file of ["main.js", "crashlog.js", "voices.js", "storage.js", "piper-worker.js", "kokoro-worker.js"]) {
      assert([...modules.keys()].some((u) => u.endsWith(`/js/${file}`)), `${file} not found from main.js`);
    }
    const bad = [];
    for (const [url, source] of modules) {
      try {
        new AsyncFunction(asFunctionBody(source));
      } catch (err) {
        bad.push(`${url.split("/").pop()}: ${err.message}`);
      }
    }
    eq(bad.join("; "), "");
  });

  // ---------------------------------------------------- voice panels
  test("every voice has a panel blurb with a link inside it", () => {
    for (const p of PROVIDERS) {
      assert(typeof p.about === "string" && p.about.trim(), `${p.id}: no about`);
      const { text, href } = p.aboutLink ?? {};
      assert(text && p.about.includes(text), `${p.id}: link text ${JSON.stringify(text)} is not in its about`);
      assert(/^https:\/\//.test(href), `${p.id}: link ${href} is not https`);
      // buildVoicePanels splits the blurb around the link text; the pieces must rebuild it.
      const [start, ...rest] = p.about.split(text);
      eq(start + text + rest.join(text), p.about, p.id);
    }
  });

  test("voice ids and setting keys are unique", () => {
    const ids = PROVIDERS.map((p) => p.id);
    eq(new Set(ids).size, ids.length, "provider ids");
    for (const p of PROVIDERS) {
      const keys = p.settings.map((s) => s.key);
      eq(new Set(keys).size, keys.length, `${p.id} setting keys`);
      assert(Number.isInteger(p.maxChars) && p.maxChars > 0, `${p.id} maxChars`);
      for (const s of p.settings.filter((x) => x.helpUrl)) assert(/^https:\/\//.test(s.helpUrl), `${p.id}.${s.key} helpUrl`);
    }
  });

  test("Piper chunks stay small (iPhone ran out of memory at 2000)", () => {
    assert(PROVIDERS.find((p) => p.id === "piper").maxChars <= 400);
  });

  // ---------------------------------------------------------- settings
  test("reset clears saved settings and old keys; load gives defaults again", () => {
    const storage = memoryStorage({ elevenlabsApiKey: "old" });
    saveSettings({ ...loadSettings(storage), voice: "kokoro", loadingStatic: false }, storage);
    eq(loadSettings(storage).voice, "kokoro");
    resetSettings(storage);
    eq(storage.length, 0);
    const fresh = loadSettings(storage);
    eq(fresh.voice, null);
    eq(fresh.loadingStatic, true);
    eq(fresh.providers.elevenlabs?.apiKey, undefined, "api key");
  });

  test("reset survives blocked or missing storage", async () => {
    await quietConsole(() => {
      resetSettings({ clear() { throw new Error("SecurityError"); } });
      resetSettings(null);
    });
  });

  // ------------------------------------------------- ElevenLabs credits
  test("ElevenLabs check shows credits used and minutes left", async () => {
    const eleven = PROVIDERS.find((p) => p.id === "elevenlabs");
    const respond = (status, body) => async () => ({
      ok: status === 200, status, statusText: status === 200 ? "OK" : "Unauthorized", json: async () => body,
    });
    eq((await eleven.check({ apiKey: "" })).detail, "No API key");
    // 90,000 characters left at 0.5 credits per character and 900 spoken characters a minute.
    await withGlobals({ fetch: respond(200, { subscription: { character_count: 10000, character_limit: 100000 } }) }, async () => {
      const r = await eleven.check({ apiKey: "k" });
      eq(r.ok, true);
      eq(r.detail, "Connected, 10% of credits used (~200 min left)");
    });
    await withGlobals({ fetch: respond(200, { subscription: { character_count: 120, character_limit: 100 } }) }, async () => {
      includes((await eleven.check({ apiKey: "k" })).detail, "(~0 min left)");
    });
    await withGlobals({ fetch: respond(200, {}) }, async () => {
      eq((await eleven.check({ apiKey: "k" })).detail, "Connected");
    });
    await withGlobals({ fetch: respond(401, { detail: { message: "Invalid API key" } }) }, async () => {
      const r = await eleven.check({ apiKey: "k" });
      eq(r.ok, false);
      eq(r.detail, "Key rejected (401: Invalid API key)");
    });
  });

  test("ElevenLabs estimates credits for the text it would be sent", () => {
    const eleven = PROVIDERS.find((p) => p.id === "elevenlabs");
    // 1,801 characters at 0.5 credits each is 900.5, rounded up to 1,000; 1,801 / 900 a minute is ~2 min.
    eq(eleven.estimate(["a".repeat(1000), "b".repeat(801)]),
      "This forecast: ~1,000 credits (~2 min)");
    eq(eleven.estimate(["a".repeat(5099)]), "This forecast: ~2,600 credits (~6 min)");
    eq(eleven.estimate(["hi"]), "This forecast: ~100 credits (~1 min)");
  });

  // ---------------------------------------------------------- crash log
  test("worker errors say what failed, even when WASM throws a bare number", async () => {
    const wasm = toError(1076543210);
    eq(wasm.name, "WasmException");
    includes(wasm.message, "1076543210");
    includes(wasm.message, "out of memory");
    eq(toError({ name: "ExitStatus", message: "Program terminated with exit(1)" }).name, "ExitStatus");
    const plain = new Error("x");
    eq(toError(plain), plain);

    let caught;
    try {
      await atStep("outer", () => atStep("running the voice model on 9 phoneme ids", () => { throw 1076543210; }));
    } catch (err) {
      caught = err;
    }
    eq(caught.step, "running the voice model on 9 phoneme ids", "the innermost step wins");
    includes(describe(caught), "WasmException while running the voice model");

    const reply = errorReply(7, caught, "generate");
    eq(JSON.stringify([reply.id, reply.type, reply.stage, reply.raw]), JSON.stringify([7, "error", "generate", 1076543210]));
    const err = workerError("Piper", reply);
    assert(err.message.startsWith("Piper generate failed while running the voice model on 9 phoneme ids: WasmException: "),
      err.message);
    eq(workerError("Piper", { stage: "load", name: "Error", message: "boom" }).message, "Piper load failed: boom");
  });

  test("crash log keeps the last visit's lines and flags a crash", async () => {
    const storage = memoryStorage();
    let listeners = [];
    const fire = (type, event = {}) => listeners.filter((l) => l.type === type).forEach((l) => l.fn(event));
    // Each visit runs the module afresh. A data: URL does that in browsers and in Node (which
    // caches crashlog.js by path, ignoring ?query, because the file has no import or export).
    const source = await (await fetch(new URL("../js/crashlog.js", import.meta.url))).text();
    let visit = 0;
    let load = () => {
      listeners = [];
      return import(`data:text/javascript,${encodeURIComponent(`${source}\n// visit ${++visit}`)}`);
    };
    await withGlobals({
      localStorage: storage,
      addEventListener: (type, fn) => listeners.push({ type, fn }),
      crashLog: undefined,
      crashLogText: undefined,
    }, () => quietConsole(async (printed) => {
      const quiet = { log: console.log, info: console.info, warn: console.warn, error: console.error };
      const plainLoad = load;
      load = () => (Object.assign(console, quiet), plainLoad()); // one visit's wrapper at a time
      await load();
      console.log("line before the crash");
      for (let i = 0; i < 350; i++) console.log(`filler ${i}`);
      const saved = JSON.parse(storage.getItem("weather-speaker-diagnostic-log"));
      eq(saved.lines.length, 300, "capped at MAX_LINES");
      eq(saved.ended, false);

      // No pagehide: the next load treats the visit as a crash and prints it.
      printed.length = 0;
      await load();
      assert(printed.some((l) => l.startsWith("warn") && l.includes("without closing") && l.includes("filler 349")),
        printed.join("\n"));
      console.log("second visit");

      // A normal close: nothing is flagged next time, but crashLog() still prints it.
      fire("pagehide");
      printed.length = 0;
      await load();
      assert(!printed.some((l) => l.includes("without closing")), printed.join("\n"));
      globalThis.crashLog();
      assert(printed.some((l) => l.includes("second visit") && l.includes("closed normally")), printed.join("\n"));

      // The Share button's text: the previous visit, then this one.
      console.log("third visit");
      const shared = globalThis.crashLogText();
      assert(shared.startsWith("Previous visit (") && shared.includes("second visit"), shared);
      assert(shared.indexOf("This visit (") < shared.indexOf("third visit"), shared);
    }));
  });
}
