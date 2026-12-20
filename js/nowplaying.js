// The system's media controls (iOS lock screen, Control Center, Android
// notification, desktop media keys) through the Media Session API: what's
// playing, its artwork, and which radio keys the system buttons press.
// Does nothing in a browser without navigator.mediaSession.

const ART = {
  size: 512,
  border: 26, // the dial's dark bezel
  font: "Doto", // the dial's dot-matrix face, loaded by index.html
  subtitle: "AREA FORECAST RADIO",
  amber: "rgb(249 199 27)",
  needle: "#dd1111",
};

/** Static picture used until (or instead of) the drawn office artwork. */
const FALLBACK_ARTWORK = [
  { src: "icon-512.png", sizes: "512x512", type: "image/png" },
  { src: "icon-192.png", sizes: "192x192", type: "image/png" },
];

const log = (...args) => console.info("[now playing]", ...args);
const session = () => globalThis.navigator?.mediaSession ?? null;

/**
 * Lock screen play/pause -> these functions. iOS always shows play and pause for
 * web audio (WebKit keeps them enabled) and may also suspend the audio itself on
 * pause; main.js handles that through the context's state. Every other action
 * (stop, seek, skip) is cleared so its button isn't shown.
 * @param {{ play: () => void, pause: () => void }} handlers
 */
export function setSystemControls({ play, pause }) {
  const s = session();
  if (!s) return;
  const actions = { play, pause, stop: null, seekbackward: null, seekforward: null,
    seekto: null, previoustrack: null, nexttrack: null };
  for (const [action, fn] of Object.entries(actions)) {
    try {
      s.setActionHandler(action, fn && (() => { log(`system ${action}`); fn(); }));
    } catch {
      /* action not supported here */
    }
  }
}

/** Player transport state -> the system's playing/paused indicator. */
export function setPlaybackState(state) {
  const s = session();
  if (!s) return;
  s.playbackState = state === "playing" || state === "tuning" ? "playing" : state === "paused" ? "paused" : "none";
}

let drawn = { office: null, url: null };
let latest = 0;

/**
 * Title, artist, album and artwork for the system's Now Playing card. Sets the
 * static artwork at once, then swaps in the office artwork once it's drawn.
 * @param {{ office: string, voice: string }} info  e.g. { office: "MTR", voice: "Kokoro Voice" }
 */
export async function setNowPlaying({ office, voice }) {
  const s = session();
  if (!s || typeof MediaMetadata === "undefined") return;
  const call = ++latest;
  const text = { title: `${office} Forecast Discussion`, artist: "Weather Speaker", album: voice };
  s.metadata = new MediaMetadata({ ...text, artwork: FALLBACK_ARTWORK });
  try {
    const src = await officeArtworkUrl(office);
    if (call !== latest) return; // a newer call already set its own
    s.metadata = new MediaMetadata({
      ...text,
      // The system tries these in order of size; if the drawn one won't load it falls back.
      artwork: [{ src, sizes: `${ART.size}x${ART.size}`, type: "image/png" }, ...FALLBACK_ARTWORK],
    });
    log(`artwork drawn for ${office}`);
  } catch (err) {
    log("couldn't draw artwork; using the radio icon", err);
  }
}

/** blob: URL of the office artwork, drawn once per office. */
async function officeArtworkUrl(office) {
  if (drawn.office === office) return drawn.url;
  const canvas = await drawOfficeArtwork(office);
  const blob = await new Promise((resolve, reject) => {
    canvas.toBlob((b) => (b ? resolve(b) : reject(new Error("canvas.toBlob gave nothing"))), "image/png");
  });
  if (drawn.url) URL.revokeObjectURL(drawn.url);
  drawn = { office, url: URL.createObjectURL(blob) };
  return drawn.url;
}

/** The radio's amber dial readout showing the office code, as a square canvas. */
async function drawOfficeArtwork(office) {
  const { size, border, font, amber, needle, subtitle } = ART;
  // Canvas text doesn't wait for web fonts; load the weight we draw with first.
  await document.fonts?.load(`700 100px ${font}`, office + subtitle).catch(() => {});
  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = size;
  const c = canvas.getContext("2d");

  c.fillStyle = "#222";
  c.fillRect(0, 0, size, size);
  const inner = size - 2 * border;
  c.fillStyle = "#000";
  c.fillRect(border, border, inner, inner);
  const gloss = c.createLinearGradient(0, border, 0, border + inner * 0.32);
  gloss.addColorStop(0, "rgb(255 255 255 / 0.14)");
  gloss.addColorStop(1, "rgb(255 255 255 / 0)");
  c.fillStyle = gloss;
  c.fillRect(border, border, inner, inner);

  // Text sized to fit the screen with a margin.
  const fitted = (text, weight, max, width) => {
    let px = max;
    c.font = `${weight} ${px}px ${font}, monospace`;
    while (px > 8 && c.measureText(text).width > width) {
      px -= 2;
      c.font = `${weight} ${px}px ${font}, monospace`;
    }
    return px;
  };
  // Text sits right of the needle, like the readout on the radio.
  const needleX = border + 32;
  const left = needleX + 8 + 18;
  const right = size - border - 18;
  const middle = (left + right) / 2;
  c.textAlign = "center";
  c.textBaseline = "middle";
  c.fillStyle = amber;
  c.shadowColor = "rgb(249 199 27 / 0.8)";
  c.shadowBlur = 18;
  fitted(office, 700, 200, right - left);
  c.fillText(office, middle, size * 0.47);
  c.shadowBlur = 8;
  c.globalAlpha = 0.8;
  fitted(subtitle, 700, 44, right - left);
  c.fillText(subtitle, middle, size * 0.7);
  c.globalAlpha = 1;

  c.shadowColor = needle;
  c.shadowBlur = 10;
  c.fillStyle = needle;
  c.fillRect(needleX, border, 8, inner);
  return canvas;
}
