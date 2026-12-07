// The login form (username + password, then a second factor when the account has one) and the
// WebAuthn helpers. Used by the full-page login and by the login dialog.
import { api } from "./api.js";
import { $, esc } from "./util.js";

/* ------------------------------------------------------------- WebAuthn -- */

const dec = (s) => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0)).buffer;
const enc = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

export const passkeysSupported = () => !!window.PublicKeyCredential && !!navigator.credentials;

/** Ask the browser/authenticator to sign a challenge; returns the JSON the server expects. */
async function assertion(options) {
  const o = options.publicKey;
  o.challenge = dec(o.challenge);
  (o.allowCredentials || []).forEach((c) => { c.id = dec(c.id); });
  const c = await navigator.credentials.get({ publicKey: o });
  return {
    id: c.id, rawId: enc(c.rawId), type: c.type, authenticatorAttachment: c.authenticatorAttachment,
    response: {
      authenticatorData: enc(c.response.authenticatorData), clientDataJSON: enc(c.response.clientDataJSON),
      signature: enc(c.response.signature), userHandle: c.response.userHandle ? enc(c.response.userHandle) : undefined,
    },
    clientExtensionResults: c.getClientExtensionResults?.() || {},
  };
}

/** Create a new passkey; returns the JSON the server expects. */
export async function createPasskey(options) {
  const o = options.publicKey;
  o.challenge = dec(o.challenge);
  o.user.id = dec(o.user.id);
  (o.excludeCredentials || []).forEach((c) => { c.id = dec(c.id); });
  const c = await navigator.credentials.create({ publicKey: o });
  return {
    id: c.id, rawId: enc(c.rawId), type: c.type, authenticatorAttachment: c.authenticatorAttachment,
    response: {
      attestationObject: enc(c.response.attestationObject), clientDataJSON: enc(c.response.clientDataJSON),
      transports: c.response.getTransports?.() || [],
    },
    clientExtensionResults: c.getClientExtensionResults?.() || {},
  };
}

/** A passkey ceremony against the server: begin, ask the authenticator, finish. */
async function passkeyLogin(ticket) {
  const begin = await api.auth("login/passkey/begin", { ticket });
  let proof;
  try { proof = await assertion(begin.options); }
  catch (e) { throw new Error(e.name === "NotAllowedError" ? "Passkey blev afbrudt" : e.message); }
  return api.auth(`login/passkey/finish?id=${encodeURIComponent(begin.id)}`, proof);
}

/* ----------------------------------------------------------- the form -- */

const METHOD_TEXT = {
  totp: "Skriv koden fra din godkendelses-app (6 cifre) eller en genoprettelseskode.",
  recovery: "Skriv en genoprettelseskode.",
};

/**
 * Renders the login into `box` and calls onDone(result) after a successful login.
 * `intro` is the line under the heading.
 */
export function mountLogin(box, { intro = "", onDone }) {
  let ticket = null;

  const busy = (btn, on, text) => { if (btn) { btn.disabled = on; if (text) btn.textContent = text; } };

  function stepPassword() {
    ticket = null;
    box.innerHTML = `<form class="stack" id="lf-pw">
      ${intro ? `<p class="muted">${esc(intro)}</p>` : ""}
      <label class="field"><span>Brugernavn</span><input name="username" autocomplete="username webauthn" autocapitalize="none" spellcheck="false" required autofocus></label>
      <label class="field"><span>Adgangskode</span><input type="password" name="password" autocomplete="current-password" required></label>
      <p class="error" role="alert"></p>
      <button class="btn primary">Log ind</button>
      ${passkeysSupported() ? `<button class="btn" type="button" id="lf-passkey">Log ind med passkey</button>` : ""}
    </form>`;
    const form = $("#lf-pw", box);
    const err = (m) => { $(".error", form).textContent = m; };
    form.addEventListener("submit", async (e) => {
      e.preventDefault();
      const btn = $(".primary", form);
      busy(btn, true, "Logger ind…"); err("");
      try {
        const r = await api.auth("login", { username: form.username.value.trim(), password: form.password.value });
        if (r.need_2fa) { ticket = r.ticket; stepSecond(r.methods); } else onDone(r);
      } catch (e2) {
        err(e2.message); busy(btn, false, "Log ind"); form.password.select();
      }
    });
    $("#lf-passkey", form)?.addEventListener("click", async (e) => {
      err(""); busy(e.target, true);
      try { onDone(await passkeyLogin(null)); }
      catch (e2) { err(e2.message); busy(e.target, false); }
    });
  }

  function stepSecond(methods) {
    const hasPasskey = methods.includes("passkey") && passkeysSupported();
    const hasCode = methods.includes("totp") || methods.includes("recovery");
    box.innerHTML = `<form class="stack" id="lf-2fa">
      <p class="muted">Bekræft, at det er dig.</p>
      ${hasPasskey ? `<button class="btn primary" type="button" id="lf-key">Brug passkey</button>` : ""}
      ${hasCode ? `<label class="field"><span>Kode</span>
        <input name="code" inputmode="text" autocomplete="one-time-code" autocapitalize="none" spellcheck="false" ${hasPasskey ? "" : "required autofocus"}>
        <small>${esc(methods.includes("totp") ? METHOD_TEXT.totp : METHOD_TEXT.recovery)}</small></label>
      <button class="btn ${hasPasskey ? "" : "primary"}" id="lf-go">Bekræft</button>` : ""}
      <p class="error" role="alert"></p>
      <button class="btn ghost" type="button" id="lf-back">Tilbage</button>
    </form>`;
    const form = $("#lf-2fa", box);
    const err = (m) => { $(".error", form).textContent = m; };
    $("#lf-back", form).addEventListener("click", stepPassword);
    $("#lf-key", form)?.addEventListener("click", async (e) => {
      err(""); busy(e.target, true);
      try { onDone(await passkeyLogin(ticket)); }
      catch (e2) { err(e2.message); busy(e.target, false); }
    });
    form.addEventListener("submit", async (e) => {
      e.preventDefault();
      if (!form.code?.value.trim()) return;
      const btn = $("#lf-go", form);
      busy(btn, true); err("");
      try { onDone(await api.auth("login/2fa", { ticket, code: form.code.value })); }
      catch (e2) {
        err(e2.message); busy(btn, false);
        if (e2.status === 401 && /udløbet/.test(e2.message)) stepPassword(); else form.code.select();
      }
    });
    if (hasPasskey) $("#lf-key", form).focus();
  }

  stepPassword();
}
