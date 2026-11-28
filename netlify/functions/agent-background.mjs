// Background function (up to 15 minutes): runs the investigation for one queued job.
import { getJob, saveJob, store } from "../lib/store.mjs";
import { runAgent } from "../lib/agent.mjs";

export default async (req) => {
  const { id } = await req.json().catch(() => ({}));
  const job = await getJob(id);
  if (!job || job.status !== "queued") return;
  job.status = "running";
  await saveJob(job);
  try {
    await runAgent(job);
  } catch (e) {
    const m = String(e?.message || e);
    job.status = "error";
    job.error = /credit|billing/i.test(m) ? "The site's AI account is out of credit. Please try again later."
      : /overloaded|529|rate/i.test(m) ? "The AI is busy right now. Please try again in a minute."
      : "Something went wrong while analysing the photo. Please try again.";
    job.log.push({ t: Math.round((Date.now() - job.created) / 1000), kind: "error", text: job.error });
    console.error(`[job ${id}]`, e);
    await saveJob(job);
  } finally {
    await store().delete(`tok/${job.token}`); // the public photo link for Google Lens stops working
  }
};
