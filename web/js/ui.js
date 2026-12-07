// Toasts and the login dialog.
import { $, esc } from "./util.js";
import { api } from "./api.js";
import { state } from "./state.js";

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
const form = $("#login-form");
const submitBtn = $(".primary", form);

let pending = null; // one shared promise, so concurrent callers never open the dialog twice

export const isLoggedIn = () => !state.config?.auth_required || !!state.config.logged_in;

function setLoggedIn(v) {
  if (state.config) state.config.logged_in = v;
  document.dispatchEvent(new CustomEvent("auth-changed", { detail: { loggedIn: v } }));
}

/** Fetch the real login state from the server (never trust a cached value). */
export async function refreshAuth() {
  try {
    const a = await api.get("auth");
    if (state.config) state.config.auth_required = a.required;
    setLoggedIn(a.logged_in);
  } catch { /* offline: keep what we know */ }
  return isLoggedIn();
}

/** Resolves true when changes are allowed (no password set, or logged in now). */
export function requireLogin() {
  if (isLoggedIn()) return Promise.resolve(true);
  if (pending) return pending;
  pending = new Promise((resolve) => {
    $(".error", form).textContent = "";
    form.reset();
    submitBtn.disabled = false;
    submitBtn.textContent = "Log ind";
    let ok = false;
    const onClose = () => { pending = null; resolve(ok); };
    dlg.addEventListener("close", onClose, { once: true });
    $("[data-close]", form).onclick = () => dlg.close();
    form.onsubmit = async (e) => {
      e.preventDefault();
      submitBtn.disabled = true;
      submitBtn.textContent = "Logger ind…";
      $(".error", form).textContent = "";
      try {
        await api.login(form.password.value);
        ok = true;
        setLoggedIn(true);
        dlg.close();
      } catch (err) {
        $(".error", form).textContent = err.message;
        submitBtn.disabled = false;
        submitBtn.textContent = "Log ind";
        form.password.select();
      }
    };
    if (!dlg.open) dlg.showModal();
    form.password.focus();
  });
  return pending;
}

/**
 * Runs a write call. On 401 the login dialog opens and the call is retried once after a
 * successful login. Returns undefined when the person cancels the login.
 */
export async function withAuth(fn) {
  if (!(await requireLogin())) return undefined;
  try {
    return await fn();
  } catch (e) {
    if (e?.status !== 401) throw e;
    setLoggedIn(false);
    if (!(await requireLogin())) return undefined;
    return await fn();
  }
}

export async function logout() {
  await api.logout();
  setLoggedIn(false);
}

document.addEventListener("auth-required", () => { if (state.config?.logged_in) setLoggedIn(false); });
