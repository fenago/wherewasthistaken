# Where Was This Taken?

Upload a photo, find out where it was taken. A DrLee.ai app.

The server runs the real open-source **geo-sleuth** skill (github.com/Oldcircle/geo-sleuth): its scripts read the
photo's metadata and text, make zoomed crops, run reverse image searches, look up plates, phone codes and driving
side, keep a candidate board, query OpenStreetMap, elevation and street view, and draw an evidence image. Claude
(via the API) reads geo-sleuth's SKILL.md as its playbook, decides which scripts to run, looks at the outputs and
writes the answer. Optional automatic Google Lens (SerpApi) and TinEye searches also flag stock and AI-generated images.

## Layout
- `server/app.py` – web API (upload, job progress, evidence files) and serves the website
- `server/agent.py` – the Claude agent that runs the geo-sleuth scripts (whitelisted, no shell)
- `web/` – the website (static; works on Netlify or from the server)
- `Dockerfile` – everything in one container, geo-sleuth pinned to a tested commit
- `render.yaml` – one-click Render deploy · `netlify.toml` – Netlify front end that proxies `/api` to Render

## Deploy
1. **Render** → New → Blueprint → this repo. Plan: Standard (2 GB). Paste `ANTHROPIC_API_KEY`.
   After the first deploy, set `PUBLIC_BASE_URL` to the service's URL (e.g. `https://wherewasthistaken.onrender.com`).
   Optional: `SERPAPI_KEY` (Google Lens), `TINEYE_API_KEY` (TinEye), `ACCESS_CODE` (private beta).
   Check `https://<your-service>.onrender.com/api/health`.
2. **Netlify** → Add new site → import this repo (publish folder `web`, no build command).
   If your Render URL differs, edit the address in `netlify.toml`.

The Render URL alone is also a complete site; Netlify just gives it a nicer front door and custom domain.

## Settings (environment variables)
| Name | What it does | Default |
|---|---|---|
| ANTHROPIC_API_KEY | Claude API key (required) | – |
| CLAUDE_MODEL | Model id | claude-opus-5-5 |
| PUBLIC_BASE_URL | This server's https URL (Google Lens fetches the photo from it) | – |
| SERPAPI_KEY / TINEYE_API_KEY | Turn on automatic Google Lens / TinEye | off |
| ACCESS_CODE | Require a code to upload | off |
| PER_IP_PER_HOUR | Photos per visitor per hour | 5 |
| MAX_PARALLEL | Photos analysed at once | 2 |
| MAX_TURNS / TIME_BUDGET_S | Agent step and time budget per photo | 40 / 720 |
| ENABLE_ML | Allow match.py / sat_scan.py (needs ~2.4 GB model download and 4 GB+ RAM) | 0 |

## Run locally (Mac)
```bash
docker build -t wwtt . && docker run -p 8000:8000 -e ANTHROPIC_API_KEY=sk-... wwtt
# open http://localhost:8000
```

## Privacy
Photos are deleted after 2 hours. Google Lens/TinEye receive a copy only when those keys are set. Following
geo-sleuth's rule 0, the agent stops at city level for private homes, minors or anything aimed at a private person.

Credits: geo-sleuth © Oldcircle, MIT (see THIRD_PARTY_GEO_SLEUTH_LICENSE); map data © OpenStreetMap contributors.
