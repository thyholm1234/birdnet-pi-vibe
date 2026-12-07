package main

import (
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha1"
	"encoding/base32"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/go-webauthn/webauthn/protocol"
	"github.com/go-webauthn/webauthn/webauthn"
)

// ------------------------------------------------------------------ TOTP --
// RFC 6238 (SHA-1, 6 digits, 30 s), the variant every authenticator app supports.

var b32 = base32.StdEncoding.WithPadding(base32.NoPadding)

func newTOTPSecret() string {
	b := make([]byte, 20)
	rand.Read(b)
	return b32.EncodeToString(b)
}

func totpURI(issuer, user, secret string) string {
	label := url.PathEscape(issuer + ":" + user)
	return "otpauth://totp/" + label + "?secret=" + secret + "&issuer=" + url.QueryEscape(issuer) + "&algorithm=SHA1&digits=6&period=30"
}

func totpAt(key []byte, step int64) string {
	var msg [8]byte
	binary.BigEndian.PutUint64(msg[:], uint64(step))
	m := hmac.New(sha1.New, key)
	m.Write(msg[:])
	sum := m.Sum(nil)
	off := sum[len(sum)-1] & 0x0f
	n := (binary.BigEndian.Uint32(sum[off:off+4]) & 0x7fffffff) % 1_000_000
	return fmt.Sprintf("%06d", n)
}

// totpVerify accepts the code of the current or an adjacent 30 s step (clock drift), but only a
// step later than `last`, so a code works once. It returns the step used.
func totpVerify(secret, code string, last int64) (int64, bool) {
	key, err := b32.DecodeString(strings.ToUpper(secret))
	if err != nil || len(code) != 6 {
		return 0, false
	}
	now := time.Now().Unix() / 30
	for _, step := range []int64{now, now - 1, now + 1} {
		if step > last && hmac.Equal([]byte(totpAt(key, step)), []byte(code)) {
			return step, true
		}
	}
	return 0, false
}

// -------------------------------------------------------------- passkeys --

// challenges keeps WebAuthn ceremonies in memory for a few minutes.
type challenge struct {
	data webauthn.SessionData
	uid  int64 // the account for registration and second-factor logins, 0 for passkey-only login
	exp  time.Time
}

type challenges struct {
	mu sync.Mutex
	m  map[string]challenge
}

func (c *challenges) put(ch challenge) string {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.m == nil {
		c.m = map[string]challenge{}
	}
	for k, v := range c.m {
		if v.exp.Before(time.Now()) {
			delete(c.m, k)
		}
	}
	b := make([]byte, 16)
	rand.Read(b)
	id := hex.EncodeToString(b)
	ch.exp = time.Now().Add(5 * time.Minute)
	c.m[id] = ch
	return id
}

// take returns and removes a challenge: each one can be answered once.
func (c *challenges) take(id string) (challenge, bool) {
	c.mu.Lock()
	defer c.mu.Unlock()
	ch, ok := c.m[id]
	delete(c.m, id)
	return ch, ok && ch.exp.After(time.Now())
}

// waUser adapts an account to the WebAuthn library.
type waUser struct {
	u     *User
	creds []webauthn.Credential
}

func (w waUser) WebAuthnID() []byte                         { return []byte(strconv.FormatInt(w.u.ID, 10)) }
func (w waUser) WebAuthnName() string                       { return w.u.Username }
func (w waUser) WebAuthnDisplayName() string                { return w.u.Username }
func (w waUser) WebAuthnCredentials() []webauthn.Credential { return w.creds }

func (au *Auth) waUser(u *User) waUser {
	w := waUser{u: u}
	rows, err := au.db.Query(`SELECT cred FROM passkeys WHERE user_id=? ORDER BY id`, u.ID)
	if err != nil {
		return w
	}
	defer rows.Close()
	for rows.Next() {
		var raw string
		var c webauthn.Credential
		if rows.Scan(&raw) == nil && json.Unmarshal([]byte(raw), &c) == nil {
			w.creds = append(w.creds, c)
		}
	}
	return w
}

// relyingParty: the passkeys belong to the address the browser uses (and need HTTPS, except on localhost).
func relyingParty(r *http.Request) (*webauthn.WebAuthn, error) {
	h := r.Host
	if fh := r.Header.Get("X-Forwarded-Host"); fh != "" && trustedProxy(r) {
		h = fh
	}
	host := h
	if hh, _, err := net.SplitHostPort(h); err == nil {
		host = hh
	}
	host = strings.Trim(host, "[]")
	origins := []string{"https://" + h}
	if host == "localhost" || host == "127.0.0.1" {
		origins = append(origins, "http://"+h)
	}
	if pu := envOr("PUBLIC_URL", ""); pu != "" {
		if u, err := url.Parse(pu); err == nil && u.Host != "" && u.Hostname() == host {
			origins = append(origins, u.Scheme+"://"+u.Host)
		}
	}
	return webauthn.New(&webauthn.Config{RPID: host, RPDisplayName: "BirdNET", RPOrigins: origins})
}

func (au *Auth) savePasskey(uid int64, c *webauthn.Credential, name string) error {
	raw, _ := json.Marshal(c)
	_, err := au.db.Exec(`INSERT INTO passkeys(user_id, cred_id, cred, name, created) VALUES(?,?,?,?,?)`,
		uid, c.ID, string(raw), name, time.Now().Unix())
	return err
}

func (au *Auth) touchPasskey(c *webauthn.Credential) {
	raw, _ := json.Marshal(c)
	au.db.Exec(`UPDATE passkeys SET cred=?, last_used=? WHERE cred_id=?`, string(raw), time.Now().Unix(), c.ID)
}

// handlePasskeyLoginBegin: with a ticket (password step done) it asks for one of the account's
// passkeys; without one it is a passkey-only login (the browser offers its stored passkeys).
func (au *Auth) handlePasskeyLoginBegin(w http.ResponseWriter, r *http.Request) {
	var body struct {
		Ticket string `json:"ticket"`
	}
	json.NewDecoder(io.LimitReader(r.Body, 4096)).Decode(&body)
	if !au.enabled() || au.tooMany(w, r) {
		return
	}
	wa, err := relyingParty(r)
	if err != nil {
		fail(w, 500, err.Error())
		return
	}
	var (
		opts *protocol.CredentialAssertion
		data *webauthn.SessionData
		uid  int64
	)
	if body.Ticket != "" {
		u := au.ticketUser(body.Ticket)
		if u == nil {
			fail(w, http.StatusUnauthorized, "Login er udløbet. Start forfra.")
			return
		}
		uid = u.ID
		opts, data, err = wa.BeginLogin(au.waUser(u), webauthn.WithUserVerification(protocol.VerificationRequired))
	} else {
		opts, data, err = wa.BeginDiscoverableLogin(webauthn.WithUserVerification(protocol.VerificationRequired))
	}
	if err != nil {
		fail(w, 400, "Passkey kan ikke bruges her: "+err.Error())
		return
	}
	id := au.chal.put(challenge{data: *data, uid: uid})
	writeJSON(w, 200, map[string]any{"id": id, "options": opts})
}

func (au *Auth) handlePasskeyLoginFinish(w http.ResponseWriter, r *http.Request) {
	if au.tooMany(w, r) {
		return
	}
	ch, ok := au.chal.take(r.URL.Query().Get("id"))
	if !ok {
		fail(w, http.StatusUnauthorized, "Login er udløbet. Start forfra.")
		return
	}
	wa, err := relyingParty(r)
	if err != nil {
		fail(w, 500, err.Error())
		return
	}
	var (
		u    *User
		cred *webauthn.Credential
	)
	if ch.uid != 0 {
		if u = au.userByID(ch.uid); u != nil {
			cred, err = wa.FinishLogin(au.waUser(u), ch.data, r)
		}
	} else {
		var wu webauthn.User
		wu, cred, err = wa.FinishPasskeyLogin(func(rawID, handle []byte) (webauthn.User, error) {
			id, perr := strconv.ParseInt(string(handle), 10, 64)
			if found := au.userByID(id); perr == nil && found != nil {
				return au.waUser(found), nil
			}
			return nil, fmt.Errorf("unknown user")
		}, ch.data, r)
		if err == nil {
			u = wu.(waUser).u
		}
	}
	if err != nil || u == nil || cred == nil {
		au.badLogin(w, r, "passkey blev afvist")
		return
	}
	au.touchPasskey(cred)
	writeJSON(w, 200, au.newSession(w, r, au.userByID(u.ID)))
}

func (au *Auth) handlePasskeyAddBegin(w http.ResponseWriter, r *http.Request, u *User) {
	var body passwordBody
	json.NewDecoder(io.LimitReader(r.Body, 4096)).Decode(&body)
	if !au.confirmPassword(w, r, u, body.Password) {
		return
	}
	wa, err := relyingParty(r)
	if err != nil {
		fail(w, 500, err.Error())
		return
	}
	wu := au.waUser(u)
	var exclude []protocol.CredentialDescriptor
	for _, c := range wu.creds {
		exclude = append(exclude, c.Descriptor())
	}
	opts, data, err := wa.BeginRegistration(wu,
		webauthn.WithResidentKeyRequirement(protocol.ResidentKeyRequirementRequired),
		webauthn.WithAuthenticatorSelection(protocol.AuthenticatorSelection{
			ResidentKey:      protocol.ResidentKeyRequirementRequired,
			UserVerification: protocol.VerificationRequired,
		}),
		webauthn.WithExclusions(exclude))
	if err != nil {
		fail(w, 400, "Passkey kan ikke bruges her: "+err.Error())
		return
	}
	id := au.chal.put(challenge{data: *data, uid: u.ID})
	writeJSON(w, 200, map[string]any{"id": id, "options": opts})
}

func (au *Auth) handlePasskeyAddFinish(w http.ResponseWriter, r *http.Request, u *User) {
	ch, ok := au.chal.take(r.URL.Query().Get("id"))
	if !ok || ch.uid != u.ID {
		fail(w, 400, "Opsætningen er udløbet. Prøv igen.")
		return
	}
	wa, err := relyingParty(r)
	if err != nil {
		fail(w, 500, err.Error())
		return
	}
	cred, err := wa.FinishRegistration(au.waUser(u), ch.data, r)
	if err != nil {
		fail(w, 400, "Passkey blev afvist: "+err.Error())
		return
	}
	name := strings.TrimSpace(r.URL.Query().Get("name"))
	if name == "" {
		name = "Passkey"
	}
	if len(name) > 40 {
		name = name[:40]
	}
	if err := au.savePasskey(u.ID, cred, name); err != nil {
		fail(w, 500, err.Error())
		return
	}
	out := au.accountInfo(u)
	if au.recoveryLeft(u.ID) == 0 {
		out["recovery_codes"] = au.newRecoveryCodes(u.ID)
		out["recovery_left"] = au.recoveryLeft(u.ID)
	}
	writeJSON(w, 200, out)
}

func (au *Auth) handlePasskeyDelete(w http.ResponseWriter, r *http.Request, u *User) {
	var body passwordBody
	json.NewDecoder(io.LimitReader(r.Body, 4096)).Decode(&body)
	if !au.confirmPassword(w, r, u, body.Password) {
		return
	}
	id, _ := strconv.ParseInt(r.PathValue("id"), 10, 64)
	au.db.Exec(`DELETE FROM passkeys WHERE id=? AND user_id=?`, id, u.ID)
	if !au.has2FA(u) {
		au.db.Exec(`DELETE FROM recovery_codes WHERE user_id=?`, u.ID)
	}
	writeJSON(w, 200, au.accountInfo(au.userByID(u.ID)))
}
