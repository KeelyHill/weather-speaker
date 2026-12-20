// Helpers shared by the model workers (piper-worker.js, kokoro-worker.js). This file is
// same-origin, so the workers can import it statically; the WebKit bug that kokoro-worker.js
// works around only refuses cross-origin imports.

/** Sends a line to the page, which prints it in the console under the worker's name. */
export const log = (message) => postMessage({ type: "log", message });
export const describe = (err) => (err instanceof Error ? `${err.name}: ${err.message}` : String(err));
export const withStack = (err) => (err?.stack ? `${describe(err)}\n${err.stack}` : describe(err));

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
