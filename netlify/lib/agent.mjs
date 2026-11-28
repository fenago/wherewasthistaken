// Claude runs geo-sleuth: SKILL.md is the playbook; tools are JS ports of the skill's lookups, board, sun math and OSM,
// plus Google Lens / TinEye. Runs inside a Netlify Background Function (15-minute limit).
import Anthropic from "@anthropic-ai/sdk";
import { skillText, listSkillFiles, lookup, regionCard } from "./skill.mjs";
import { sunPosition, latitudeFromNoonShadow, nominatim, reverseGeocode, overpass, distanceKm } from "./geo.mjs";
import { boardAction, newBoard } from "./board.mjs";
import { getImage, saveJob } from "./store.mjs";

const MODEL = process.env.CLAUDE_MODEL || "claude-opus-5-5";
const MAX_TURNS = +(process.env.MAX_TURNS || 30);
const BUDGET_MS = +(process.env.TIME_BUDGET_S || 690) * 1000; // stay under Netlify's 15-minute cap
const SERPAPI_KEY = process.env.SERPAPI_KEY || "";
const TINEYE_API_KEY = process.env.TINEYE_API_KEY || "";

const RESULT_SCHEMA = {
  type: "object",
  properties: {
    place: { type: "string", description: "Short place name at the finest level you trust" },
    country: { type: "string" },
    summary: { type: "string", description: "2-3 plain sentences for a member of the public: where, how sure, the clues that clinch it" },
    lat: { type: ["number", "null"] }, lon: { type: ["number", "null"] }, radius_km: { type: ["number", "null"] },
    heading_deg: { type: ["number", "null"] },
    confidence: { type: "object", properties: Object.fromEntries(["country", "region", "city", "area", "road", "building"].map((k) => [k, { type: "string", enum: ["high", "medium", "low", "none"] }])) },
    clues: { type: "array", items: { type: "object", properties: { clue: { type: "string" }, points_to: { type: "string" }, status: { type: "string", enum: ["read", "observed", "inferred", "computed"] } } } },
    alternatives: { type: "array", items: { type: "object", properties: { place: { type: "string" }, why: { type: "string" }, test: { type: "string" } } } },
    authenticity: { type: "object", properties: {
      ai_generated: { type: "string", enum: ["likely", "possible", "unlikely"] },
      stock_photo: { type: "string", enum: ["likely", "possible", "unlikely"] },
      source: { type: "string" }, source_url: { type: "string" }, signals: { type: "array", items: { type: "string" } } } },
    steps_run: { type: "array", items: { type: "string" }, description: "Tools actually called, in order, with what each returned" },
    unverified: { type: "array", items: { type: "string" }, description: "Checks not done and why" },
    next_steps: { type: "array", items: { type: "string" } },
    reasoning: { type: "string" },
  },
  required: ["place", "summary", "confidence", "clues", "authenticity", "steps_run", "reasoning"],
};

function tools(imageNames) {
  const t = [
    { name: "view_image", description: "Look at one of the prepared images: the photo, its four edges and four corners zoomed in (intake.py's edge crops), and a 3x3 grid of full-resolution tiles for reading small text.",
      input_schema: { type: "object", properties: { name: { type: "string", enum: imageNames } }, required: ["name"] } },
    { name: "read_reference", description: "Read a geo-sleuth skill file: references/observe.md (the image checklist), references/clues/global.md (clues that separate countries), references/search.md, references/sky.md, references/verify.md, regions/<cc>/clues.md, etc. Pass path='index' to list every file.",
      input_schema: { type: "object", properties: { path: { type: "string" }, from_line: { type: "integer" }, max_chars: { type: "integer" } }, required: ["path"] } },
    { name: "lookup", description: "clues.py lookup. kinds: calling-code (e.g. +594), driving-side (value 'left'/'right', or country=<name> to get its side), territories (value=sovereign state, optional continent), plate / area-code / postal-code (region-pack tables; give country to restrict), admin (place name in a region pack's admin table). Every place a key covers is returned; keep them all as hypotheses.",
      input_schema: { type: "object", properties: { kind: { type: "string" }, value: { type: "string" }, country: { type: "string" }, continent: { type: "string" } }, required: ["kind"] } },
    { name: "region_card", description: "regions.py show <cc>: a country's clue pack (lookups, tips, index of clue entries). Use once a country is a candidate.",
      input_schema: { type: "object", properties: { country: { type: "string" } }, required: ["country"] } },
    { name: "board", description: "board.py candidate board. action=add {candidates:[{name, level: country|region|city|area|road|point, parent, lat, lon}]}; action=clue {text, kind, status: read|observed|inferred|computed} -> returns id K1..; action=evidence {clue, ratios:{candidate: likelihood ratio}, why} (ratios clamped: inferred 1/3-3, observed 1/5-5, read/computed up to 50); action=exclude {name, clue, why} (only with a read/computed clue); action=rank; action=check (run before submitting).",
      input_schema: { type: "object", properties: { action: { type: "string", enum: ["add", "clue", "evidence", "exclude", "rank", "check"] }, candidates: { type: "array", items: { type: "object" } }, text: { type: "string" }, kind: { type: "string" }, status: { type: "string" }, clue: { type: "string" }, ratios: { type: "object" }, name: { type: "string" }, why: { type: "string" } }, required: ["action"] } },
    { name: "osm_search", description: "poi.py / gazetteer: search OpenStreetMap (Nominatim) for a place, business, street or landmark name. Returns coordinates and type.",
      input_schema: { type: "object", properties: { query: { type: "string" }, country_code: { type: "string" }, limit: { type: "integer" } }, required: ["query"] } },
    { name: "osm_reverse", description: "What is at these coordinates (address, district, city).",
      input_schema: { type: "object", properties: { lat: { type: "number" }, lon: { type: "number" } }, required: ["lat", "lon"] } },
    { name: "overpass", description: "osm.py: run an Overpass QL query to test a hypothesis (e.g. does a street with this name cross a river near X; churches within 500 m of a point). Keep queries small: a bbox or around: filter, out center 50.",
      input_schema: { type: "object", properties: { query: { type: "string" } }, required: ["query"] } },
    { name: "sun", description: "sun.py. mode=position {lat, lon, time (ISO with timezone)} -> sun azimuth/elevation, shadow bearing and length; mode=noon_latitude {date, shadow_ratio (shadow length / object height at local noon)} -> latitudes that fit.",
      input_schema: { type: "object", properties: { mode: { type: "string", enum: ["position", "noon_latitude"] }, lat: { type: "number" }, lon: { type: "number" }, time: { type: "string" }, date: { type: "string" }, shadow_ratio: { type: "number" } }, required: ["mode"] } },
    { name: "distance", description: "geo.py: great-circle distance in km between two points.",
      input_schema: { type: "object", properties: { a: { type: "array", items: { type: "number" } }, b: { type: "array", items: { type: "number" } } }, required: ["a", "b"] } },
  ];
  if (SERPAPI_KEY) t.push({ name: "google_lens", description: "Reverse image search the photo on Google Lens: exact matches (same image elsewhere: source, stock sites, earlier posts, often a place name) and visual matches.",
    input_schema: { type: "object", properties: { type: { type: "string", enum: ["all", "exact_matches", "visual_matches"] } } } });
  if (TINEYE_API_KEY) t.push({ name: "tineye", description: "Reverse image search on TinEye, oldest copies first: finds the original and stock sources.", input_schema: { type: "object", properties: {} } });
  t.push({ name: "submit_result", description: "Submit the final answer, once, at the end.", input_schema: RESULT_SCHEMA, cache_control: { type: "ephemeral" } });
  return t;
}

function system(job) {
  const harness = `
# How you are running (web version of geo-sleuth)

You are the engine of the public web app "Where Was This Taken?" by DrLee.ai, running on Netlify. A member of the public
uploaded one photo. This web version has no Python and no shell; each script in the skill above maps to a tool:

| Skill step | Here |
|---|---|
| intake.py metadata | done in the uploader's browser: ${JSON.stringify(job.exif || {})} |
| intake.py edges/variants | view_image: ${job.images.join(", ")} |
| intake.py / ocr.py OCR | read text yourself from the photo and grid tiles; mark it "read" only when fully legible, otherwise "inferred" |
| intake.py reverse search | ${[SERPAPI_KEY && "google_lens", TINEYE_API_KEY && "tineye"].filter(Boolean).join(" + ") || "not available on this site: list under unverified"} |
| board.py | board tool (same clamping and exclusion rules) |
| clues.py / regions.py | lookup / region_card tools |
| poi.py, gazetteer.py, osm.py | osm_search, osm_reverse, overpass |
| sun.py | sun tool |
| geo.py | distance tool (bearings and sight lines: reason them out and say so) |
| tiles.py, sat_scan.py, gsv.py, baidu_pano.py, match.py, terrain.py, pose.py, evidence.py | NOT available here: never claim satellite, street-view, terrain or pose checks; put them under unverified with what they would test |

Flow: view the photo and crops, follow references/observe.md, log clues on the board, run lookups and reverse search early,
list the whole category of candidates (board add), score evidence, test the top candidates with osm/overpass, run board check, submit.

Rules for this setting:
- You cannot ask the uploader anything. Hard rule 0: if the photo shows a private residence, a minor, or seems aimed at locating
  a specific private person, stop at city level (city-centre coordinates, large radius) and say so in the summary. Ordinary
  vacation and travel photos with people in them are fine to locate to the public place (beach, landmark, resort area).
- Judge authenticity: AI-generated images have no real location (set lat/lon null). Stock-site hits make stock_photo likely.
- Budget about ${Math.round(BUDGET_MS / 60000)} minutes and ${MAX_TURNS} turns. Use several tools per turn when they don't depend on each other.
- Without satellite or street-view checks, road and building level can be at most "medium" unless a read sign or a reverse-search hit names the exact spot.
- steps_run lists only tool calls you actually made. Write summary and reasoning in plain words for a non-expert.
`;
  return [
    { type: "text", text: skillText("SKILL.md") },
    { type: "text", text: harness, cache_control: { type: "ephemeral" } },
  ];
}

async function imageBlock(job, name) {
  if (!job.images.includes(name)) throw new Error("unknown image " + name);
  const buf = await getImage(job.id, name);
  return { type: "image", source: { type: "base64", media_type: "image/jpeg", data: Buffer.from(buf).toString("base64") } };
}

const LABEL = {
  view_image: "Looking closely at the photo", read_reference: "Checking the skill's field guide", lookup: "Looking up a clue in the reference tables",
  region_card: "Opening a country's clue pack", osm_search: "Searching OpenStreetMap", osm_reverse: "Checking what's at a spot on the map",
  overpass: "Testing a hypothesis against the map", sun: "Working out the sun and shadows", distance: "Measuring distances",
  google_lens: "Searching Google Lens for this image", tineye: "Searching TinEye for this image", submit_result: "Writing the final answer",
};
const BOARD_LABEL = { add: "Adding candidate places", clue: "Logging a clue", evidence: "Scoring the evidence", exclude: "Ruling a place out", rank: "Ranking the candidates", check: "Running the final checklist" };

async function runTool(job, name, input) {
  switch (name) {
    case "view_image": return [await imageBlock(job, input.name)];
    case "read_reference": {
      if (input.path === "index") return listSkillFiles().join("\n");
      const txt = skillText(String(input.path || "").replace(/^\.?\//, "").replace(/^skills\/geo-sleuth\//, ""));
      if (txt === undefined) return "no such file; call with path='index' to list them";
      const lines = txt.split("\n").slice(Math.max(0, (input.from_line || 1) - 1)).join("\n");
      return lines.slice(0, Math.min(input.max_chars || 15000, 30000));
    }
    case "lookup": return JSON.stringify(lookup(input.kind, input.value, input.country, input.continent)).slice(0, 12000);
    case "region_card": return regionCard(input.country);
    case "board": return JSON.stringify(boardAction(job.board, input)).slice(0, 12000);
    case "osm_search": return JSON.stringify(await nominatim(input.query, input.country_code, input.limit || 8));
    case "osm_reverse": return JSON.stringify(await reverseGeocode(input.lat, input.lon));
    case "overpass": return JSON.stringify(await overpass(input.query)).slice(0, 12000);
    case "sun": return JSON.stringify(input.mode === "noon_latitude" ? latitudeFromNoonShadow(input.date, input.shadow_ratio) : sunPosition(input.lat, input.lon, input.time));
    case "distance": return `${distanceKm(input.a, input.b).toFixed(3)} km`;
    case "google_lens": {
      const u = new URL("https://serpapi.com/search");
      Object.entries({ engine: "google_lens", url: job.publicImageUrl, type: input.type || "all", hl: "en", api_key: SERPAPI_KEY }).forEach(([k, v]) => u.searchParams.set(k, v));
      const r = await fetch(u);
      if (!r.ok) return `error: Google Lens ${r.status} ${(await r.text()).slice(0, 200)}`;
      const d = await r.json();
      const pick = (arr) => (arr || []).slice(0, 15).map((m) => ({ title: m.title, link: m.link, source: m.source }));
      return JSON.stringify({ exact_matches: pick(d.exact_matches), visual_matches: pick(d.visual_matches), knowledge_graph: d.knowledge_graph || undefined }).slice(0, 12000);
    }
    case "tineye": {
      const fd = new FormData();
      fd.append("image_upload", new Blob([await getImage(job.id, "photo")], { type: "image/jpeg" }), "photo.jpg");
      const r = await fetch("https://api.tineye.com/rest/search/?limit=20&sort=crawl_date&order=asc", { method: "POST", headers: { "X-API-KEY": TINEYE_API_KEY }, body: fd });
      if (!r.ok) return `error: TinEye ${r.status} ${(await r.text()).slice(0, 200)}`;
      const d = await r.json();
      const m = d?.results?.matches || [];
      return JSON.stringify({ total: d?.stats?.total_results ?? m.length, matches: m.slice(0, 20).map((x) => ({ domain: x.domain, page: x.backlinks?.[0]?.backlink, crawl_date: x.backlinks?.[0]?.crawl_date || x.crawl_date })) });
    }
    default: return `error: unknown tool ${name}`;
  }
}

export async function runAgent(job, client = new Anthropic()) {
  const start = Date.now();
  job.board ||= newBoard();
  job.status = "running";
  const log = async (text, kind = "step") => { job.log.push({ t: Math.round((Date.now() - job.created) / 1000), kind, text }); await saveJob(job); };
  await log("Started: running the geo-sleuth method on your photo.");
  const T = tools(job.images);
  const S = system(job);
  const messages = [{ role: "user", content: [
    { type: "text", text: `Find where this photo was taken.\nWhat the uploader said (a hypothesis, not a fact): ${job.context || "nothing"}` },
    await imageBlock(job, "photo"),
  ] }];

  for (let turn = 0; turn < MAX_TURNS + 2; turn++) {
    const over = turn >= MAX_TURNS || Date.now() - start > BUDGET_MS;
    if (over) messages[messages.length - 1].content.push({ type: "text", text: "Budget reached. Call submit_result now at the finest level the evidence supports; list what was not done under unverified." });
    const resp = await client.messages.create({ model: MODEL, max_tokens: 8000, system: S, tools: T, messages, ...(over ? { tool_choice: { type: "tool", name: "submit_result" } } : {}) });
    job.usage = { input: (job.usage?.input || 0) + (resp.usage?.input_tokens || 0), output: (job.usage?.output || 0) + (resp.usage?.output_tokens || 0) };
    messages.push({ role: "assistant", content: resp.content });
    const calls = resp.content.filter((b) => b.type === "tool_use");
    if (!calls.length) { messages.push({ role: "user", content: [{ type: "text", text: "Continue the skill's flow and finish with submit_result." }] }); continue; }

    const done = calls.find((c) => c.name === "submit_result");
    if (done) {
      job.result = done.input;
      job.status = "done";
      await log("Done.", "done");
      return;
    }
    const labels = [...new Set(calls.map((c) => (c.name === "board" ? BOARD_LABEL[c.input?.action] : LABEL[c.name]) || c.name))];
    await log(labels.join(" · "));
    const results = await Promise.all(calls.map(async (c) => {
      try { return { type: "tool_result", tool_use_id: c.id, content: await runTool(job, c.name, c.input || {}) }; }
      catch (e) { return { type: "tool_result", tool_use_id: c.id, content: `error: ${e.message}`, is_error: true }; }
    }));
    messages.push({ role: "user", content: results });
  }
  job.status = "error";
  job.error = "The analysis ran out of steps before finishing. Please try again.";
  await log(job.error, "error");
}
