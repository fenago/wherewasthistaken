"""Where Was This Taken? — web server.

POST /api/analyze        upload a photo (multipart: photo, context, access_code) -> {"job": id}
GET  /api/jobs/{id}      progress log + result
GET  /api/jobs/{id}/file?path=evidence.jpg   an output image from the run (evidence, OCR overlay, crops)
GET  /p/{token}          the uploaded photo at an unguessable URL, so Google Lens (SerpApi) can fetch it
GET  /api/health         config check (no secrets)
/                        the website (web/), when served from this same server
"""
from __future__ import annotations

import os
import secrets
import shutil
import threading
import time
from collections import defaultdict, deque
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

from fastapi import FastAPI, File, Form, HTTPException, Request, UploadFile
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse, JSONResponse
from fastapi.staticfiles import StaticFiles
from PIL import Image

import agent

DATA = Path(os.environ.get("DATA_DIR", "/tmp/wwtt"))
DATA.mkdir(parents=True, exist_ok=True)
MAX_MB = int(os.environ.get("MAX_UPLOAD_MB", "20"))
MAX_PARALLEL = int(os.environ.get("MAX_PARALLEL", "2"))
PER_IP_PER_HOUR = int(os.environ.get("PER_IP_PER_HOUR", "5"))
ACCESS_CODE = os.environ.get("ACCESS_CODE", "")
KEEP_HOURS = float(os.environ.get("KEEP_HOURS", "2"))
ALLOWED_ORIGINS = [o.strip() for o in os.environ.get("ALLOWED_ORIGINS", "*").split(",") if o.strip()]
WEB_DIR = Path(__file__).resolve().parent.parent / "web"

app = FastAPI(title="Where Was This Taken?", docs_url=None, redoc_url=None)
app.add_middleware(CORSMiddleware, allow_origins=ALLOWED_ORIGINS, allow_methods=["GET", "POST"], allow_headers=["*"])

pool = ThreadPoolExecutor(max_workers=MAX_PARALLEL)
jobs: dict[str, agent.Job] = {}
tokens: dict[str, str] = {}  # public photo token -> job id
hits: dict[str, deque] = defaultdict(deque)
lock = threading.Lock()


def _client_ip(req: Request) -> str:
    fwd = req.headers.get("x-forwarded-for") or req.headers.get("x-nf-client-connection-ip")
    return (fwd.split(",")[0].strip() if fwd else (req.client.host if req.client else "?"))


def _rate_ok(ip: str) -> bool:
    now = time.time()
    q = hits[ip]
    while q and now - q[0] > 3600:
        q.popleft()
    if len(q) >= PER_IP_PER_HOUR:
        return False
    q.append(now)
    return True


def _cleanup():
    while True:
        time.sleep(600)
        cutoff = time.time() - KEEP_HOURS * 3600
        with lock:
            old = [j for j in jobs.values() if j.created < cutoff and j.status in ("done", "error")]
            for j in old:
                shutil.rmtree(j.folder, ignore_errors=True)
                jobs.pop(j.id, None)
            for t, jid in list(tokens.items()):
                if jid not in jobs:
                    tokens.pop(t, None)


threading.Thread(target=_cleanup, daemon=True).start()


def _work(job: agent.Job):
    try:
        agent.run(job)
    except Exception as e:  # never leak a stack trace to the public
        job.status = "error"
        msg = str(e)
        if "credit" in msg.lower() or "billing" in msg.lower():
            job.error = "The site's AI account is out of credit. Please try again later."
        elif "overloaded" in msg.lower() or "529" in msg or "rate" in msg.lower():
            job.error = "The AI is busy right now. Please try again in a minute."
        else:
            job.error = "Something went wrong while analysing the photo. Please try again."
        job.add(job.error, "error")
        print(f"[job {job.id}] failed: {e!r}", flush=True)
    finally:
        for t, jid in list(tokens.items()):
            if jid == job.id:
                tokens.pop(t, None)


@app.get("/api/health")
def health():
    return {
        "ok": True,
        "model": agent.MODEL,
        "claude_key": bool(os.environ.get("ANTHROPIC_API_KEY")),
        "google_lens": bool(agent.SERPAPI_KEY and agent.PUBLIC_BASE_URL),
        "tineye": bool(agent.TINEYE_API_KEY),
        "ml_scripts": agent.ENABLE_ML,
        "skill_found": (agent.SKILL_DIR / "SKILL.md").exists(),
        "access_code_required": bool(ACCESS_CODE),
        "running": sum(1 for j in jobs.values() if j.status == "running"),
    }


@app.post("/api/analyze")
async def analyze(request: Request, photo: UploadFile = File(...), context: str = Form(""), access_code: str = Form("")):
    if ACCESS_CODE and not secrets.compare_digest(access_code.strip(), ACCESS_CODE):
        raise HTTPException(403, "That access code isn't right.")
    if not _rate_ok(_client_ip(request)):
        raise HTTPException(429, f"You've hit the limit of {PER_IP_PER_HOUR} photos an hour. Please try again later.")
    data = await photo.read()
    if len(data) > MAX_MB * 1024 * 1024:
        raise HTTPException(413, f"That photo is over {MAX_MB} MB.")
    ext = (Path(photo.filename or "photo.jpg").suffix or ".jpg").lower()
    if ext not in {".jpg", ".jpeg", ".png", ".webp", ".heic", ".heif", ".tif", ".tiff", ".bmp", ".gif"}:
        raise HTTPException(415, "Please upload a photo (JPG, PNG, HEIC or WebP).")

    job_id = secrets.token_urlsafe(9)
    folder = DATA / job_id
    folder.mkdir(parents=True)
    name = "photo" + ext
    (folder / name).write_bytes(data)
    try:
        Image.open(folder / name).verify()
    except Exception:
        shutil.rmtree(folder, ignore_errors=True)
        raise HTTPException(415, "That file doesn't open as an image.")

    # JPEG copy at a public, unguessable URL for Google Lens (it needs a URL it can fetch).
    tok = secrets.token_urlsafe(24)
    try:
        im = Image.open(folder / name).convert("RGB")
        im.thumbnail((2000, 2000))
        im.save(folder / "_public.jpg", "JPEG", quality=90)
        tokens[tok] = job_id
        image_url = f"{agent.PUBLIC_BASE_URL}/p/{tok}.jpg" if agent.PUBLIC_BASE_URL else None
    except Exception:
        image_url = None

    job = agent.Job(job_id, folder, name, context.strip()[:1000], image_url)
    with lock:
        jobs[job_id] = job
    waiting = sum(1 for j in jobs.values() if j.status in ("queued", "running")) - 1
    if waiting >= MAX_PARALLEL:
        job.add(f"In line: {waiting - MAX_PARALLEL + 1} photo(s) ahead of yours.", "queue")
    pool.submit(_work, job)
    return {"job": job_id}


@app.get("/api/jobs/{job_id}")
def job_status(job_id: str):
    j = jobs.get(job_id)
    if not j:
        raise HTTPException(404, "That analysis has expired or doesn't exist.")
    return JSONResponse({"status": j.status, "log": j.log, "result": j.result, "error": j.error,
                         "elapsed": round(time.time() - j.created)}, headers={"Cache-Control": "no-store"})


@app.get("/api/jobs/{job_id}/file")
def job_file(job_id: str, path: str):
    j = jobs.get(job_id)
    if not j:
        raise HTTPException(404)
    try:
        p = agent._safe(j, path)
    except ValueError:
        raise HTTPException(400)
    if not p.is_file() or p.suffix.lower() not in {".jpg", ".jpeg", ".png", ".webp"}:
        raise HTTPException(404)
    return FileResponse(p)


@app.get("/p/{token}.jpg")
def public_photo(token: str):
    jid = tokens.get(token)
    j = jobs.get(jid or "")
    if not j or not (j.folder / "_public.jpg").exists():
        raise HTTPException(404)
    return FileResponse(j.folder / "_public.jpg", media_type="image/jpeg")


if WEB_DIR.exists():
    app.mount("/", StaticFiles(directory=WEB_DIR, html=True), name="web")
