// Settings (with migration), URL params, and the IndexedDB audio cache (5.3).

const SETTINGS_KEY = "weatherSpeaker.settings";
const SETTINGS_VERSION = 1;
const CACHE_DB = "WeatherSpeakerAudioCache-v2";
const CACHE_STORE = "clips";
const CACHE_LIFETIME_MS = 6 * 60 * 60 * 1000; // Q14: 6 hours

/**
 * @typedef {Object} Settings
 * @property {number} version
 * @property {string|null} voice                       selected provider id
 * @property {boolean} loadingStatic                   play tuning static while the forecast loads
 * @property {Record<string, boolean>} ignore          section id -> ignored
 * @property {Record<string, Record<string, string>>} providers  provider id -> values
 */

function readJson(storage, key) {
  try {
    const raw = storage.getItem(key);
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

/** Copies the prototype's separate keys into one object. Old keys are left in place. */
function migrateLegacy(storage) {
  const get = (k) => storage.getItem(k) || undefined;
  const pick = (obj) => Object.fromEntries(Object.entries(obj).filter(([, v]) => v !== undefined));
  return {
    version: SETTINGS_VERSION,
    voice: null,
    loadingStatic: true,
    ignore: readJson(storage, "ignoreSections") ?? {},
    providers: {
      elevenlabs: pick({ apiKey: get("elevenlabsApiKey"), voiceId: get("elevenlabsVoiceId") }),
      // Carried over for FUTURE_VOICES.txt
      openai: pick({ apiKey: get("openaiApiKey") }),
      resemble: pick({ apiKey: get("resembleApiKey"), voiceUUID: get("resembleVoiceUUID") }),
    },
  };
}

/** @returns {Settings} */
export function loadSettings(storage = globalThis.localStorage) {
  if (!storage) return migrateLegacy({ getItem: () => null });
  const saved = readJson(storage, SETTINGS_KEY);
  if (saved?.version === SETTINGS_VERSION) {
    return { voice: null, loadingStatic: true, ignore: {}, providers: {}, ...saved };
  }
  // Future versions migrate here, step by step, from saved.version.
  const migrated = migrateLegacy(storage);
  saveSettings(migrated, storage);
  return migrated;
}

export function saveSettings(settings, storage = globalThis.localStorage) {
  try {
    storage?.setItem(SETTINGS_KEY, JSON.stringify(settings));
  } catch (err) {
    console.warn("Could not save settings", err);
  }
}

/** Clears everything this site keeps in localStorage (settings and the prototype's old keys). */
export function resetSettings(storage = globalThis.localStorage) {
  try {
    storage?.clear();
  } catch (err) {
    console.warn("Could not reset settings", err);
  }
}

// ------------------------------------------------------------------ URL

/** @returns {{ office: string, x: string, y: string }} */
export function readLocationParams(search = location.search) {
  const p = new URLSearchParams(search);
  return { office: (p.get("office") ?? "").toUpperCase(), x: p.get("x") ?? "", y: p.get("y") ?? "" };
}

export function writeLocationParams({ office, x, y }) {
  const url = new URL(location.href);
  for (const [k, v] of Object.entries({ office, x, y })) {
    if (v) url.searchParams.set(k, v);
    else url.searchParams.delete(k);
  }
  history.replaceState(null, "", url);
}

// ---------------------------------------------------------- audio cache

async function sha256Hex(text) {
  const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(bytes)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/**
 * Cache key for one chunk, or null when the provider is never cached.
 * Never includes secrets: only what provider.cacheKey(settings) returns.
 */
export async function audioCacheKey(provider, settings, text) {
  const voiceKey = provider.cacheKey(settings);
  if (voiceKey == null) return null;
  return sha256Hex(`${provider.id}\n${voiceKey}\n${text}`);
}

let dbPromise = null;

function openDb() {
  if (!globalThis.indexedDB) return Promise.reject(new Error("IndexedDB is not available"));
  dbPromise ??= new Promise((resolve, reject) => {
    const req = indexedDB.open(CACHE_DB, 1);
    req.onupgradeneeded = () => req.result.createObjectStore(CACHE_STORE, { keyPath: "key" });
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  return dbPromise;
}

function request(mode, run) {
  return openDb().then((db) => new Promise((resolve, reject) => {
    const tx = db.transaction(CACHE_STORE, mode);
    const req = run(tx.objectStore(CACHE_STORE));
    tx.oncomplete = () => resolve(req?.result);
    tx.onerror = () => reject(tx.error);
  }));
}

/** @returns {Promise<Blob|null>} A fresh cached blob, or null. Never throws. */
export async function cacheGet(key) {
  try {
    const entry = await request("readonly", (s) => s.get(key));
    if (!entry || Date.now() - entry.savedAt > CACHE_LIFETIME_MS) return null;
    return entry.blob;
  } catch (err) {
    console.warn("Audio cache read failed", err);
    return null;
  }
}

/** Stores a blob. Never throws. */
export async function cachePut(key, blob) {
  try {
    await request("readwrite", (s) => s.put({ key, blob, savedAt: Date.now() }));
  } catch (err) {
    console.warn("Audio cache write failed", err);
  }
}

/** Deletes entries older than the lifetime. Run on page load. Never throws. */
export async function pruneCache() {
  try {
    await request("readwrite", (s) => {
      const req = s.openCursor();
      req.onsuccess = () => {
        const cursor = req.result;
        if (!cursor) return;
        if (Date.now() - cursor.value.savedAt > CACHE_LIFETIME_MS) cursor.delete();
        cursor.continue();
      };
      return null;
    });
  } catch (err) {
    console.warn("Audio cache prune failed", err);
  }
}
