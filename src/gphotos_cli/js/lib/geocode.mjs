/**
 * lib/geocode.mjs — Direct lat,lng parsing and Nominatim geocoding (zero browser UI interaction).
 */

const COORD_RE = /^\s*([+-]?\d+(?:\.\d+)?)\s*,\s*([+-]?\d+(?:\.\d+)?)\s*$/;

export function parseCoordinatesQuery(raw) {
  const m = String(raw || "").match(COORD_RE);
  if (!m) return null;
  const lat = Number(m[1]);
  const lng = Number(m[2]);
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return null;
  if (lat < -90 || lat > 90 || lng < -180 || lng > 180) return null;
  return { lat, lng };
}

export function haversineMeters(lat1, lng1, lat2, lng2) {
  const R = 6371000;
  const toRad = x => (x * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLon = toRad(lng2 - lng1);
  const h =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}

/**
 * Resolve a location query (either `"lat,lng"` or a place name) to `{ lat, lng, displayName, candidates }`.
 */
export async function resolveLocationTarget(
  query,
  { pick = 1, fetchImpl = globalThis.fetch, timeoutMs = 15000 } = {}
) {
  const q = String(query || "").trim();
  if (!q) {
    return { ok: false, code: "LOCATION_QUERY_EMPTY", error: "location query cannot be empty" };
  }

  const coords = parseCoordinatesQuery(q);
  if (coords) {
    if (pick !== 1) {
      return {
        ok: false,
        code: "PICK_OUT_OF_RANGE",
        query: q,
        pick,
        candidates: [{ index: 1, lat: coords.lat, lng: coords.lng, displayName: q }],
        error: `--pick ${pick} 超出候选数量（坐标输入仅 1 项）`,
      };
    }
    return {
      ok: true,
      source: "coordinates",
      query: q,
      lat: coords.lat,
      lng: coords.lng,
      displayName: `${coords.lat.toFixed(6)},${coords.lng.toFixed(6)}`,
      pick: 1,
      candidates: [
        {
          index: 1,
          lat: coords.lat,
          lng: coords.lng,
          displayName: `${coords.lat.toFixed(6)},${coords.lng.toFixed(6)}`,
        },
      ],
    };
  }

  if (typeof fetchImpl !== "function") {
    return { ok: false, code: "GEOCODE_UNAVAILABLE", query: q, error: "fetch is not available for geocoding" };
  }

  const limit = Math.max(5, Math.min(20, Number(pick) || 1));
  const url = `https://nominatim.openstreetmap.org/search?format=jsonv2&addressdetails=1&limit=${limit}&q=${encodeURIComponent(q)}`;

  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  let rows;
  try {
    const resp = await fetchImpl(url, {
      signal: ctrl.signal,
      headers: {
        "User-Agent": "gphotos-cli/1.0 (metadata-edit)",
        Accept: "application/json",
      },
    });
    if (!resp.ok) {
      return {
        ok: false,
        code: "GEOCODE_HTTP_ERROR",
        query: q,
        error: `Nominatim 地理编码请求失败: HTTP ${resp.status}`,
      };
    }
    rows = await resp.json();
  } catch (e) {
    return {
      ok: false,
      code: "GEOCODE_FAILED",
      query: q,
      error: `Nominatim 地理编码失败: ${String(e?.message || e)}`,
    };
  } finally {
    clearTimeout(timer);
  }

  const candidates = (Array.isArray(rows) ? rows : [])
    .map((r, idx) => ({
      index: idx + 1,
      lat: Number(r.lat),
      lng: Number(r.lon),
      displayName: String(r.display_name || r.name || q),
      countryCode: r.address?.country_code ? String(r.address.country_code).toUpperCase() : null,
      type: r.type || null,
      category: r.category || null,
    }))
    .filter(c => Number.isFinite(c.lat) && Number.isFinite(c.lng));

  if (!candidates.length) {
    return {
      ok: false,
      code: "LOCATION_NOT_FOUND",
      query: q,
      error: `未找到匹配地点的坐标（Nominatim）: "${q}"（可直接传入 "lat,lng" 坐标）`,
    };
  }

  const idx = (Number(pick) || 1) - 1;
  if (idx < 0 || idx >= candidates.length) {
    return {
      ok: false,
      code: "PICK_OUT_OF_RANGE",
      query: q,
      pick,
      candidates,
      error: `--pick ${pick} 超出候选数量（共 ${candidates.length} 项）`,
    };
  }

  const chosen = candidates[idx];
  return {
    ok: true,
    source: "nominatim",
    query: q,
    lat: chosen.lat,
    lng: chosen.lng,
    displayName: chosen.displayName,
    countryCode: chosen.countryCode,
    pick: chosen.index,
    candidates,
  };
}
