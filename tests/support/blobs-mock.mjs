// In-memory stand-in for @netlify/blobs used by the test build (supports etags + conditional writes).
const data = new Map(); let n = 0;
export const __reset = () => data.clear();
const put = (k, v, o = {}) => {
  if (o.onlyIfNew && data.has(k)) return { modified: false };
  if (o.onlyIfMatch && data.get(k)?.etag !== o.onlyIfMatch) return { modified: false };
  data.set(k, { v, etag: "e" + ++n }); return { modified: true, etag: "e" + n };
};
const read = (v, t) => (t === "json" ? JSON.parse(v) : t === "arrayBuffer" ? new TextEncoder().encode(v).buffer : v);
export const getStore = () => ({
  get: async (k, o) => (data.has(k) ? read(data.get(k).v, o?.type) : null),
  getWithMetadata: async (k, o) => (data.has(k) ? { data: read(data.get(k).v, o?.type), etag: data.get(k).etag, metadata: {} } : null),
  setJSON: async (k, v, o) => put(k, JSON.stringify(v), o),
  set: async (k, v, o) => put(k, typeof v === "string" ? v : String(v), o),
  delete: async (k) => { data.delete(k); },
  list: async (o = {}) => ({ blobs: [...data.keys()].filter((k) => k.startsWith(o.prefix || "")).map((key) => ({ key, etag: data.get(key).etag })) }),
});
