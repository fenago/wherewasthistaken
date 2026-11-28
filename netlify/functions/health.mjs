// GET /api/health — what's switched on (no secrets).
import { json } from "../lib/store.mjs";
import { listSkillFiles } from "../lib/skill.mjs";

export default async () => json({
  ok: true,
  claude_key: !!process.env.ANTHROPIC_API_KEY,
  model: process.env.CLAUDE_MODEL || "claude-opus-5-5",
  google_lens: !!process.env.SERPAPI_KEY,
  tineye: !!process.env.TINEYE_API_KEY,
  access_code_required: !!process.env.ACCESS_CODE,
  skill_files: listSkillFiles().length,
});

export const config = { path: "/api/health" };
