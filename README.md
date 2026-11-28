# Where Was This Taken?

Upload a photo, find out where it was taken. A DrLee.ai app. **Runs entirely on Netlify** — no other server.

## How it works
- **Website** (`web/`): the browser does geo-sleuth's intake step — reads the photo's metadata (EXIF/GPS/XMP), makes
  the four zoomed edges, four corners and a 3×3 grid of full-resolution tiles — and uploads them.
- **Netlify Functions** (`netlify/functions/`): `analyze` stores the upload in Netlify Blobs and starts
  `agent-background`, a Background Function (up to 15 minutes) where Claude runs the investigation. `job` reports progress.
- **The skill** (`skill/`): the open-source geo-sleuth skill's SKILL.md, field guides, country clue packs and lookup
  tables (MIT, © Oldcircle). Claude follows SKILL.md as its playbook. Its Python tools are ported to JavaScript in
  `netlify/lib/`: lookups (phone codes, driving side, territories, plates, area codes), the candidate board with its
  scoring and exclusion rules, sun and shadow math, and OpenStreetMap (Nominatim + Overpass).
- **Not on Netlify:** satellite scans, street-view matching, terrain/skyline and ML image matching (they need Python
  and GPUs). Answers list these as "not checked".
- **Optional:** Google Lens (SerpApi) and TinEye reverse image search.

## Setup (Netlify → Site configuration → Environment variables)
| Name | What it does | Default |
|---|---|---|
| ANTHROPIC_API_KEY | Claude API key (required) | – |
| CLAUDE_MODEL | Model id | claude-opus-5-5 |
| SERPAPI_KEY | Turns on automatic Google Lens | off |
| TINEYE_API_KEY | Turns on automatic TinEye | off |
| ACCESS_CODE | Require a code to upload | off |
| PER_IP_PER_HOUR | Photos per visitor per hour | 5 |
| MAX_TURNS / TIME_BUDGET_S | Steps / seconds per photo | 30 / 690 |

After adding or changing a variable, redeploy (Deploys → Trigger deploy). Check `/api/health`.

## Updating the skill
Copy a newer geo-sleuth's `SKILL.md`, `references/`, `regions/` (json + md) and `data/` into `skill/`, then run
`npm run bundle-skill` and commit `netlify/lib/skill-bundle.mjs`.

Credits: geo-sleuth © Oldcircle, MIT (`skill/LICENSE`); map data © OpenStreetMap contributors.
