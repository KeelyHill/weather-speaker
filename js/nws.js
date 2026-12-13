// api.weather.gov: latest AFD, grid forecast, points.

const API = "https://api.weather.gov";

async function getJson(url, signal) {
  let res;
  try {
    res = await fetch(url, { headers: { Accept: "application/geo+json" }, signal });
  } catch (err) {
    if (err.name === "AbortError") throw err;
    throw new Error(`Couldn't reach the National Weather Service (${err.message}).`);
  }
  if (!res.ok) {
    let detail = "";
    try {
      const body = await res.json(); // problem+json: { title, detail }
      detail = body.detail || body.title || "";
    } catch {
      /* not JSON */
    }
    const error = new Error(`National Weather Service error ${res.status}${detail ? `: ${detail}` : ""}`);
    error.status = res.status;
    throw error;
  }
  return res.json();
}

/** Latest AFD product text for an office ("MTR"). */
export async function fetchLatestAfd(office, signal) {
  try {
    const product = await getJson(`${API}/products/types/AFD/locations/${encodeURIComponent(office)}/latest`, signal);
    return product.productText ?? "";
  } catch (err) {
    // The API answers an unknown office with a 404 or a generic 500.
    if (err.status === 404 || err.status === 500) {
      throw new Error(`Couldn't get a forecast discussion for "${office}" (NWS error ${err.status}). `
        + `Check the office code; the "Office:" label links to a map.`);
    }
    throw err;
  }
}

/** First period of the grid forecast: { name, detailedForecast }. */
export async function fetchGridForecast(office, x, y, signal) {
  const data = await getJson(`${API}/gridpoints/${encodeURIComponent(office)}/${Number(x)},${Number(y)}/forecast`, signal);
  const period = data.properties?.periods?.[0];
  if (!period) throw new Error("The grid forecast had no periods.");
  return { name: period.name, detailedForecast: period.detailedForecast };
}

/** Latitude/longitude -> { office, x, y }. */
export async function fetchPoint(lat, lon, signal) {
  const data = await getJson(`${API}/points/${lat.toFixed(4)},${lon.toFixed(4)}`, signal);
  const p = data.properties ?? {};
  if (!p.gridId) throw new Error("That location isn't covered by a National Weather Service office.");
  return { office: p.gridId, x: String(p.gridX), y: String(p.gridY) };
}
