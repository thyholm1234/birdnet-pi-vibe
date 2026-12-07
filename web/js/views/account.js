// "Konto" (your own password, TOTP, passkeys and recovery codes) and "Brugere" (administrators
// manage the accounts). Both draw into a container; the markup is plain strings escaped with esc().
import { api } from "../api.js";
import { $, esc, copyText } from "../util.js";
import { toast, logout } from "../ui.js";
import { createPasskey, passkeysSupported } from "../login.js";

const ROLE = { admin: "Administrator", user: "Bruger" };
const fmtDate = (s) => (s ? new Date(s * 1000).toLocaleDateString("da-DK", { day: "numeric", month: "short", year: "numeric" }) : "aldrig");

/** A small dialog that asks for one value; resolves to the text or null when cancelled. */
function ask(title, text, { label = "Adgangskode", type = "password", button = "Fortsæt", autocomplete = "current-password" } = {}) {
  return new Promise((resolve) => {
    const d = document.createElement("dialog");
    d.className = "sheet";
    d.innerHTML = `<form method="dialog" class="stack"><h2>${esc(title)}</h2><p class="muted">${esc(text)}</p>
      <label class="field"><span>${esc(label)}</span><input type="${type}" name="v" autocomplete="${autocomplete}" required></label>
      <div class="row end"><button type="button" class="btn ghost" value="cancel">Annuller</button><button class="btn primary">${esc(button)}</button></div></form>`;
    const f = $("form", d);
    let out = null;
    f.addEventListener("submit", (e) => { e.preventDefault(); out = f.v.value; d.close(); });
    $("[value=cancel]", f).addEventListener("click", () => d.close());
    d.addEventListener("close", () => { d.remove(); resolve(out); });
    document.body.append(d);
    d.showModal();
    f.v.focus();
  });
}

const askPassword = (text) => ask("Bekræft med adgangskode", text);

function codesBox(codes) {
  return `<div class="notice warn stack"><strong>Gem dine genoprettelseskoder nu</strong>
    <p>Hver kode kan bruges én gang, hvis du mister din telefon eller passkey. De vises ikke igen.</p>
    <pre class="codes">${codes.map(esc).join("\n")}</pre>
    <div class="row"><button class="btn small" type="button" data-act="copy-codes" data-codes="${esc(codes.join("\n"))}">Kopiér</button>
    <button class="btn small" type="button" data-act="save-codes" data-codes="${esc(codes.join("\n"))}">Gem som tekstfil</button></div></div>`;
}

function saveText(name, text) {
  const a = document.createElement("a");
  a.href = URL.createObjectURL(new Blob([text + "\n"], { type: "text/plain" }));
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}

/* --------------------------------------------------------------- account -- */

export async function mountAccount(box, { logoutButton = false } = {}) {
  let info;
  try { info = await api.get("account"); }
  catch (e) { box.innerHTML = `<section class="card stack"><p class="muted">${esc(e.status === 401 ? "Log ind med en konto for at se din konto." : e.message)}</p></section>`; return; }

  let notice = ""; // the recovery codes stay visible after the redraw that follows enabling 2FA

  const draw = () => {
    box.innerHTML = `
    <section class="card stack"><h2>${esc(info.username)}</h2>
      <p class="muted">${esc(ROLE[info.role] || info.role)}${info.role === "user" ? " · må se og slette fund, men ikke ændre indstillinger" : ""}</p>
      ${logoutButton ? `<div><button class="btn" type="button" data-act="logout">Log ud</button></div>` : ""}</section>

    <section class="card stack"><h2>Adgangskode</h2>
      <form class="stack" id="pw-form" autocomplete="off">
        <label class="field"><span>Nuværende adgangskode</span><input type="password" name="current" autocomplete="current-password" required></label>
        <label class="field"><span>Ny adgangskode</span><input type="password" name="next" autocomplete="new-password" minlength="8" required><small>Mindst 8 tegn. Andre enheder bliver logget ud.</small></label>
        <label class="field"><span>Gentag ny adgangskode</span><input type="password" name="again" autocomplete="new-password" minlength="8" required></label>
        <p class="error" role="alert"></p>
        <div><button class="btn primary">Skift adgangskode</button></div></form></section>

    <section class="card stack"><h2>Totrinsbekræftelse</h2>
      <p class="muted">Ud over adgangskoden skal du bekræfte login med en godkendelses-app eller en passkey.</p>
      ${notice}
      <div class="stack" id="totp-box"><strong>Godkendelses-app (TOTP) <span class="muted">${info.totp ? "· slået til" : "· slået fra"}</span></strong>
        ${info.totp ? `<div><button class="btn small" type="button" data-act="totp-off">Slå fra</button></div>`
          : `<div><button class="btn small primary" type="button" data-act="totp-on">Slå til</button></div>`}
        <div id="totp-setup"></div></div>

      <div class="stack"><strong>Passkeys <span class="muted">· fingeraftryk, ansigt, PIN eller sikkerhedsnøgle</span></strong>
        ${info.passkeys.length ? `<ul class="plain-list">${info.passkeys.map((k) => `<li class="row between"><span>${esc(k.name)} <span class="muted">· oprettet ${fmtDate(k.created)}, brugt ${fmtDate(k.last_used)}</span></span>
          <button class="btn small danger" type="button" data-act="key-del" data-id="${k.id}">Fjern</button></li>`).join("")}</ul>` : `<p class="muted">Ingen passkeys endnu.</p>`}
        ${passkeysSupported() ? `<form class="row" id="key-form"><input name="name" placeholder="Navn, fx Min telefon" maxlength="40" aria-label="Navn på passkey"><button class="btn small primary">Tilføj passkey</button></form>
          <small class="muted">Passkeys kræver HTTPS (eller localhost).</small>`
          : `<p class="muted">Denne browser understøtter ikke passkeys.</p>`}</div>

      <div class="stack"><strong>Genoprettelseskoder <span class="muted">${info.totp || info.passkeys.length ? `· ${info.recovery_left} ubrugt${info.recovery_left === 1 ? "" : "e"}` : ""}</span></strong>
        ${info.totp || info.passkeys.length ? `<div><button class="btn small" type="button" data-act="recovery-new">Lav nye koder</button></div>
          <small class="muted">Nye koder gør de gamle ugyldige.</small>` : `<p class="muted">Bliver lavet, når du slår totrinsbekræftelse til.</p>`}
        <div id="recovery-out"></div></div>
    </section>`;
  };

  const reload = async (keepNotice) => {
    info = await api.get("account");
    if (!keepNotice) notice = "";
    draw();
  };
  draw();

  box.addEventListener("submit", async (e) => {
    e.preventDefault();
    const f = e.target;
    if (f.id === "pw-form") {
      const err = $(".error", f);
      err.textContent = "";
      if (f.next.value !== f.again.value) { err.textContent = "De to nye adgangskoder er ikke ens."; return; }
      try {
        await api.auth("account/password", { current: f.current.value, new: f.next.value });
        toast("Adgangskoden er skiftet ✓");
        f.reset();
      } catch (e2) { err.textContent = e2.message; }
    } else if (f.id === "key-form") {
      const pw = await askPassword("Bekræft, før du tilføjer en passkey.");
      if (pw === null) return;
      try {
        const begin = await api.auth("account/passkeys/begin", { password: pw });
        const proof = await createPasskey(begin.options);
        const name = f.name.value.trim() || "Passkey";
        const r = await api.auth(`account/passkeys/finish?id=${encodeURIComponent(begin.id)}&name=${encodeURIComponent(name)}`, proof);
        if (r.recovery_codes) notice = codesBox(r.recovery_codes);
        toast("Passkey tilføjet ✓");
        await reload(true);
      } catch (e2) { toast(e2.name === "NotAllowedError" ? "Passkey blev afbrudt" : e2.message); }
    } else if (f.id === "totp-form") {
      try {
        const r = await api.auth("account/totp/confirm", { code: f.code.value });
        if (r.recovery_codes) notice = codesBox(r.recovery_codes);
        toast("TOTP er slået til ✓");
        await reload(true);
      } catch (e2) { $(".error", f).textContent = e2.message; }
    }
  });

  box.addEventListener("click", async (e) => {
    const b = e.target.closest("[data-act]");
    if (!b) return;
    const act = b.dataset.act;
    try {
      if (act === "logout") await logout();
      else if (act === "copy-codes") copyText(b.dataset.codes)?.then(() => toast("Kopieret"));
      else if (act === "save-codes") saveText("genoprettelseskoder.txt", b.dataset.codes);
      else if (act === "totp-on") {
        const pw = await askPassword("Bekræft, før du slår TOTP til.");
        if (pw === null) return;
        const r = await api.auth("account/totp/begin", { password: pw });
        const { default: qrcode } = await import("../vendor/qrcode.mjs");
        const qr = qrcode(0, "M");
        qr.addData(r.uri);
        qr.make();
        $("#totp-setup", box).innerHTML = `<form class="stack" id="totp-form">
          <p>Scan koden med din godkendelses-app (fx Google Authenticator, Aegis eller 1Password). Kan du ikke scanne, så skriv nøglen ind i stedet.</p>
          <div class="qr">${qr.createSvgTag({ scalable: true, margin: 1 })}</div>
          <p><code>${esc(r.secret.match(/.{1,4}/g).join(" "))}</code></p>
          <label class="field"><span>Kode fra appen</span><input name="code" inputmode="numeric" autocomplete="one-time-code" pattern="[0-9 ]{6,7}" required></label>
          <p class="error" role="alert"></p>
          <div><button class="btn primary">Bekræft og slå til</button></div></form>`;
        $("#totp-form [name=code]", box).focus();
      } else if (act === "totp-off") {
        const pw = await askPassword("Bekræft, før du slår TOTP fra.");
        if (pw === null) return;
        await api.auth("account/totp/disable", { password: pw });
        toast("TOTP er slået fra");
        await reload();
      } else if (act === "key-del") {
        const pw = await askPassword("Bekræft, før du fjerner passkeyen.");
        if (pw === null) return;
        await api.auth(`account/passkeys/${b.dataset.id}/delete`, { password: pw });
        toast("Passkey fjernet");
        await reload();
      } else if (act === "recovery-new") {
        const pw = await askPassword("Bekræft, før du laver nye genoprettelseskoder.");
        if (pw === null) return;
        const r = await api.auth("account/recovery", { password: pw });
        notice = codesBox(r.recovery_codes);
        await reload(true);
      }
    } catch (e2) { toast(e2.message); }
  });
}

/* ----------------------------------------------------------------- users -- */

export async function mountUsers(box) {
  let users = [];
  const me = (await api.get("auth").catch(() => ({}))).username;
  const load = async () => { users = await api.get("users"); draw(); };

  const draw = () => {
    box.innerHTML = `
    <section class="card stack"><h2>Konti</h2>
      <p class="muted">Administratorer må alt. Brugere må se alt og slette fund, men ikke ændre indstillinger.</p>
      <div class="table-scroll"><table class="data">
        <thead><tr><th>Brugernavn</th><th>Rolle</th><th>Totrinsbekræftelse</th><th></th></tr></thead>
        <tbody>${users.map((u) => `<tr>
          <td>${esc(u.username)}${u.username === me ? ` <span class="muted">(dig)</span>` : ""}</td>
          <td><select data-act="role" data-id="${u.id}" aria-label="Rolle for ${esc(u.username)}">${Object.entries(ROLE).map(([v, l]) => `<option value="${v}" ${u.role === v ? "selected" : ""}>${l}</option>`).join("")}</select></td>
          <td>${[u.totp ? "TOTP" : "", u.passkeys ? `${u.passkeys} passkey${u.passkeys > 1 ? "s" : ""}` : ""].filter(Boolean).join(", ") || '<span class="muted">ingen</span>'}</td>
          <td class="row end"><button class="btn small" type="button" data-act="pw" data-id="${u.id}" data-name="${esc(u.username)}">Ny adgangskode</button>
            ${u.totp || u.passkeys ? `<button class="btn small" type="button" data-act="reset2fa" data-id="${u.id}" data-name="${esc(u.username)}">Nulstil 2FA</button>` : ""}
            <button class="btn small danger" type="button" data-act="del" data-id="${u.id}" data-name="${esc(u.username)}">Slet</button></td></tr>`).join("")}</tbody></table></div></section>

    <section class="card stack"><h2>Ny konto</h2>
      <form class="stack" id="user-form" autocomplete="off">
        <div class="form-grid">
          <label class="field"><span>Brugernavn</span><input name="username" pattern="[A-Za-z0-9._\\-]{3,32}" autocapitalize="none" spellcheck="false" required><small>3–32 tegn: bogstaver, tal, . - _</small></label>
          <label class="field"><span>Adgangskode</span><input type="password" name="password" autocomplete="new-password" minlength="8" required><small>Mindst 8 tegn. Personen kan skifte den selv.</small></label>
          <label class="field"><span>Rolle</span><select name="role"><option value="user">Bruger</option><option value="admin">Administrator</option></select></label>
        </div>
        <p class="error" role="alert"></p>
        <div><button class="btn primary">Opret konto</button></div></form></section>`;
  };

  box.addEventListener("submit", async (e) => {
    e.preventDefault();
    const f = e.target;
    if (f.id !== "user-form") return;
    try {
      users = await api.auth("users", { username: f.username.value.trim(), password: f.password.value, role: f.role.value });
      toast("Konto oprettet ✓");
      draw();
    } catch (e2) { $(".error", f).textContent = e2.message; }
  });

  box.addEventListener("change", async (e) => {
    const s = e.target.closest("[data-act=role]");
    if (!s) return;
    try { users = (await api.put(`users/${s.dataset.id}`, { role: s.value })).data; toast("Rolle ændret ✓"); draw(); }
    catch (e2) { toast(e2.message); load(); }
  });

  box.addEventListener("click", async (e) => {
    const b = e.target.closest("[data-act]");
    if (!b || b.tagName === "SELECT") return;
    const { id, name } = b.dataset;
    try {
      if (b.dataset.act === "pw") {
        const pw = await ask(`Ny adgangskode til ${name}`, "Personen bliver logget ud overalt.", { label: "Ny adgangskode", button: "Gem", autocomplete: "new-password" });
        if (pw === null) return;
        users = (await api.put(`users/${id}`, { password: pw })).data;
        toast("Adgangskoden er ændret ✓");
      } else if (b.dataset.act === "reset2fa") {
        if (!confirm(`Fjern totrinsbekræftelsen for ${name}? Personen kan sætte den op igen efter login.`)) return;
        users = (await api.put(`users/${id}`, { reset_2fa: true })).data;
        toast("Totrinsbekræftelse nulstillet");
      } else if (b.dataset.act === "del") {
        if (!confirm(`Slet kontoen ${name}?`)) return;
        users = (await api.del(`users/${id}`)).data;
        toast("Konto slettet");
      }
      draw();
    } catch (e2) { toast(e2.message); }
  });

  await load();
}
