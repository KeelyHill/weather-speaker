// Crash-surviving log, for debugging on iPhone. When iOS kills a tab (for example, out of
// memory), Safari reloads it and Web Inspector's console starts empty, so the lines that led up
// to the crash are lost. This mirrors console output and uncaught errors into localStorage as they
// happen. On the next load, if the previous visit never reached "pagehide" (a crash, not a normal
// reload or close), its last lines are printed to the console. Any time, in the console:
//   crashLog()          prints the previous visit's log
//   crashLog("current") prints this visit's log so far
// crashLogText() returns both logs as plain text, for the "Share diagnostic log" button (main.js).

const KEY = "weather-speaker-diagnostic-log";
const PREVIOUS_KEY = `${KEY}-previous`;
const OLD_KEYS = ["weather-speaker-crashlog", "weather-speaker-crashlog-previous"]; // before the rename
const MAX_LINES = 300;
const MAX_LINE_CHARS = 600;
const LEVELS = ["log", "info", "warn", "error"];
// The unwrapped methods, so printing a saved log never records it again.
const plain = Object.fromEntries(LEVELS.map((level) => [level, console[level].bind(console)]));

const storage = (() => {
  try {
    return globalThis.localStorage ?? null;
  } catch {
    return null; // storage blocked
  }
})();

function read(key) {
  try {
    return JSON.parse(storage.getItem(key));
  } catch {
    return null;
  }
}

function write(key, value) {
  try {
    storage.setItem(key, JSON.stringify(value));
  } catch {
    /* quota or memory pressure: keep running without the log */
  }
}

function format(arg) {
  if (arg instanceof Error) return arg.stack ? `${arg.name}: ${arg.message}\n${arg.stack}` : `${arg.name}: ${arg.message}`;
  if (typeof arg === "string") return arg;
  try {
    return JSON.stringify(arg);
  } catch {
    return String(arg);
  }
}

function printLog(visit, title, method = "log") {
  if (!visit?.lines?.length) return plain.log(`[crashlog] ${title}: nothing logged`);
  plain[method](`[crashlog] ${title} (started ${visit.started}, ${visit.ended ? "closed normally" : "did NOT close normally"}), last ${visit.lines.length} lines:\n${visit.lines.join("\n")}`);
}

function visitText(visit, title) {
  if (!visit?.lines?.length) return `${title}: nothing logged`;
  const how = visit.ended ? "closed normally" : "did NOT close normally";
  return `${title} (started ${visit.started}, ${how})\n${visit.userAgent ?? ""}\n\n${visit.lines.join("\n")}`;
}

if (storage) {
  for (const key of OLD_KEYS) {
    try {
      storage.removeItem(key);
    } catch {
      /* ignore */
    }
  }
  const previous = read(KEY);
  if (previous) write(PREVIOUS_KEY, previous);
  const visit = { started: new Date().toISOString(), ended: false, userAgent: navigator.userAgent, lines: [] };
  write(KEY, visit);

  const record = (level, args) => {
    const time = new Date().toISOString().slice(11, 23);
    const text = args.map(format).join(" ");
    visit.lines.push(`${time} ${level} ${text.length > MAX_LINE_CHARS ? `${text.slice(0, MAX_LINE_CHARS)}...` : text}`);
    if (visit.lines.length > MAX_LINES) visit.lines.splice(0, visit.lines.length - MAX_LINES);
    write(KEY, visit); // synchronously, so the line survives a crash right after it
  };

  for (const level of LEVELS) {
    console[level] = (...args) => {
      plain[level](...args);
      record(level, args);
    };
  }
  addEventListener("error", (e) => record("uncaught", [e.error ?? e.message, `at ${e.filename}:${e.lineno}:${e.colno}`]));
  addEventListener("unhandledrejection", (e) => record("unhandled-rejection", [e.reason]));
  addEventListener("pagehide", () => {
    visit.ended = true;
    write(KEY, visit);
  });
  addEventListener("pageshow", (e) => {
    if (!e.persisted) return; // restored from the back/forward cache: still running
    visit.ended = false;
    write(KEY, visit);
  });

  globalThis.crashLogText = () =>
    `${visitText(read(PREVIOUS_KEY), "Previous visit")}\n\n----------\n\n${visitText(visit, "This visit")}\n`;

  globalThis.crashLog = (which = "previous") =>
    which === "current" ? printLog(visit, "this visit") : printLog(read(PREVIOUS_KEY), "previous visit");

  if (previous?.lines?.length && !previous.ended) {
    printLog(previous, "The previous visit ended without closing (crash?)", "warn");
  }
}
