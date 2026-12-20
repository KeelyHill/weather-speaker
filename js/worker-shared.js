// Helpers shared by the model workers (piper-worker.js, kokoro-worker.js). This file is
// same-origin, so the workers can import it statically; the WebKit bug that kokoro-worker.js
// works around only refuses cross-origin imports.

/** Sends a line to the page, which prints it in the console under the worker's name. */
export const log = (message) => postMessage({ type: "log", message });

/**
 * Turns anything thrown into an Error. WebAssembly code built with Emscripten (onnxruntime-web,
 * the phonemizer) throws a bare number when its C++ code throws: the address of the exception
 * object in WASM memory. That number carries no text, so the message says what it most likely is.
 */
export function toError(thrown) {
  if (thrown instanceof Error) return thrown;
  let err;
  if (typeof thrown === "number") {
    err = new Error(`the WebAssembly runtime threw a C++ exception with no message (exception object at `
      + `WASM memory address ${thrown}, about ${Math.round(thrown / 2 ** 20)} MB into its memory). `
      + "On phones and tablets this is almost always the model running out of memory.");
    err.name = "WasmException";
  } else if (thrown && typeof thrown === "object") {
    // e.g. Emscripten's ExitStatus { name, message, status }, which isn't an Error
    err = new Error(thrown.message ?? safeJson(thrown));
    err.name = thrown.name ?? "NonErrorThrown";
  } else {
    err = new Error(String(thrown));
    err.name = "NonErrorThrown";
  }
  err.raw = thrown;
  return err;
}

function safeJson(value) {
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

/** Runs fn; if it throws, the error (made an Error) is tagged with the step, unless an inner step already tagged it. */
export async function atStep(step, fn) {
  try {
    return await fn();
  } catch (thrown) {
    const err = toError(thrown);
    err.step ??= step;
    throw err;
  }
}

export function describe(thrown) {
  const err = toError(thrown);
  return `${err.name}${err.step ? ` while ${err.step}` : ""}: ${err.message}`;
}
export const withStack = (thrown) => {
  const err = toError(thrown);
  // A bare number has no stack of its own; this one only shows where it was caught.
  const note = err.name === "WasmException" ? " (stack is where the exception was caught)" : "";
  return err.stack ? `${describe(err)}\nstack${note}:\n${err.stack}` : describe(err);
};

/** The { type: "error" } reply for a failed request. stage is "load" or "generate". */
export function errorReply(id, thrown, stage) {
  const err = toError(thrown);
  const raw = typeof err.raw === "number" || typeof err.raw === "string" ? err.raw : undefined;
  return { id, type: "error", stage, name: err.name, message: err.message, step: err.step, raw, stack: err.stack };
}

/** Returns enqueue(task): tasks run one at a time, in order; a failed task doesn't stop the next. */
export function createQueue() {
  let queue = Promise.resolve();
  return (task) => {
    const run = queue.then(task);
    queue = run.catch(() => {});
    return run;
  };
}

/** Sums every file's { loaded, total } into one progress message for the page. */
export function postProgress(files) {
  let loaded = 0;
  let total = 0;
  for (const f of files) {
    loaded += f.loaded;
    total += f.total;
  }
  postMessage({ type: "progress", loaded, total });
}

/**
 * Errors outside a message handler (module load failures, unhandled promise rejections)
 * would otherwise vanish or show up as an empty "worker crashed" line on the page.
 */
export function logUncaughtErrors() {
  self.addEventListener("error", (e) => {
    log(`uncaught error: ${e.message} at ${e.filename}:${e.lineno}:${e.colno}`);
  });
  self.addEventListener("unhandledrejection", (e) => {
    log(`unhandled rejection: ${withStack(e.reason)}`);
  });
}
