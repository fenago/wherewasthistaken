// GET /api/img/<token>.jpg — the uploaded photo at an unguessable, short-lived URL so Google Lens can fetch it.
import { store, getImage } from "../lib/store.mjs";

export default async (req, context) => {
  const token = (context.params?.token || "").replace(/\.jpg$/, "");
  const t = await store().get(`tok/${token}`, { type: "json" });
  if (!t || t.exp < Date.now()) return new Response("Not found", { status: 404 });
  const buf = await getImage(t.id, "photo");
  if (!buf) return new Response("Not found", { status: 404 });
  return new Response(buf, { headers: { "Content-Type": "image/jpeg", "Cache-Control": "no-store" } });
};

export const config = { path: "/api/img/:token" };
