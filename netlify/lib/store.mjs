import { getStore } from "@netlify/blobs";

// globalThis.__WWTT_STORE lets local tests swap in an in-memory store.
export const store = () => globalThis.__WWTT_STORE || getStore({ name: "wwtt", consistency: "strong" });

export async function getJob(id) {
  if (!/^[A-Za-z0-9_-]{8,40}$/.test(id || "")) return null;
  return store().get(`job/${id}`, { type: "json" });
}
export const saveJob = (job) => store().setJSON(`job/${job.id}`, job);

export async function putImage(id, name, bytes) {
  await store().set(`img/${id}/${name}`, bytes);
}
export async function getImage(id, name) {
  return store().get(`img/${id}/${name}`, { type: "arrayBuffer" });
}

export function json(data, status = 200) {
  return new Response(JSON.stringify(data), { status, headers: { "Content-Type": "application/json", "Cache-Control": "no-store" } });
}

export function clientIp(req, context) {
  return context?.ip || req.headers.get("x-nf-client-connection-ip") || (req.headers.get("x-forwarded-for") || "").split(",")[0].trim() || "unknown";
}
