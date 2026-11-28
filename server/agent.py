"""Claude agent that runs the real geo-sleuth skill on one uploaded photo.

Claude gets geo-sleuth's SKILL.md as its playbook and a small, locked-down tool set:
run one of the skill's scripts, look at an image, read a file, run a reverse image
search, and submit the final answer. Every tool call is logged for the live progress feed.
"""
from __future__ import annotations

import base64
import io
import json
import os
import re
import subprocess
import time
from pathlib import Path

import anthropic
import httpx
from PIL import Image

try:
    import pillow_heif

    pillow_heif.register_heif_opener()
except Exception:  # pragma: no cover
    pass

SKILL_DIR = Path(os.environ.get("GEO_SLEUTH_SKILL_DIR", "/opt/geo-sleuth/skills/geo-sleuth"))
MODEL = os.environ.get("CLAUDE_MODEL", "claude-opus-5-5")
MAX_TURNS = int(os.environ.get("MAX_TURNS", "40"))
TIME_BUDGET_S = int(os.environ.get("TIME_BUDGET_S", "720"))
ENABLE_ML = os.environ.get("ENABLE_ML", "0") == "1"
SERPAPI_KEY = os.environ.get("SERPAPI_KEY", "")
TINEYE_API_KEY = os.environ.get("TINEYE_API_KEY", "")
PUBLIC_BASE_URL = os.environ.get("PUBLIC_BASE_URL", "").rstrip("/")

# Scripts the agent may run. match.py / sat_scan.py pull ~2.4 GB of model weights, so they are opt-in.
ALLOWED_SCRIPTS = [
    "intake", "board", "clues", "regions", "exif", "ocr", "imgprep", "revimg", "geo", "sun",
    "osm", "poi", "gazetteer", "tiles", "terrain", "gsv", "baidu_pano", "pose", "evidence", "doctor",
]
if ENABLE_ML:
    ALLOWED_SCRIPTS += ["match", "sat_scan"]

FRIENDLY = {
    "intake": "Reading the photo: metadata, zoomed edges, text and reverse image search",
    "board": "Updating the candidate board",
    "clues": "Looking up a clue in the reference tables",
    "regions": "Checking a country's clue pack",
    "ocr": "Reading text in the photo",
    "imgprep": "Zooming in on details",
    "revimg": "Running a reverse image search",
    "geo": "Doing the geometry",
    "sun": "Working out the sun and shadows",
    "osm": "Checking OpenStreetMap",
    "poi": "Looking up a named place",
    "gazetteer": "Listing the areas to consider",
    "tiles": "Pulling satellite imagery",
    "terrain": "Checking elevation and skylines",
    "gsv": "Checking street view",
    "baidu_pano": "Checking street view",
    "pose": "Solving the camera position",
    "evidence": "Drawing the evidence image",
    "match": "Matching against street view",
    "sat_scan": "Scanning satellite imagery",
    "exif": "Reading photo metadata",
    "doctor": "Checking the toolkit",
}

RESULT_SCHEMA = {
    "type": "object",
    "properties": {
        "place": {"type": "string", "description": "Short place name at the finest level you trust"},
        "country": {"type": "string"},
        "summary": {"type": "string", "description": "2-3 plain sentences for a member of the public: where, how sure, and the clues that clinch it"},
        "lat": {"type": ["number", "null"]},
        "lon": {"type": ["number", "null"]},
        "radius_km": {"type": ["number", "null"]},
        "heading_deg": {"type": ["number", "null"], "description": "Camera heading if known"},
        "confidence": {
            "type": "object",
            "properties": {k: {"type": "string", "enum": ["high", "medium", "low", "none"]}
                           for k in ["country", "region", "city", "area", "road", "building"]},
        },
        "clues": {"type": "array", "items": {"type": "object", "properties": {
            "clue": {"type": "string"}, "points_to": {"type": "string"},
            "status": {"type": "string", "enum": ["read", "observed", "inferred", "computed"]}}}},
        "alternatives": {"type": "array", "items": {"type": "object", "properties": {
            "place": {"type": "string"}, "why": {"type": "string"}, "test": {"type": "string"}}}},
        "authenticity": {"type": "object", "properties": {
            "ai_generated": {"type": "string", "enum": ["likely", "possible", "unlikely"]},
            "stock_photo": {"type": "string", "enum": ["likely", "possible", "unlikely"]},
            "source": {"type": "string", "description": "Earliest/original source page found, or empty"},
            "source_url": {"type": "string"},
            "signals": {"type": "array", "items": {"type": "string"}}}},
        "steps_run": {"type": "array", "items": {"type": "string"}, "description": "Commands actually run, in order, with the file each produced"},
        "unverified": {"type": "array", "items": {"type": "string"}, "description": "Checks skipped or blocked, and why"},
        "next_steps": {"type": "array", "items": {"type": "string"}},
        "evidence_image": {"type": ["string", "null"], "description": "Path, relative to the job folder, of evidence.jpg or the best supporting image"},
        "reasoning": {"type": "string"},
    },
    "required": ["place", "summary", "confidence", "clues", "authenticity", "steps_run", "reasoning"],
}


def _tools() -> list[dict]:
    tools = [
        {
            "name": "run_script",
            "description": (
                "Run one geo-sleuth script, exactly as SKILL.md's `uv run ${CLAUDE_SKILL_DIR}/scripts/<script>.py <args>`. "
                "The working directory is this job's folder (the photo is there). Pass arguments as a list, no shell syntax. "
                "Returns exit code and the last part of stdout/stderr."
            ),
            "input_schema": {"type": "object", "properties": {
                "script": {"type": "string", "enum": ALLOWED_SCRIPTS},
                "args": {"type": "array", "items": {"type": "string"}},
                "timeout_s": {"type": "integer", "description": "Default 240, max 600 (use 600 for intake)"}},
                "required": ["script", "args"]},
        },
        {
            "name": "view_image",
            "description": "Look at an image in the job folder (the photo, edges/*.jpg crops, rev/ screenshots, contact sheets, evidence images).",
            "input_schema": {"type": "object", "properties": {"path": {"type": "string"}}, "required": ["path"]},
        },
        {
            "name": "read_file",
            "description": "Read a text file: a job-folder output (intake.md, *.json) or a skill reference such as references/observe.md or regions/us/... (paths starting with references/, regions/ or data/ are read from the skill).",
            "input_schema": {"type": "object", "properties": {"path": {"type": "string"}, "max_chars": {"type": "integer"}}, "required": ["path"]},
        },
        {
            "name": "list_files",
            "description": "List files in the job folder (or a subfolder of it).",
            "input_schema": {"type": "object", "properties": {"path": {"type": "string"}}},
        },
    ]
    if SERPAPI_KEY and PUBLIC_BASE_URL:
        tools.append({
            "name": "google_lens",
            "description": "Reverse image search the uploaded photo on Google Lens. Returns exact matches (same image elsewhere: reveals source, stock sites, earlier posts) and visual matches.",
            "input_schema": {"type": "object", "properties": {"type": {"type": "string", "enum": ["all", "exact_matches", "visual_matches"]}}},
        })
    if TINEYE_API_KEY:
        tools.append({
            "name": "tineye",
            "description": "Reverse image search the uploaded photo on TinEye. Good at finding the original, oldest copy and stock-photo sources.",
            "input_schema": {"type": "object", "properties": {}},
        })
    tools.append({
        "name": "submit_result",
        "description": "Submit the final answer. Call exactly once, at the end. Follow SKILL.md's output rules: no fabricated verification.",
        "input_schema": RESULT_SCHEMA,
    })
    tools[-1]["cache_control"] = {"type": "ephemeral"}
    return tools


def _system(photo_name: str) -> list[dict]:
    skill = (SKILL_DIR / "SKILL.md").read_text(encoding="utf-8")
    skill = skill.replace("${CLAUDE_SKILL_DIR}", str(SKILL_DIR))
    extra = []
    if SERPAPI_KEY and PUBLIC_BASE_URL:
        extra.append("google_lens")
    if TINEYE_API_KEY:
        extra.append("tineye")
    harness = f"""
# How you are running

You are the engine of the public web app "Where Was This Taken?" by DrLee.ai. A member of the public uploaded one photo,
saved in your job folder as `{photo_name}`. You run the geo-sleuth skill below for real, using tools instead of a shell:

- `run_script` = `uv run ${{CLAUDE_SKILL_DIR}}/scripts/<script>.py <args>` in the job folder. Start with
  run_script(script="intake", args=["{photo_name}", "--out-dir", "intake/"], timeout_s=600), then
  run_script(script="board", args=["init", "--photo", "{photo_name}"]), then read intake/intake.md and view the crops.
- `view_image` to look at the photo, crops, screenshots and contact sheets. `read_file` for intake.md and the skill's references/.
- Extra reverse image search available: {", ".join(extra) if extra else "none (only intake.py's built-in engines)"}. Use it early: an exact match
  often names the place outright, and it tells you whether this is a stock photo or a known image.
- Scripts that need model weights (match, sat_scan) are {"available" if ENABLE_ML else "NOT installed on this server"}.
- Some services may be unreachable; per the skill, a failed service blocks only that route. Record it under `unverified`.

Rules for this setting:
- You cannot ask the user questions. Hard rule 0: if the photo shows a private residence, a minor, or looks aimed at locating a
  specific private person, stop at city level (coordinates = city centre, large radius) and say so in the summary.
- Also judge authenticity: AI-generated images (warped text, impossible geometry, melted details) have no real location; say so and
  set lat/lon to null. Use reverse-search hits on stock sites (Shutterstock, Getty, iStock, Adobe Stock, Alamy...) for stock_photo.
- Time budget about {TIME_BUDGET_S // 60} minutes and {MAX_TURNS} tool turns. Stop at the finest level the evidence supports.
- Finish by calling submit_result exactly once. `steps_run` must list only commands you actually ran. Write for a non-expert:
  plain words in summary and reasoning. If evidence.py produced an image, put its path in evidence_image.
"""
    return [
        {"type": "text", "text": skill},
        {"type": "text", "text": harness, "cache_control": {"type": "ephemeral"}},
    ]


class Job:
    """Holds state the web server polls."""

    def __init__(self, job_id: str, folder: Path, photo_name: str, context: str, image_url: str | None):
        self.id = job_id
        self.folder = folder
        self.photo_name = photo_name
        self.context = context
        self.image_url = image_url
        self.status = "queued"
        self.log: list[dict] = []
        self.result: dict | None = None
        self.error: str | None = None
        self.created = time.time()
        self.usage = {"input_tokens": 0, "output_tokens": 0}

    def add(self, text: str, kind: str = "step"):
        self.log.append({"t": round(time.time() - self.created, 1), "kind": kind, "text": text})


def _safe(job: Job, rel: str, allow_skill: bool = False) -> Path:
    rel = (rel or ".").strip()
    if allow_skill and re.match(r"^(references|regions|data)/", rel):
        base = SKILL_DIR
    else:
        base = job.folder
    p = (base / rel).resolve()
    if not str(p).startswith(str(base.resolve())):
        raise ValueError("path is outside the allowed folder")
    return p


def _image_block(path: Path) -> dict:
    im = Image.open(path)
    im = im.convert("RGB")
    im.thumbnail((1568, 1568))
    buf = io.BytesIO()
    im.save(buf, "JPEG", quality=88)
    return {"type": "image", "source": {"type": "base64", "media_type": "image/jpeg",
                                        "data": base64.b64encode(buf.getvalue()).decode()}}


def _run_script(job: Job, script: str, args: list[str], timeout_s: int | None) -> str:
    if script not in ALLOWED_SCRIPTS:
        return f"error: script {script!r} is not available on this server"
    for a in args:
        if a.startswith("/") and not a.startswith(str(SKILL_DIR)):
            return "error: absolute paths outside the skill folder are not allowed; use paths relative to the job folder"
        if ".." in Path(a).parts:
            return "error: '..' in paths is not allowed"
    t = max(10, min(int(timeout_s or 240), 600))
    cmd = ["uv", "run", "--quiet", str(SKILL_DIR / "scripts" / f"{script}.py"), *args]
    env = {**os.environ, "CLAUDE_SKILL_DIR": str(SKILL_DIR)}
    env.pop("ANTHROPIC_API_KEY", None)
    env.pop("SERPAPI_KEY", None)
    env.pop("TINEYE_API_KEY", None)
    try:
        p = subprocess.run(cmd, cwd=job.folder, capture_output=True, text=True, timeout=t, env=env)
        out = (p.stdout or "") + (("\n[stderr]\n" + p.stderr) if p.stderr.strip() else "")
        out = out[-12000:]
        return f"exit {p.returncode}\n{out}"
    except subprocess.TimeoutExpired as e:
        partial = ((e.stdout or b"").decode(errors="ignore") if isinstance(e.stdout, bytes) else (e.stdout or ""))[-4000:]
        return f"timed out after {t}s (the step did not finish; its report may be missing)\n{partial}"


def _google_lens(job: Job, kind: str | None) -> str:
    params = {"engine": "google_lens", "url": job.image_url, "type": kind or "all", "api_key": SERPAPI_KEY, "hl": "en"}
    r = httpx.get("https://serpapi.com/search", params=params, timeout=60)
    if r.status_code != 200:
        return f"error: Google Lens search failed ({r.status_code}) {r.text[:300]}"
    d = r.json()
    out = {}
    for key in ("exact_matches", "visual_matches"):
        out[key] = [{k: m.get(k) for k in ("title", "link", "source")} for m in (d.get(key) or [])[:15]]
    if d.get("knowledge_graph"):
        out["knowledge_graph"] = d["knowledge_graph"]
    (job.folder / "google_lens.json").write_text(json.dumps(d, ensure_ascii=False, indent=1))
    return json.dumps(out, ensure_ascii=False)[:12000]


def _tineye(job: Job) -> str:
    with open(job.folder / job.photo_name, "rb") as fh:
        r = httpx.post("https://api.tineye.com/rest/search/", headers={"X-API-KEY": TINEYE_API_KEY},
                       files={"image_upload": (job.photo_name, fh)}, params={"limit": 20, "sort": "crawl_date", "order": "asc"},
                       timeout=90)
    if r.status_code != 200:
        return f"error: TinEye search failed ({r.status_code}) {r.text[:300]}"
    d = r.json()
    (job.folder / "tineye.json").write_text(json.dumps(d, ensure_ascii=False, indent=1))
    matches = (d.get("results") or {}).get("matches") or []
    slim = []
    for m in matches[:20]:
        bl = (m.get("backlinks") or [{}])[0]
        slim.append({"domain": m.get("domain"), "page": bl.get("backlink"), "image_url": m.get("image_url") or bl.get("url"),
                     "crawl_date": bl.get("crawl_date") or m.get("crawl_date")})
    return json.dumps({"total": (d.get("stats") or {}).get("total_results", len(matches)), "matches": slim}, ensure_ascii=False)


def _label(name: str, inp: dict) -> str:
    if name == "run_script":
        s = inp.get("script", "")
        a = inp.get("args") or []
        if s == "board" and a:
            return {"init": "Setting up the candidate board", "clue": "Logging a clue", "evidence": "Scoring the evidence",
                    "rank": "Ranking the candidate places", "next": "Deciding the next test", "check": "Running the final checklist",
                    "report": "Writing up the result", "exclude": "Ruling a place out", "apply": "Applying a lookup clue",
                    "children": "Listing every area to consider", "add": "Adding candidate places"}.get(a[0], "Updating the candidate board")
        return FRIENDLY.get(s, f"Running {s}")
    return {"view_image": "Looking closely at an image", "read_file": "Reading notes", "list_files": "Checking outputs",
            "google_lens": "Searching Google Lens for this image", "tineye": "Searching TinEye for this image",
            "submit_result": "Writing the final answer"}.get(name, name)


def run(job: Job) -> None:
    client = anthropic.Anthropic()
    job.status = "running"
    job.add("Started. Running the geo-sleuth skill on your photo.")
    start = time.time()
    tools = _tools()
    system = _system(job.photo_name)
    first = [
        {"type": "text", "text": f"Find where this photo was taken. File: {job.photo_name}.\n"
                                 f"What the uploader said (a hypothesis, not a fact): {job.context or 'nothing'}"},
        _image_block(job.folder / job.photo_name),
    ]
    messages: list[dict] = [{"role": "user", "content": first}]

    for turn in range(MAX_TURNS + 3):
        over = turn >= MAX_TURNS or time.time() - start > TIME_BUDGET_S
        kwargs = {}
        if over:
            kwargs["tool_choice"] = {"type": "tool", "name": "submit_result"}
            messages[-1]["content"].append({"type": "text", "text": "Budget reached. Call submit_result now with the finest level your evidence supports; list everything not done under unverified."})
        resp = client.messages.create(model=MODEL, max_tokens=8000, system=system, tools=tools, messages=messages, **kwargs)
        job.usage["input_tokens"] += getattr(resp.usage, "input_tokens", 0) or 0
        job.usage["output_tokens"] += getattr(resp.usage, "output_tokens", 0) or 0
        messages.append({"role": "assistant", "content": [b.model_dump(exclude_none=True) for b in resp.content]})

        calls = [b for b in resp.content if b.type == "tool_use"]
        if not calls:
            messages.append({"role": "user", "content": [{"type": "text", "text": "Continue with the skill's flow, and finish by calling submit_result."}]})
            continue

        results = []
        for c in calls:
            inp = c.input or {}
            job.add(_label(c.name, inp))
            try:
                if c.name == "submit_result":
                    job.result = inp
                    job.status = "done"
                    job.add("Done.", "done")
                    return
                if c.name == "run_script":
                    content = _run_script(job, inp.get("script", ""), [str(a) for a in inp.get("args") or []], inp.get("timeout_s"))
                elif c.name == "view_image":
                    content = [_image_block(_safe(job, inp["path"]))]
                elif c.name == "read_file":
                    p = _safe(job, inp["path"], allow_skill=True)
                    content = p.read_text(encoding="utf-8", errors="replace")[: int(inp.get("max_chars") or 20000)]
                elif c.name == "list_files":
                    p = _safe(job, inp.get("path") or ".")
                    content = "\n".join(sorted(str(f.relative_to(job.folder)) for f in p.rglob("*") if f.is_file())[:400]) or "(empty)"
                elif c.name == "google_lens":
                    content = _google_lens(job, inp.get("type"))
                elif c.name == "tineye":
                    content = _tineye(job)
                else:
                    content = f"error: unknown tool {c.name}"
                results.append({"type": "tool_result", "tool_use_id": c.id, "content": content})
            except Exception as e:  # tool errors go back to the model, not the user
                results.append({"type": "tool_result", "tool_use_id": c.id, "content": f"error: {e}", "is_error": True})
        messages.append({"role": "user", "content": results})

    job.status = "error"
    job.error = "The analysis ran out of steps before finishing."
    job.add(job.error, "error")
