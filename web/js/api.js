// Thin fetch wrapper. GET requests are cached by the service worker for offline use.

const TOKEN_KEY = "bn-token";
export function getToken() { try { return sessionStorage.getItem(TOKEN_KEY); } catch { return null; } }
export function setToken(t) {
  try { t ? sessionStorage.setItem(TOKEN_KEY, t) : sessionStorage.removeItem(TOKEN_KEY); } catch { /* storage blocked */ }
}

export class ApiError extends Error {
  constructor(message, status) { super(message); this.status = status; }
}

async function request(method, url, body, headers = {}) {
  const opts = { method, headers: { ...headers }, credentials: "same-origin" };
  // Fallback for places where the cookie is not sent (cross-site iframe in Home Assistant).
  const token = getToken();
  if (token && method !== "GET") opts.headers.Authorization = `Bearer ${token}`;
  if (body !== undefined && !(body instanceof Blob)) {
    opts.headers["Content-Type"] = "application/json";
    opts.body = JSON.stringify(body);
  } else if (body instanceof Blob) {
    opts.body = body;
  }
  const res = await fetch(url, opts);
  if (!res.ok) {
    let msg = `${res.status}`, view = false;
    try { const j = await res.json(); msg = j.error || msg; view = !!j.view_required; } catch { /* not JSON */ }
    if (res.status === 401 && !url.startsWith("/api/login")) {
      document.dispatchEvent(new CustomEvent("auth-required", { detail: { view } }));
    }
    throw new ApiError(msg, res.status);
  }
  if (res.status === 204) return null;
  const type = res.headers.get("Content-Type") || "";
  // Without the backend (e.g. a static preview) API paths return the app's HTML.
  if (url.startsWith("/api/") && !type.includes("json")) throw new ApiError("Serveren svarer ikke", 503);
  const data = type.includes("json") ? await res.json() : await res.text();
  return { data, res };
}

const qs = (params = {}) => {
  const p = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== null && v !== "") p.set(k, v);
  const s = p.toString();
  return s ? `?${s}` : "";
};

export const api = {
  get: async (path, params) => (await request("GET", `/api/${path}${qs(params)}`)).data,
  getWithEtag: async (path) => {
    const { data, res } = await request("GET", `/api/${path}`);
    return { data, etag: res.headers.get("ETag") };
  },
  put: async (path, body, etag) => {
    const r = await request("PUT", `/api/${path}`, body, etag ? { "If-Match": etag } : {});
    return { data: r.data, etag: r.res.headers.get("ETag") };
  },
  /** Login steps and own-account calls: keeps the session token when the answer has one. */
  auth: async (path, body) => {
    const r = await request("POST", `/api/${path}`, body ?? {});
    if (r.data?.token) setToken(r.data.token);
    return r.data;
  },
  logout: async () => {
    try { await request("POST", "/api/logout", {}); } finally { setToken(null); }
  },
  post: async (path, body) => (await request("POST", `/api/${path}`, body ?? {}))?.data,
  upload: async (path, file) => (await request("POST", `/api/${path}`, file, { "Content-Type": "application/octet-stream" })).data,
  del: async (path) => request("DELETE", `/api/${path}`),
};
