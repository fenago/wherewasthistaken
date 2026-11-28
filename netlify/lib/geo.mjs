// Sun position (NOAA algorithm, same math as geo-sleuth's sun.py) and live OpenStreetMap lookups.
const rad = Math.PI / 180;

export function sunPosition(lat, lon, isoUtc) {
  const d = new Date(isoUtc);
  if (isNaN(d)) throw new Error("time must be ISO 8601 with a timezone, e.g. 2024-06-01T14:30:00Z or 2024-06-01T09:30:00-05:00");
  const jd = d.getTime() / 86400000 + 2440587.5;
  const T = (jd - 2451545) / 36525;
  const L0 = (280.46646 + T * (36000.76983 + T * 0.0003032)) % 360;
  const M = 357.52911 + T * (35999.05029 - 0.0001537 * T);
  const e = 0.016708634 - T * (0.000042037 + 0.0000001267 * T);
  const C = Math.sin(M * rad) * (1.914602 - T * (0.004817 + 0.000014 * T)) + Math.sin(2 * M * rad) * (0.019993 - 0.000101 * T) + Math.sin(3 * M * rad) * 0.000289;
  const trueLong = L0 + C;
  const omega = 125.04 - 1934.136 * T;
  const lambda = trueLong - 0.00569 - 0.00478 * Math.sin(omega * rad);
  const eps0 = 23 + (26 + (21.448 - T * (46.815 + T * (0.00059 - T * 0.001813))) / 60) / 60;
  const eps = eps0 + 0.00256 * Math.cos(omega * rad);
  const decl = Math.asin(Math.sin(eps * rad) * Math.sin(lambda * rad)) / rad;
  const y = Math.tan((eps / 2) * rad) ** 2;
  const eqTime = 4 / rad * (y * Math.sin(2 * L0 * rad) - 2 * e * Math.sin(M * rad) + 4 * e * y * Math.sin(M * rad) * Math.cos(2 * L0 * rad) - 0.5 * y * y * Math.sin(4 * L0 * rad) - 1.25 * e * e * Math.sin(2 * M * rad));
  const minutes = d.getUTCHours() * 60 + d.getUTCMinutes() + d.getUTCSeconds() / 60;
  let ha = (minutes + eqTime + 4 * lon) / 4 - 180;
  if (ha < -180) ha += 360;
  const cosZen = Math.sin(lat * rad) * Math.sin(decl * rad) + Math.cos(lat * rad) * Math.cos(decl * rad) * Math.cos(ha * rad);
  const zen = Math.acos(Math.max(-1, Math.min(1, cosZen))) / rad;
  const elev = 90 - zen;
  let az = Math.acos(Math.max(-1, Math.min(1, (Math.sin(lat * rad) * Math.cos(zen * rad) - Math.sin(decl * rad)) / (Math.cos(lat * rad) * Math.sin(zen * rad))))) / rad;
  az = ha > 0 ? (az + 180) % 360 : (540 - az) % 360;
  const shadowLen = elev > 0 ? 1 / Math.tan(elev * rad) : null;
  return {
    elevation_deg: +elev.toFixed(2),
    azimuth_deg: +az.toFixed(2),
    shadow_points_to_deg: +((az + 180) % 360).toFixed(2),
    shadow_length_per_unit_height: shadowLen === null ? null : +shadowLen.toFixed(3),
    note: elev <= 0 ? "sun is below the horizon at that time and place" : "",
  };
}

// Latitudes where the sun reaches a given elevation at its highest point on a date (from shadow ratio at local noon).
export function latitudeFromNoonShadow(dateIso, shadowRatio) {
  const elev = Math.atan(1 / shadowRatio) / rad;
  const d = new Date(dateIso);
  const day = Math.floor((d - new Date(Date.UTC(d.getUTCFullYear(), 0, 0))) / 86400000);
  const decl = -23.44 * Math.cos((360 / 365) * (day + 10) * rad);
  const zen = 90 - elev;
  return { sun_elevation_deg: +elev.toFixed(2), declination_deg: +decl.toFixed(2), latitude_if_sun_south: +(decl + zen).toFixed(2), latitude_if_sun_north: +(decl - zen).toFixed(2) };
}

const UA = { "User-Agent": "WhereWasThisTaken/1.0 (DrLee.ai; geo-sleuth web port)", "Accept-Language": "en" };

export async function nominatim(query, country, limit = 8) {
  const u = new URL("https://nominatim.openstreetmap.org/search");
  u.searchParams.set("q", query);
  u.searchParams.set("format", "jsonv2");
  u.searchParams.set("limit", String(Math.min(limit, 15)));
  u.searchParams.set("addressdetails", "1");
  if (country) u.searchParams.set("countrycodes", country.toLowerCase());
  const r = await fetch(u, { headers: UA });
  if (!r.ok) throw new Error(`Nominatim ${r.status}`);
  return (await r.json()).map((x) => ({ name: x.display_name, lat: +x.lat, lon: +x.lon, type: `${x.category}/${x.type}`, importance: x.importance, bbox: x.boundingbox }));
}

export async function reverseGeocode(lat, lon) {
  const u = new URL("https://nominatim.openstreetmap.org/reverse");
  u.searchParams.set("lat", lat); u.searchParams.set("lon", lon); u.searchParams.set("format", "jsonv2"); u.searchParams.set("zoom", "16");
  const r = await fetch(u, { headers: UA });
  if (!r.ok) throw new Error(`Nominatim ${r.status}`);
  const x = await r.json();
  return { name: x.display_name, address: x.address };
}

export async function overpass(query) {
  if (!/\[out:json\]/.test(query)) query = "[out:json][timeout:25];" + query;
  const r = await fetch("https://overpass-api.de/api/interpreter", { method: "POST", headers: { ...UA, "Content-Type": "application/x-www-form-urlencoded" }, body: "data=" + encodeURIComponent(query) });
  if (!r.ok) throw new Error(`Overpass ${r.status}: ${(await r.text()).slice(0, 200)}`);
  const d = await r.json();
  const els = (d.elements || []).slice(0, 60).map((e) => ({ type: e.type, id: e.id, lat: e.lat ?? e.center?.lat, lon: e.lon ?? e.center?.lon, tags: e.tags }));
  return { count: (d.elements || []).length, elements: els };
}

export function distanceKm(a, b) {
  const R = 6371, dLat = (b[0] - a[0]) * rad, dLon = (b[1] - a[1]) * rad;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(a[0] * rad) * Math.cos(b[0] * rad) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}
