// GET /api/job?id=... — progress log and result.
import { getJob, json } from "../lib/store.mjs";

export default async (req) => {
  const job = await getJob(new URL(req.url).searchParams.get("id"));
  if (!job) return json({ detail: "That analysis has expired or doesn't exist." }, 404);
  const { status, log, result, error, created } = job;
  return json({ status, log, result, error, elapsed: Math.round((Date.now() - created) / 1000) });
};

export const config = { path: "/api/job" };
