// DATA ONLY. Exported literals: objects, arrays, strings, regex literals,
// numbers, booleans. No functions, no imports, no logic (a test enforces it).
// dialog.js does all the work. Adding a rule is a one-line change here.

// Facts from the official AFD format, in one place (see dialog.js parser).
export const AFD_SPEC = {
  source: "NWSI 10-503 (2020) §2",
  url: "https://www.weather.gov/media/directives/010_pdfs/pd01005003curr.pdf",
  supplement: "CRS 09-2023",
  supplementUrl: "https://www.weather.gov/media/directives/010_pdfs/pd01005003c102023curr.pdf",
  dividerPrefix: ".", // §2.5
  dividerSuffix: "...", // §2.5
  topicEnd: "&&", // §2.5.1
  footerStart: "$$", // Fig. 1
  introDividers: ["DISCUSSION", "SHORT TERM", "LONG TERM"], // §2.5.1 a/b
  lastDivider: "PRELIMINARY POINT TEMPS/POPS", // §2.5.1
  wwaHeader: "{OFC} WATCHES/WARNINGS/ADVISORIES", // §2.5.2
  wwaNone: "NONE.", // §2.5.2
};

// Section toggles, in settings order. `match` is compared case-insensitively
// after the header is normalized (dialog.js normalizeHeader). Unmatched
// headers get id "other" and are always spoken.
export const SECTIONS = [
  { id: "keyMessages", label: "Key Messages", match: ["KEY MESSAGES", "KEY MESSAGE"], defaultIgnore: false, spec: "CRS 09-2023 §3.1", note: "" },
  { id: "whatChanged", label: "What Has Changed", match: ["WHAT HAS CHANGED"], defaultIgnore: false, spec: "not in spec", note: "" },
  { id: "update", label: "Update", match: ["UPDATE", "FORECAST UPDATE"], defaultIgnore: false, spec: "NWSI 10-503 §2.5.1", note: "" },
  { id: "synopsis", label: "Synopsis", match: ["SYNOPSIS", "MARIANAS SYNOPSIS"], defaultIgnore: false, spec: "NWSI 10-503 §2.5.1", note: "" },
  { id: "discussion", label: "Discussion", match: ["DISCUSSION", "PREV DISCUSSION"], defaultIgnore: false, spec: "NWSI 10-503 §2.5.1", note: "" },
  { id: "nearTerm", label: "Near Term", match: ["NEAR TERM"], defaultIgnore: false, spec: "not in spec", note: "Eastern Region" },
  { id: "shortTerm", label: "Short Term", match: ["SHORT TERM"], defaultIgnore: false, spec: "NWSI 10-503 §2.5.1", note: "" },
  { id: "longTerm", label: "Long Term", match: ["LONG TERM"], defaultIgnore: false, spec: "NWSI 10-503 §2.5.1", note: "" },
  { id: "aviation", label: "Aviation", match: ["AVIATION"], defaultIgnore: true, spec: "NWSI 10-503 §2.5.1", note: "" },
  { id: "marine", label: "Marine", match: ["MARINE", "MARINE/SURF"], defaultIgnore: false, spec: "NWSI 10-503 §2.5.1", note: "" },
  { id: "coastal", label: "Beaches & Coastal", match: ["BEACHES", "BEACH FORECAST", "BEACH HAZARDS", "TIDES/COASTAL FLOODING", "COASTAL FLOODING"], defaultIgnore: false, spec: "not in spec", note: "" },
  { id: "fireWeather", label: "Fire Weather", match: ["FIRE WEATHER"], defaultIgnore: false, spec: "NWSI 10-503 §2.5.1", note: "" },
  { id: "hydrology", label: "Hydrology", match: ["HYDROLOGY"], defaultIgnore: false, spec: "NWSI 10-503 §2.5.1", note: "" },
  { id: "climate", label: "Climate", match: ["CLIMATE"], defaultIgnore: true, spec: "NWSI 10-503 §2.5.1", note: "" },
  { id: "airQuality", label: "Air Quality", match: ["AIR QUALITY ISSUES"], defaultIgnore: false, spec: "not in spec", note: "" },
  { id: "avalanche", label: "Avalanche", match: ["AVALANCHE"], defaultIgnore: false, spec: "not in spec", note: "" },
  { id: "spotter", label: "Spotter / Skywarn", match: ["SPOTTER INFORMATION STATEMENT", "SKYWARN"], defaultIgnore: true, spec: "not in spec", note: "usually boilerplate" },
  { id: "preliminaryPoint", label: "Preliminary Point Temps/PoPs", match: ["PRELIMINARY POINT TEMPS/POPS", "PRELIMINARY POINT TEMP/POPS"], defaultIgnore: true, spec: "NWSI 10-503 §2.5.1", note: "a number table" },
  { id: "watches", label: "Watches/Warnings/Advisories", match: ["WATCHES/WARNINGS/ADVISORIES"], defaultIgnore: false, spec: "NWSI 10-503 §2.5.2", note: "header is {OFC} WATCHES/WARNINGS/ADVISORIES" },
];

// Acronyms — case-sensitive, whole word. The value is exactly what gets spoken.
export const ACRONYMS = {
  NWS: "National Weather Service",
  NOAA: "Noah",
  PoP: "probability of precipitation",
  PoPs: "probabilities of precipitation",
  POP: "probability of precipitation",
  POPS: "probabilities of precipitation",
  RH: "relative humidity",
  Rh: "relative humidity",
  Pac: "Pacific",
  PacificNW: "Pacific Northwest",
  NorCal: "Northern California",
  SoCal: "Southern California",
  Pt: "Point", // marine zone names: "Pigeon Pt to Pt Pinos"
  // Time zones (also keeps FAA "CST" = "coast" from firing)
  EST: "Eastern Time", EDT: "Eastern Time",
  CST: "Central Time", CDT: "Central Time",
  MST: "Mountain Time", MDT: "Mountain Time",
  PST: "Pacific Time",
  AKST: "Alaska Time", AKDT: "Alaska Time",
  HST: "Hawaii Time",
  ChST: "Chamorro Time",
  // Compass (NE also means Nebraska; compass wins in body text)
  NW: "northwest", SW: "southwest", SE: "southeast", NE: "northeast",
  NNW: "north-northwest", NNE: "north-northeast", SSW: "south-southwest", SSE: "south-southeast",
  WNW: "west-northwest", WSW: "west-southwest", ENE: "east-northeast", ESE: "east-southeast",
  // Aviation
  VFR: "V-F-R",
  MVFR: "M-V-F-R",
  IFR: "I-F-R",
  LIFR: "L-I-F-R",
  TAF: "TAF",
  TAFs: "TAFs",
  TAFS: "TAFs",
  LLWS: "low-level wind shear",
  BKN: "broken",
  SCT: "scattered",
  OVC: "overcast",
  SHRA: "rain showers",
  TSRA: "thunderstorms with rain",
  VCSH: "showers in the vicinity",
  TEMPO: "temporarily",
  AGL: "above ground level",
  MSL: "mean sea level",
  MSLP: "mean sea level pressure",
  // Models
  NBM: "N-B-M",
  GFS: "G-F-S",
  ECMWF: "European model",
  EC: "European model",
  GEFS: "G-E-F-S",
  HRRR: "H-R-R-R",
  RRFS: "R-R-F-S",
  LREF: "L-R-E-F",
  REFS: "R-E-F-S",
  HREF: "H-R-E-F",
  EPS: "E-P-S",
  NAM: "nam",
  CAM: "cam",
  CAMs: "cams",
  CAMS: "cams",
  // Met terms
  CWA: "county warning area",
  CONUS: "continental U-S",
  SCA: "small craft advisory",
  SCAs: "small craft advisories",
  PWAT: "precipitable water",
  PWATs: "precipitable water values",
  PWATS: "precipitable water values",
  LLJ: "low-level jet",
  CAPE: "cape",
  SBCAPE: "surface-based cape",
  MUCAPE: "most-unstable cape",
  MLCAPE: "mixed-layer cape",
  DCAPE: "downdraft cape",
  CAA: "cold air advection",
  WAA: "warm air advection",
  SRH: "storm-relative helicity",
  DGZ: "dendritic growth zone",
  IVT: "integrated vapor transport",
  FROPA: "frontal passage",
  SPC: "Storm Prediction Center",
  WPC: "Weather Prediction Center",
  CPC: "Climate Prediction Center",
  QPF: "rainfall forecast",
  WFO: "forecast office",
  EFI: "extreme forecast index",
  ERO: "excessive rainfall outlook",
  MLLW: "mean lower low water",
  PBL: "planetary boundary layer", // FAA says "probable"; meteorology wins
  IR: "infrared", // FAA says "ice on runway"
  WSR: "W-S-R", // the radar (WSR-88D), not FAA "wet snow on runway"
};

// Shorthand — case-insensitive, whole word.
export const SHORTHAND = {
  temps: "temperatures",
  temp: "temperature",
  "t-storms": "thunderstorms",
  "t-storm": "thunderstorm",
  tstm: "thunderstorm",
  tstms: "thunderstorms",
  mph: "miles per hour",
  kt: "knots",
  kts: "knots",
  mb: "millibars",
  ft: "feet",
  km: "kilometers",
  hpa: "hectopascals",
  cig: "ceiling",
  cigs: "ceilings",
  sfc: "surface",
  precip: "precipitation",
  qpf: "rainfall forecast",
  vis: "visibility",
  vsby: "visibility",
  srn: "southern",
  nrn: "northern",
  ern: "eastern",
  wrn: "western",
  wx: "weather",
  thru: "through",
  hr: "hour",
  hrs: "hours",
  mtn: "mountain",
  mtns: "mountains",
  hwy: "highway",
  vs: "versus",
  tdy: "today",
  // directional "-ly" winds
  nly: "northerly", sly: "southerly", ely: "easterly", wly: "westerly",
  nrly: "northerly", srly: "southerly", erly: "easterly", wrly: "westerly",
  nwly: "northwesterly", nely: "northeasterly", swly: "southwesterly", sely: "southeasterly",
  nwerly: "northwesterly", nerly: "northeasterly", swerly: "southwesterly", seerly: "southeasterly",
  nwrly: "northwesterly", swrly: "southwesterly", serly: "southeasterly",
};

// FAA_CONTRACTIONS: seeded 2026-11 from FAA JO 7340.2 (NWS-marked,
// filtered to words seen in the test fixtures). Not hand-reviewed yet.
// Prune freely; move keepers into ACRONYMS or SHORTHAND.
// Source: https://www.faa.gov/air_traffic/publications/atpubs/cnt_html/
// Seed filters: Decode table rows marked NWS, 2+ capital letters, not an
// English word, not a state code. Lowest priority; uppercase match only.
// Entries shadowed by ACRONYMS above (CST, IR, PBL, WSR, ...) never fire.
export const FAA_CONTRACTIONS = {
  CST: "coast", // 191 (shadowed by ACRONYMS: time zone)
  FNT: "front", // 1
  FROPA: "frontal passage", // 2
  IR: "ice on runway", // 2 (shadowed)
  LIFR: "low ifr", // 17
  MVFR: "marginal vfr", // 147
  OVC: "overcast", // 1
  PBL: "probable", // 2 (shadowed)
  PVA: "positive vorticity advection", // 2
  RAOB: "radiosonde observation", // 1
  RH: "relative humidity", // 9
  SCT: "scattered", // 8
  TSTM: "thunderstorm", // 2
  VSBY: "visibility", // 5
  WSR: "wet snow on runway", // 1 (shadowed)
};

// Anything else — [pattern, replacement, note]. Run in order (step 4).
export const REGEX_RULES = [
  // Watches/warnings zone codes (NWSI 10-503 §2.5.2 allows formal coding)
  [/\s*\bfor\s+[A-Z]{2}[ZC]\d{3}(?:\s*[->]\s*\d{3})*-?/g, "", "drop 'for CAZ006-505' zone lists"],
  [/\b[A-Z]{2}[ZC]\d{3}(?:\s*[->]\s*\d{3})*-?/g, "", "drop leftover zone codes"],
  // Zulu times: only standalone tokens that are certainly times (2.10)
  [/(?<![A-Za-z0-9])((?:[01]?\d|2[0-4])(?:[0-5]\d)?)\s?-\s?((?:[01]?\d|2[0-4])(?:[0-5]\d)?)[Zz](?![A-Za-z0-9])/g, "$1 to $2 Zulu", "04-08Z"],
  [/(?<![A-Za-z0-9])((?:[01]?\d|2[0-4])(?:[0-5]\d)?)[Zz](?![A-Za-z0-9])/g, "$1 Zulu", "18Z, 1800Z"],
  [/\b(?:00|0000) Zulu\b/g, "quad zero zulu", "00Z, 0000Z (said this way on purpose)"],
  [/\b(?:00|0000)(?= to \d{1,4} Zulu\b)/g, "quad zero", "00-06Z: start of a range"],
  [/(?<=\d to )(?:00|0000) Zulu\b/g, "quad zero zulu", "18-00Z: end of a range"],
  // Symbols
  [/\+\/-/g, "plus or minus", "+/-"],
  [/(\d)\s*%/g, "$1 percent", "%"],
  [/~\s?(?=\d)/g, "about ", "~3"],
  [/(?<![A-Za-z\d])<\s?(?=\d)/g, "less than ", "<10%"],
  [/(?<![A-Za-z\d])>\s?(?=\d)/g, "more than ", ">60kts"],
  [/(\d)\+(?![\d])/g, "$1 or more", "6+"],
  [/\s&\s/g, " and ", " & "],
  [/\.{3,}/g, "... ", "ellipsis gets a space after"],
  // Words
  [/\be\.g\.(?=\s|,|$)/gi, "for example", "e.g."],
  [/\bi\.e\.(?=\s|,|$)/gi, "that is", "i.e."],
  [/\bEl Nino\b/gi, "El Niño", "El Nino"],
  // Fractions
  [/(\d) 1\/2(?![\d/])/g, "$1 and a half", "2 1/2"],
  [/(?<![\d/])1\/2(?![\d/])/g, "one half", "1/2"],
  [/(?<![\d/])1\/4(?![\d/])/g, "one quarter", "1/4"],
  [/(?<![\d/])3\/4(?![\d/])/g, "three quarters", "3/4"],
  [/(?<![\d/])1\/3(?![\d/])/g, "one third", "1/3"],
  [/(?<![\d/])2\/3(?![\d/])/g, "two thirds", "2/3"],
  [/(?<![\d/])1\/8(?![\d/])/g, "one eighth", "1/8"],
  // Numbers & units (after Zulu, before ranges)
  [/(\d)\s?°\s?F?(?![A-Za-z])/g, "$1 degrees", "50°F"],
  [/(?<![A-Za-z0-9])(-?\d+)\s?(?:F|deg|degs)(?![A-Za-z0-9])/g, "$1 degrees", "50F, 10 deg"],
  [/(\d)(kts?|mph|ft|km|hrs?)\b/gi, "$1 $2", "10kts -> 10 kts (then SHORTHAND)"],
  [/(\d)\s?mb\b/g, "$1 millibar", "500mb"],
  [/\bJ\/kg\b/g, "joules per kilogram", "J/kg"],
  [/(\d)\s?hPa\b/gi, "$1 hectopascal", "500 hPa"],
  [/(\d)\s?kft\b/gi, "$1 thousand feet", "5kft"],
  [/\bP(\d+)SM\b/g, "more than $1 statute miles", "P6SM"],
  [/(\d)\s?SM\b/g, "$1 statute miles", "6SM"],
  [/(\d)\s?(?:nm|NM)\b/g, "$1 nautical miles", "10 nm"],
  [/(\d)in\b/g, "$1 inches", "0.25in"],
  [/(\d+(?:\.\d+)?)\s?"/g, "$1 inches", "inch marks"],
  [/(?<![A-Za-z\d.])(\d+(?:\.\d+)?)\s?-\s?(\d+(?:\.\d+)?)(?!\d)/g, "$1 to $2", "20-30 mph"],
];

// Decades: "40s" -> "forties", "upper 50s" -> "upper fifties".
export const DECADES = {
  "0s": "single digits",
  "10s": "tens",
  "20s": "twenties",
  "30s": "thirties",
  "40s": "forties",
  "50s": "fifties",
  "60s": "sixties",
  "70s": "seventies",
  "80s": "eighties",
  "90s": "nineties",
  "100s": "hundreds",
  "110s": "one-tens",
  "120s": "one-twenties",
};

// Day and month abbreviations; expanded only in safe contexts (2.10).
export const DAYS = {
  sun: "Sunday", mon: "Monday", tue: "Tuesday", tues: "Tuesday",
  wed: "Wednesday", thu: "Thursday", thur: "Thursday", thurs: "Thursday",
  fri: "Friday", sat: "Saturday",
};
export const DAY_FOLLOWERS = ["night", "morning", "afternoon", "evening"];
export const DAY_RANGE_WORDS = ["-", "through", "thru", "into", "to"];
export const MONTHS = {
  jan: "January", feb: "February", mar: "March", apr: "April",
  jun: "June", jul: "July", aug: "August", sep: "September", sept: "September",
  oct: "October", nov: "November", dec: "December",
};

// Expanded only in the office line, and at the start of watch/warning lines
// ("CA...None."), where they're certainly states. In body text, AR, OK, LA,
// OR, IN, US... collide with ordinary words.
export const STATES = {
  AL: "Alabama", AK: "Alaska", AZ: "Arizona", AR: "Arkansas", CA: "California",
  CO: "Colorado", CT: "Connecticut", DE: "Delaware", DC: "District of Columbia",
  FL: "Florida", GA: "Georgia", HI: "Hawaii", ID: "Idaho", IL: "Illinois",
  IN: "Indiana", IA: "Iowa", KS: "Kansas", KY: "Kentucky", LA: "Louisiana",
  ME: "Maine", MD: "Maryland", MA: "Massachusetts", MI: "Michigan",
  MN: "Minnesota", MS: "Mississippi", MO: "Missouri", MT: "Montana",
  NE: "Nebraska", NV: "Nevada", NH: "New Hampshire", NJ: "New Jersey",
  NM: "New Mexico", NY: "New York", NC: "North Carolina", ND: "North Dakota",
  OH: "Ohio", OK: "Oklahoma", OR: "Oregon", PA: "Pennsylvania",
  RI: "Rhode Island", SC: "South Carolina", SD: "South Dakota",
  TN: "Tennessee", TX: "Texas", UT: "Utah", VT: "Vermont", VA: "Virginia",
  WA: "Washington", WV: "West Virginia", WI: "Wisconsin", WY: "Wyoming",
  PR: "Puerto Rico", GU: "Guam", AS: "American Samoa", VI: "the Virgin Islands",
  MP: "the Northern Mariana Islands",
};
