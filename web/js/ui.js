// Toasts and the login dialog.
import { $, esc } from "./util.js";
import { api } from "./api.js";
import { state } from "./state.js";
import { mountLogin } from "./login.js";

const box = $("#toasts");

export function toast(message, { action, href, timeout = 5000 } = {}) {
  if (!box.matches(":popover-open")) box.showPopover?.();
  const el = document.createElement("div");
  el.className = "toast";
  el.innerHTML = `<span>${esc(message)}</span>${href ? `<a href="${esc(href)}" data-link>${esc(action || "Vis")}</a>` : ""}`;
  box.append(el);
  setTimeout(() => {
    el.remove();
    if (!box.children.length) box.hidePopover?.();
  }, timeout);
}

const dlg = $("#login-dialog");

let pending = null; // one shared promise, so concurrent callers never open the dialog twice

/** May this person change settings? (No accounts set up, or logged in as administrator.) */
export const isLoggedIn = () => !state.config?.auth_required || state.config.role === "admin";
/** May this person change data such as deleting a detection? (Administrators and users.) */
export const canWrite = () => !state.config?.auth_required || ["admin", "user"].includes(state.config.role);
const allowed = (level) => (level === "user" ? canWrite() : isLoggedIn());
export const role = () => (state.config?.auth_required ? state.config.role || "" : "admin");

function setRole(r, username) {
  if (state.config) { state.config.role = r; state.config.logged_in = !!r; state.config.username = r ? (username ?? state.config.username) : ""; }
  document.dispatchEvent(new CustomEvent("auth-changed", { detail: { loggedIn: r === "admin", role: r } }));
}

/** Fetch the real login state from the server (never trust a cached value). */
export async function refreshAuth() {
  try {
    const a = await api.get("auth");
    if (state.config) { state.config.auth_required = a.required; state.config.view_required = a.view_required; }
    setRole(a.role || "", a.username || "");
  } catch { /* offline: keep what we know */ }
  return isLoggedIn();
}

/** Resolves true when the change is allowed (level "admin" or "user"), opening the login if needed. */
export function requireLogin(level = "admin") {
  if (allowed(level)) return Promise.resolve(true);
  if (pending) return pending;
  pending = new Promise((resolve) => {
    let ok = false;
    const onClose = () => { pending = null; resolve(ok); };
    dlg.addEventListener("close", onClose, { once: true });
    $("[data-close]", dlg).onclick = () => dlg.close();
    $("#login-title", dlg).textContent = "Log ind";
    mountLogin($("#login-box", dlg), {
      intro: level === "admin" ? "Indstillinger kræver en administrator." : "Log ind med din konto.",
      onDone: (r) => {
        setRole(r.role, r.username);
        if (!allowed(level)) { toast("Den konto må ikke ændre indstillinger."); }
        ok = allowed(level);
        dlg.close();
      },
    });
    if (!dlg.open) dlg.showModal();
  });
  return pending;
}

/**
 * Runs a write call. On 401 the login dialog opens and the call is retried once after a
 * successful login. Returns undefined when the person cancels the login.
 */
export async function withAuth(fn, level = "admin") {
  if (!(await requireLogin(level))) return undefined;
  try {
    return await fn();
  } catch (e) {
    if (e?.status !== 401 && e?.status !== 403) throw e;
    setRole(state.config?.role === "viewer" ? "viewer" : "");
    if (!(await requireLogin(level))) return undefined;
    return await fn();
  }
}

export async function logout() {
  await api.logout();
  // Nothing from a private app may stay in the browser's caches on a shared computer.
  navigator.serviceWorker?.controller?.postMessage({ type: "clear-caches" });
  setRole("");
  if (state.config?.view_required) location.href = "/";
}

document.addEventListener("auth-required", () => {
  if (["admin", "user"].includes(state.config?.role)) setRole("");
});
