// POST /api/analyze — receives the photo + browser-made crops, stores them, and starts the background investigation.
import { randomBytes, timingSafeEqual } from "node:crypto";
import { store, saveJob, putImage, json, clientIp } from "../lib/store.mjs";

const PER_IP_PER_HOUR = +(process.env.PER_IP_PER_HOUR || 5);
const ACCESS_CODE = process.env.ACCESS_CODE || "";
const NAME_OK = /^(photo|edge_(top|bottom|left|right)|corner_(tl|tr|bl|br)|tile_r[0-2]c[0-2])$/;

export default async (req, context) => {
  if (req.method !== "POST") return json({ detail: "POST a photo" }, 405);
  if (!process.env.ANTHROPIC_API_KEY) return json({ detail: "The site isn't set up yet (no Claude API key)." }, 503);
  let body;
  try { body = await req.json(); } catch { return json({ detail: "That upload didn't come through. Please try again." }, 400); }

  if (ACCESS_CODE) {
    const a = Buffer.from(String(body.access_code || "")), b = Buffer.from(ACCESS_CODE);
    if (a.length !== b.length || !timingSafeEqual(a, b)) return json({ detail: "That access code isn't right." }, 403);
  }

  const s = store();
  const ip = clientIp(req, context);
  const now = Date.now();
  const hits = ((await s.get(`rate/${ip}`, { type: "json" })) || []).filter((t) => now - t < 3600e3);
  if (hits.length >= PER_IP_PER_HOUR) return json({ detail: `You've hit the limit of ${PER_IP_PER_HOUR} photos an hour. Please try again later.` }, 429);
  await s.setJSON(`rate/${ip}`, [...hits, now]);

  const images = (body.images || []).filter((im) => NAME_OK.test(im?.name || "") && typeof im.data === "string");
  if (!images.find((im) => im.name === "photo")) return json({ detail: "No photo in the upload." }, 400);

  const id = randomBytes(9).toString("base64url");
  const token = randomBytes(18).toString("base64url");
  for (const im of images) {
    const bytes = Buffer.from(im.data.replace(/^data:image\/\w+;base64,/, ""), "base64");
    if (bytes[0] !== 0xff || bytes[1] !== 0xd8) return json({ detail: "The photo couldn't be read. Please try a JPG or PNG." }, 415);
    await putImage(id, im.name, bytes);
  }
  await s.setJSON(`tok/${token}`, { id, exp: now + 3600e3 });

  const origin = new URL(req.url).origin;
  const job = {
    id, created: now, status: "queued", log: [], result: null, error: null,
    context: String(body.context || "").slice(0, 1000),
    exif: body.exif && typeof body.exif === "object" ? body.exif : {},
    images: images.map((im) => im.name),
    publicImageUrl: `${origin}/api/img/${token}.jpg`, token,
  };
  await saveJob(job);
  await fetch(`${origin}/.netlify/functions/agent-background`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ id }) });
  return json({ job: id });
};

export const config = { path: "/api/analyze" };
