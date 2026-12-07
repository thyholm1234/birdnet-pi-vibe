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

/** Resolves true when changes are allowed (no password set, or logged in now). */
export function requireLogin() {
  if (!state.config?.auth_required || state.config.logged_in) return Promise.resolve(true);
  return new Promise((resolve) => {
    $(".error", form).textContent = "";
    form.reset();
    dlg.showModal();
    const done = (ok) => { dlg.removeEventListener("close", onClose); resolve(ok); };
    const onClose = () => done(false);
    dlg.addEventListener("close", onClose);
    $("[data-close]", form).onclick = () => dlg.close();
    form.onsubmit = async (e) => {
      e.preventDefault();
      try {
        await api.post("login", { password: form.password.value });
        state.config.logged_in = true;
        dlg.removeEventListener("close", onClose);
        dlg.close();
        resolve(true);
      } catch (err) {
        $(".error", form).textContent = err.message;
      }
    };
  });
}

document.addEventListener("auth-required", () => { if (state.config) state.config.logged_in = false; });
