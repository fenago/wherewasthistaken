// JavaScript port of geo-sleuth's lookup tools (clues.py + regions.py), reading the skill's own tables.
// Same rules as the Python: longest-prefix match, every place a key covers is returned, nothing merged or guessed.
import { SKILL_FILES } from "./skill-bundle.mjs";

const cache = new Map();
const json = (p) => {
  if (!cache.has(p)) cache.set(p, JSON.parse(SKILL_FILES[p]));
  return cache.get(p);
};

export const skillText = (p) => SKILL_FILES[p];
export const listSkillFiles = () => Object.keys(SKILL_FILES).sort();

// ---- region packs -------------------------------------------------------------
export function packs() {
  const out = {};
  for (const p of Object.keys(SKILL_FILES)) {
    const m = p.match(/^regions\/([a-z]{2})\/region\.json$/);
    if (m) out[m[1].toUpperCase()] = { ...json(p), dir: `regions/${m[1]}` };
  }
  return out;
}
const fold = (s) => (s || "").normalize("NFKC").trim().toLowerCase();
function resolvePack(country) {
  if (!country) return null;
  const k = fold(country);
  for (const [code, m] of Object.entries(packs())) {
    if (k === code.toLowerCase() || [m.name, ...(m.names || [])].some((n) => fold(n) === k)) return m;
  }
  return null;
}
function normalize(value, spec = {}) {
  let v = spec.fullwidth === false ? value || "" : (value || "").normalize("NFKC");
  for (const ch of spec.strip ?? " ") v = v.split(ch).join("");
  for (const pre of Array.isArray(spec.drop_prefix) ? spec.drop_prefix : []) {
    if (pre && v.startsWith(pre)) { v = v.slice(pre.length); break; }
  }
  if (spec.digits_only) v = v.replace(/\D/g, "");
  if (spec.upper ?? true) v = v.toUpperCase();
  if (spec.ensure_prefix && v && !v.startsWith(spec.ensure_prefix)) v = spec.ensure_prefix + v;
  return v;
}
function prefixLookup(pack, kind, value) {
  const spec = (pack.lookups || {})[kind];
  if (!spec) return { status: "unsupported", matches: [], note: `${pack.code} pack has no ${kind} table` };
  const t = json(`${pack.dir}/${spec.file}`);
  const meta = t._meta || {};
  const base = { source: [].concat(meta.source || []).join(", "), fetched: meta.fetched || "" };
  const v = normalize(value, meta.normalize || {});
  let target = v;
  if (meta.key_pattern) {
    const m = v.match(new RegExp(meta.key_pattern));
    if (!m || m.index !== 0) return { status: "not_applicable", matches: [], note: `'${value}' doesn't fit the ${pack.code} ${kind} format${meta.usage ? "; this table takes: " + meta.usage : ""}`, ...base };
    target = m[0];
  }
  const entries = t.entries || {};
  let key = null;
  for (let n = target.length; n > 0; n--) if (target.slice(0, n) in entries) { key = target.slice(0, n); break; }
  if (key === null) return { status: "no_match", matches: [], note: meta.miss_note || "not in the table", ...base };
  const partial = meta.key_pattern && key !== target ? `only '${key}' matched; '${target.slice(key.length)}' is not in the table (new series, or table out of date)` : "";
  const matches = entries[key].map((e) => {
    const row = { country: pack.name || pack.code, country_code: pack.code, key, ...e };
    if (partial) row.note = [partial, row.note].filter(Boolean).join("; ");
    return row;
  });
  return { status: "ok", matches, note: meta.note || "", ...base };
}

// ---- global tables ------------------------------------------------------------
function callingCode(value) {
  const d = json("data/calling_codes.json");
  let digits = (value || "").replace(/\D/g, "");
  if (digits.startsWith("00")) digits = digits.slice(2);
  for (const L of [3, 2, 1]) {
    const code = digits.slice(0, L);
    const subs = Object.keys(d).filter((k) => k.startsWith(code + "-") && digits.slice(L).startsWith(k.split("-")[1]));
    if (code in d || subs.length) {
      const hits = subs.length ? subs.flatMap((k) => d[k]) : d[code];
      return { status: "ok", matches: hits.map((h) => ({ country: h.country, utc: h.utc || "" })), source: d._meta.source[0] };
    }
  }
  return { status: "no_match", matches: [], note: "no matching country code" };
}
function countryEn(name) {
  const n = (name || "").trim();
  const c = SKILL_FILES["data/country_names.json"] ? json("data/country_names.json") : {};
  if ((c.aliases || {})[n]) return c.aliases[n];
  for (const [en, zh] of Object.entries(c.en2zh || {})) if (zh === n) return en;
  return n;
}
function drivingSide(value, country) {
  const d = json("data/driving_side.json");
  const rows = Object.entries(d).filter(([k]) => k !== "_meta");
  if (country) {
    const en = countryEn(country).toLowerCase();
    const hit = rows.find(([k]) => k.toLowerCase() === en) || rows.find(([k]) => k.toLowerCase().includes(en));
    if (!hit) return { status: "no_match", matches: [], note: "country name not in the table; try the English name" };
    return { status: "ok", matches: [{ country: hit[0], side: hit[1].side, note: hit[1].note || "" }] };
  }
  const side = /^(l|左)/i.test(value || "") ? "left" : "right";
  return { status: "ok", matches: rows.filter(([, v]) => v.side === side).map(([k, v]) => ({ country: k, side: v.side })) };
}
function territories(value, continent) {
  const d = json("data/territories.json").by_sovereign;
  const en = countryEn(value).toLowerCase();
  let sovs = Object.keys(d).filter((k) => k.toLowerCase() === en);
  if (!sovs.length) sovs = Object.keys(d).filter((k) => k.toLowerCase().includes(en));
  if (!sovs.length) return { status: "no_match", matches: [], note: "sovereign state not in the table (or it has no territories)" };
  let items = sovs.flatMap((k) => d[k]);
  if (continent) items = items.filter((it) => (it.region + " " + it.subregion).toLowerCase().includes(continent.toLowerCase()));
  return { status: "ok", matches: items.map((it) => ({ country: it.name, continent: it.region, subregion: it.subregion, note: `${it.status}; sovereign state ${it.sovereign}` })) };
}

// ---- public: clues.py lookup ---------------------------------------------------
export function lookup(kind, value, country, continent) {
  if (kind === "calling-code") return callingCode(value);
  if (kind === "driving-side") return drivingSide(value, country);
  if (kind === "territories") return territories(value, continent);
  if (kind === "admin") return adminLookup(value, country);
  if (country) {
    const p = resolvePack(country);
    if (!p) return { status: "unsupported", matches: [], note: `no region pack for '${country}' (installed: ${Object.keys(packs()).join(", ")}); use global clues` };
    return prefixLookup(p, kind, value);
  }
  const all = Object.values(packs()).filter((p) => (p.lookups || {})[kind]);
  if (!all.length) return { status: "unsupported", matches: [], note: `no installed pack has a ${kind} table` };
  const res = all.map((p) => prefixLookup(p, kind, value));
  const ok = res.filter((r) => r.status === "ok" || r.status === "no_match");
  if (!ok.length) return { status: "not_applicable", matches: [], note: res.map((r) => r.note).join("; ") };
  const matches = ok.flatMap((r) => r.matches);
  const countries = new Set(matches.map((m) => m.country_code));
  return { status: matches.length ? "ok" : "no_match", matches, note: countries.size > 1 ? "matches in several countries: keep each as a hypothesis, or pass country" : "" };
}
function adminLookup(name, country) {
  const ps = country ? [resolvePack(country)].filter(Boolean) : Object.values(packs());
  const k = fold(name);
  const out = [];
  for (const p of ps) {
    if (!p.admin_table) continue;
    const items = json(`${p.dir}/${p.admin_table}`).items || [];
    for (const it of items) {
      if ([it.name, ...(it.aliases || [])].some((n) => fold(n) === k)) out.push({ country: p.name, country_code: p.code, ...it });
    }
  }
  return { status: out.length ? "ok" : "no_match", matches: out.slice(0, 30) };
}

// ---- public: regions.py show ---------------------------------------------------
export function regionCard(country) {
  const p = resolvePack(country);
  if (!p) return `No region pack for '${country}'. Installed packs: ${Object.entries(packs()).map(([c, m]) => `${c} (${m.name})`).join(", ")}. Use references/clues/global.md.`;
  const lines = [`# ${p.name} (${p.code}) — status ${p.status || "?"}`];
  if (p.lookups) lines.push("Lookups: " + Object.keys(p.lookups).map((k) => {
    const t = json(`${p.dir}/${p.lookups[k].file}`);
    return `${k}${t._meta?.usage ? ` (${t._meta.usage})` : ""}`;
  }).join("; "));
  if (p.tips) lines.push("Tips: " + Object.entries(p.tips).map(([k, v]) => `${k}: ${v}`).join(" | "));
  if (p.level_names) lines.push("Admin levels: " + JSON.stringify(p.level_names));
  for (const doc of p.docs || ["clues.md"]) {
    const txt = SKILL_FILES[`${p.dir}/${doc}`] || "";
    lines.push(`\nIndex of ${p.dir}/${doc} (read the full file with read_reference):`);
    txt.split("\n").forEach((l, i) => { if (/^#{2,3} /.test(l)) lines.push(`  L${i + 1} ${l}`); });
  }
  return lines.join("\n");
}
