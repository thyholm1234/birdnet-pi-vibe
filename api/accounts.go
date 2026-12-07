package main

import (
	"crypto/rand"
	"encoding/json"
	"io"
	"net/http"
	"os"
	"regexp"
	"strconv"
	"strings"
	"time"
)

// Accounts: username + password, role "admin" (everything) or "user" (everything but settings),
// optional second factor (TOTP, passkeys) and one-time recovery codes.

type User struct {
	ID         int64
	Username   string
	Hash       string
	Role       string
	TOTPSecret string
	TOTPOn     bool
	TOTPStep   int64
	SV         int64 // session version: bumping it ends every session of the account
	Created    int64
}

var usernameRe = regexp.MustCompile(`^[A-Za-z0-9._-]{3,32}$`)

const userCols = `id, username, hash, role, totp_secret, totp_on, totp_step, sv, created`

func scanUser(row interface{ Scan(...any) error }) *User {
	u := &User{}
	var on int
	if row.Scan(&u.ID, &u.Username, &u.Hash, &u.Role, &u.TOTPSecret, &on, &u.TOTPStep, &u.SV, &u.Created) != nil {
		return nil
	}
	u.TOTPOn = on == 1
	return u
}

func (au *Auth) userByID(id int64) *User {
	return scanUser(au.db.QueryRow(`SELECT `+userCols+` FROM users WHERE id=?`, id))
}

func (au *Auth) userByName(name string) *User {
	return scanUser(au.db.QueryRow(`SELECT `+userCols+` FROM users WHERE username=?`, name))
}

func (au *Auth) refreshHasUsers() {
	var n int
	au.db.QueryRow(`SELECT COUNT(*) FROM users`).Scan(&n)
	au.hasUsers.Store(n > 0)
}

// seedAdmin creates the first administrator from ADMIN_PASSWORD (username "admin").
// ADMIN_RESET=1 sets that password again and removes the second factor: the way back in
// when the password or the authenticators are lost. Remove the variable afterwards.
func (au *Auth) seedAdmin() {
	defer au.refreshHasUsers()
	var n int
	au.db.QueryRow(`SELECT COUNT(*) FROM users`).Scan(&n)
	if au.password == "" {
		return
	}
	if n == 0 {
		if _, err := au.db.Exec(`INSERT INTO users(username, hash, role, created) VALUES('admin', ?, 'admin', ?)`,
			hashPassword(au.password), time.Now().Unix()); err == nil {
			infof("created the administrator account \"admin\" from ADMIN_PASSWORD")
		}
		return
	}
	if os.Getenv("ADMIN_RESET") == "1" {
		u := au.userByName("admin")
		if u == nil {
			au.db.Exec(`INSERT INTO users(username, hash, role, created) VALUES('admin', ?, 'admin', ?)`,
				hashPassword(au.password), time.Now().Unix())
			u = au.userByName("admin")
		}
		if u != nil {
			au.db.Exec(`UPDATE users SET hash=?, role='admin', sv=sv+1 WHERE id=?`, hashPassword(au.password), u.ID)
			au.clear2FA(u.ID)
			infof("ADMIN_RESET: password and second factor of \"admin\" were reset. Remove ADMIN_RESET from .env.")
		}
	}
}

func (au *Auth) clear2FA(uid int64) {
	au.db.Exec(`UPDATE users SET totp_secret='', totp_on=0, totp_step=0, sv=sv+1 WHERE id=?`, uid)
	au.db.Exec(`DELETE FROM recovery_codes WHERE user_id=?`, uid)
	au.db.Exec(`DELETE FROM passkeys WHERE user_id=?`, uid)
}

func (au *Auth) passkeyCount(uid int64) int {
	var n int
	au.db.QueryRow(`SELECT COUNT(*) FROM passkeys WHERE user_id=?`, uid).Scan(&n)
	return n
}

func (au *Auth) has2FA(u *User) bool { return u.TOTPOn || au.passkeyCount(u.ID) > 0 }

func (au *Auth) adminCount() int {
	var n int
	au.db.QueryRow(`SELECT COUNT(*) FROM users WHERE role='admin'`).Scan(&n)
	return n
}

func (au *Auth) newSession(w http.ResponseWriter, r *http.Request, u *User) map[string]any {
	exp := time.Now().Add(90 * 24 * time.Hour).Unix()
	tok := au.signParts(strconv.FormatInt(exp, 10), "u", strconv.FormatInt(u.ID, 10), strconv.FormatInt(u.SV, 10))
	setSessionCookie(w, r, tok, exp)
	return map[string]any{"logged_in": true, "token": tok, "role": u.Role, "username": u.Username}
}

// ----------------------------------------------------------------- login --

const ticketTTL = 5 * time.Minute

// A ticket proves the password step: "t.<expiry>.<uid>.<sv>"; it still needs a second factor.
func (au *Auth) makeTicket(u *User) string {
	return au.signParts("t", strconv.FormatInt(time.Now().Add(ticketTTL).Unix(), 10),
		strconv.FormatInt(u.ID, 10), strconv.FormatInt(u.SV, 10))
}

func (au *Auth) ticketUser(ticket string) *User {
	p := au.checkParts(ticket)
	if len(p) != 4 || p[0] != "t" {
		return nil
	}
	exp, err := strconv.ParseInt(p[1], 10, 64)
	uid, err2 := strconv.ParseInt(p[2], 10, 64)
	sv, err3 := strconv.ParseInt(p[3], 10, 64)
	if err != nil || err2 != nil || err3 != nil || exp < time.Now().Unix() {
		return nil
	}
	if u := au.userByID(uid); u != nil && u.SV == sv {
		return u
	}
	return nil
}

func (au *Auth) methods(u *User) []string {
	var m []string
	if au.passkeyCount(u.ID) > 0 {
		m = append(m, "passkey")
	}
	if u.TOTPOn {
		m = append(m, "totp")
	}
	return append(m, "recovery")
}

// tooMany answers 429 when this address has failed too often.
func (au *Auth) tooMany(w http.ResponseWriter, r *http.Request) bool {
	if au.limiter.blocked(clientIP(r)) {
		w.Header().Set("Retry-After", strconv.Itoa(int(loginWindow.Seconds())))
		fail(w, http.StatusTooManyRequests, "For mange forsøg. Vent et par minutter og prøv igen.")
		return true
	}
	return false
}

func (au *Auth) badLogin(w http.ResponseWriter, r *http.Request, msg string) {
	au.limiter.record(clientIP(r))
	infof("failed login from %s", clientIP(r))
	time.Sleep(700 * time.Millisecond)
	fail(w, http.StatusUnauthorized, msg)
}

func (au *Auth) handleLogin(w http.ResponseWriter, r *http.Request) {
	var body struct {
		Username string `json:"username"`
		Password string `json:"password"`
	}
	json.NewDecoder(io.LimitReader(r.Body, 4096)).Decode(&body)
	if !au.enabled() {
		writeJSON(w, 200, map[string]any{"logged_in": true, "role": "admin"})
		return
	}
	if au.tooMany(w, r) {
		return
	}
	name := strings.TrimSpace(body.Username)
	if name == "" {
		// The old login box had only a password: the viewer code, or the administrator's password.
		if au.viewerMatches(body.Password) {
			exp := time.Now().Add(90 * 24 * time.Hour).Unix()
			tok := au.signParts(strconv.FormatInt(exp, 10), "viewer")
			setSessionCookie(w, r, tok, exp)
			writeJSON(w, 200, map[string]any{"logged_in": true, "token": tok, "role": "viewer"})
			return
		}
		name = "admin"
	}
	u := au.userByName(name)
	if u == nil {
		checkPassword(body.Password, hashPassword("x")) // same time whether or not the name exists
		au.badLogin(w, r, "forkert brugernavn eller adgangskode")
		return
	}
	if !checkPassword(body.Password, u.Hash) {
		au.badLogin(w, r, "forkert brugernavn eller adgangskode")
		return
	}
	if au.has2FA(u) {
		writeJSON(w, 200, map[string]any{"need_2fa": true, "ticket": au.makeTicket(u), "methods": au.methods(u)})
		return
	}
	writeJSON(w, 200, au.newSession(w, r, u))
}

// handleLogin2FA: ticket + a TOTP code or a recovery code.
func (au *Auth) handleLogin2FA(w http.ResponseWriter, r *http.Request) {
	var body struct {
		Ticket string `json:"ticket"`
		Code   string `json:"code"`
	}
	json.NewDecoder(io.LimitReader(r.Body, 4096)).Decode(&body)
	if au.tooMany(w, r) {
		return
	}
	u := au.ticketUser(body.Ticket)
	if u == nil {
		fail(w, http.StatusUnauthorized, "Login er udløbet. Start forfra.")
		return
	}
	if !au.checkSecondFactor(u, body.Code) {
		au.badLogin(w, r, "forkert kode")
		return
	}
	writeJSON(w, 200, au.newSession(w, r, u))
}

// checkSecondFactor: a current TOTP code (each code only once) or an unused recovery code.
func (au *Auth) checkSecondFactor(u *User, code string) bool {
	code = strings.TrimSpace(code)
	if u.TOTPOn && len(strings.ReplaceAll(code, " ", "")) == 6 {
		if step, ok := totpVerify(u.TOTPSecret, strings.ReplaceAll(code, " ", ""), u.TOTPStep); ok {
			// Only the request that moves the step forward wins, so a code cannot be replayed.
			res, err := au.db.Exec(`UPDATE users SET totp_step=? WHERE id=? AND totp_step<?`, step, u.ID, step)
			n, _ := res.RowsAffected()
			return err == nil && n == 1
		}
		return false
	}
	return au.useRecoveryCode(u.ID, code)
}

// ---------------------------------------------------------- recovery codes --

func normalizeRecovery(c string) string {
	c = strings.ToLower(c)
	return strings.Map(func(r rune) rune {
		if r == '-' || r == ' ' {
			return -1
		}
		return r
	}, c)
}

// newRecoveryCodes replaces the account's codes with ten new ones and returns them (shown once).
func (au *Auth) newRecoveryCodes(uid int64) []string {
	const alphabet = "abcdefghjkmnpqrstuvwxyz23456789" // no look-alikes
	tx, err := au.db.Begin()
	if err != nil {
		return nil
	}
	defer tx.Rollback()
	tx.Exec(`DELETE FROM recovery_codes WHERE user_id=?`, uid)
	var out []string
	for len(out) < 10 {
		b := make([]byte, 10)
		rand.Read(b)
		for i := range b {
			b[i] = alphabet[int(b[i])%len(alphabet)]
		}
		code := string(b[:5]) + "-" + string(b[5:])
		if _, err := tx.Exec(`INSERT INTO recovery_codes(user_id, hash) VALUES(?, ?)`, uid, sha256Hex(normalizeRecovery(code))); err == nil {
			out = append(out, code)
		}
	}
	if tx.Commit() != nil {
		return nil
	}
	return out
}

func (au *Auth) useRecoveryCode(uid int64, code string) bool {
	code = normalizeRecovery(code)
	if len(code) != 10 {
		return false
	}
	res, err := au.db.Exec(`UPDATE recovery_codes SET used=1 WHERE user_id=? AND hash=? AND used=0`, uid, sha256Hex(code))
	n, _ := res.RowsAffected()
	return err == nil && n == 1
}

func (au *Auth) recoveryLeft(uid int64) int {
	var n int
	au.db.QueryRow(`SELECT COUNT(*) FROM recovery_codes WHERE user_id=? AND used=0`, uid).Scan(&n)
	return n
}

// ---------------------------------------------------------- own account --

func (au *Auth) account(h func(http.ResponseWriter, *http.Request, *User)) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		_, u := au.session(r)
		if u == nil {
			fail(w, http.StatusUnauthorized, "log ind med en konto først")
			return
		}
		h(w, r, u)
	}
}

type passwordBody struct {
	Password string `json:"password"`
}

// confirmPassword re-checks the password for sensitive changes (with the same failure limit as login).
func (au *Auth) confirmPassword(w http.ResponseWriter, r *http.Request, u *User, pw string) bool {
	if au.tooMany(w, r) {
		return false
	}
	if !checkPassword(pw, u.Hash) {
		au.badLogin(w, r, "forkert adgangskode")
		return false
	}
	return true
}

func (au *Auth) accountInfo(u *User) map[string]any {
	keys := []map[string]any{}
	rows, err := au.db.Query(`SELECT id, name, created, last_used FROM passkeys WHERE user_id=? ORDER BY id`, u.ID)
	if err == nil {
		defer rows.Close()
		for rows.Next() {
			var id, created, used int64
			var name string
			if rows.Scan(&id, &name, &created, &used) == nil {
				keys = append(keys, map[string]any{"id": id, "name": name, "created": created, "last_used": used})
			}
		}
	}
	return map[string]any{"username": u.Username, "role": u.Role, "totp": u.TOTPOn, "passkeys": keys,
		"recovery_left": au.recoveryLeft(u.ID)}
}

func (au *Auth) handleAccount(w http.ResponseWriter, r *http.Request, u *User) {
	writeJSON(w, 200, au.accountInfo(u))
}

func validPassword(pw string) string {
	if len(pw) < 8 {
		return "Adgangskoden skal være mindst 8 tegn."
	}
	if len(pw) > 200 {
		return "Adgangskoden er for lang."
	}
	return ""
}

func (au *Auth) handleChangePassword(w http.ResponseWriter, r *http.Request, u *User) {
	var body struct {
		Current string `json:"current"`
		New     string `json:"new"`
	}
	json.NewDecoder(io.LimitReader(r.Body, 4096)).Decode(&body)
	if msg := validPassword(body.New); msg != "" {
		fail(w, 400, msg)
		return
	}
	if !au.confirmPassword(w, r, u, body.Current) {
		return
	}
	au.db.Exec(`UPDATE users SET hash=?, sv=sv+1 WHERE id=?`, hashPassword(body.New), u.ID)
	u = au.userByID(u.ID)
	writeJSON(w, 200, au.newSession(w, r, u)) // other devices are logged out, this one stays
}

func (au *Auth) handleTOTPBegin(w http.ResponseWriter, r *http.Request, u *User) {
	var body passwordBody
	json.NewDecoder(io.LimitReader(r.Body, 4096)).Decode(&body)
	if !au.confirmPassword(w, r, u, body.Password) {
		return
	}
	if u.TOTPOn {
		fail(w, 400, "TOTP er allerede slået til")
		return
	}
	secret := newTOTPSecret()
	au.db.Exec(`UPDATE users SET totp_secret=?, totp_on=0, totp_step=0 WHERE id=?`, secret, u.ID)
	s, _ := au.settings.Get()
	issuer := s.SiteName
	if issuer == "" {
		issuer = "BirdNET"
	}
	writeJSON(w, 200, map[string]any{"secret": secret, "uri": totpURI(issuer, u.Username, secret)})
}

func (au *Auth) handleTOTPConfirm(w http.ResponseWriter, r *http.Request, u *User) {
	var body struct {
		Code string `json:"code"`
	}
	json.NewDecoder(io.LimitReader(r.Body, 4096)).Decode(&body)
	if au.tooMany(w, r) {
		return
	}
	if u.TOTPOn || u.TOTPSecret == "" {
		fail(w, 400, "Start opsætningen forfra")
		return
	}
	step, ok := totpVerify(u.TOTPSecret, strings.ReplaceAll(body.Code, " ", ""), 0)
	if !ok {
		au.badLogin(w, r, "forkert kode")
		return
	}
	au.db.Exec(`UPDATE users SET totp_on=1, totp_step=? WHERE id=?`, step, u.ID)
	out := map[string]any{"totp": true}
	if au.recoveryLeft(u.ID) == 0 {
		out["recovery_codes"] = au.newRecoveryCodes(u.ID)
	}
	writeJSON(w, 200, out)
}

func (au *Auth) handleTOTPDisable(w http.ResponseWriter, r *http.Request, u *User) {
	var body passwordBody
	json.NewDecoder(io.LimitReader(r.Body, 4096)).Decode(&body)
	if !au.confirmPassword(w, r, u, body.Password) {
		return
	}
	au.db.Exec(`UPDATE users SET totp_secret='', totp_on=0, totp_step=0 WHERE id=?`, u.ID)
	if au.passkeyCount(u.ID) == 0 {
		au.db.Exec(`DELETE FROM recovery_codes WHERE user_id=?`, u.ID)
	}
	writeJSON(w, 200, au.accountInfo(au.userByID(u.ID)))
}

func (au *Auth) handleRecoveryNew(w http.ResponseWriter, r *http.Request, u *User) {
	var body passwordBody
	json.NewDecoder(io.LimitReader(r.Body, 4096)).Decode(&body)
	if !au.confirmPassword(w, r, u, body.Password) {
		return
	}
	if !au.has2FA(u) {
		fail(w, 400, "Slå TOTP eller en passkey til først")
		return
	}
	writeJSON(w, 200, map[string]any{"recovery_codes": au.newRecoveryCodes(u.ID)})
}

// -------------------------------------------------------- user management --

func (au *Auth) handleUsers(w http.ResponseWriter, r *http.Request) {
	rows, err := au.db.Query(`SELECT ` + userCols + ` FROM users ORDER BY username`)
	if err != nil {
		fail(w, 500, err.Error())
		return
	}
	defer rows.Close()
	out := []map[string]any{}
	for rows.Next() {
		if u := scanUser(rows); u != nil {
			out = append(out, map[string]any{"id": u.ID, "username": u.Username, "role": u.Role, "totp": u.TOTPOn,
				"passkeys": au.passkeyCount(u.ID), "created": u.Created})
		}
	}
	writeJSON(w, 200, out)
}

func (au *Auth) handleUserCreate(w http.ResponseWriter, r *http.Request) {
	var body struct {
		Username string `json:"username"`
		Password string `json:"password"`
		Role     string `json:"role"`
	}
	json.NewDecoder(io.LimitReader(r.Body, 4096)).Decode(&body)
	body.Username = strings.TrimSpace(body.Username)
	switch {
	case !usernameRe.MatchString(body.Username):
		fail(w, 400, "Brugernavnet skal være 3–32 tegn: bogstaver, tal, punktum, bindestreg eller understreg.")
	case body.Role != "admin" && body.Role != "user":
		fail(w, 400, "ukendt rolle")
	case validPassword(body.Password) != "":
		fail(w, 400, validPassword(body.Password))
	default:
		_, err := au.db.Exec(`INSERT INTO users(username, hash, role, created) VALUES(?, ?, ?, ?)`,
			body.Username, hashPassword(body.Password), body.Role, time.Now().Unix())
		if err != nil {
			fail(w, 409, "Brugernavnet er allerede i brug.")
			return
		}
		au.refreshHasUsers()
		au.handleUsers(w, r)
	}
}

func (au *Auth) handleUserUpdate(w http.ResponseWriter, r *http.Request) {
	id, _ := strconv.ParseInt(r.PathValue("id"), 10, 64)
	u := au.userByID(id)
	if u == nil {
		fail(w, 404, "ukendt bruger")
		return
	}
	var body struct {
		Role     *string `json:"role"`
		Password *string `json:"password"`
		Reset2FA bool    `json:"reset_2fa"`
	}
	json.NewDecoder(io.LimitReader(r.Body, 4096)).Decode(&body)
	if body.Role != nil {
		if *body.Role != "admin" && *body.Role != "user" {
			fail(w, 400, "ukendt rolle")
			return
		}
		if u.Role == "admin" && *body.Role != "admin" && au.adminCount() <= 1 {
			fail(w, 400, "Der skal være mindst én administrator.")
			return
		}
		au.db.Exec(`UPDATE users SET role=?, sv=sv+1 WHERE id=?`, *body.Role, id)
	}
	if body.Password != nil {
		if msg := validPassword(*body.Password); msg != "" {
			fail(w, 400, msg)
			return
		}
		au.db.Exec(`UPDATE users SET hash=?, sv=sv+1 WHERE id=?`, hashPassword(*body.Password), id)
	}
	if body.Reset2FA {
		au.clear2FA(id)
	}
	au.handleUsers(w, r)
}

func (au *Auth) handleUserDelete(w http.ResponseWriter, r *http.Request) {
	id, _ := strconv.ParseInt(r.PathValue("id"), 10, 64)
	u := au.userByID(id)
	if u == nil {
		fail(w, 404, "ukendt bruger")
		return
	}
	if u.Role == "admin" && au.adminCount() <= 1 {
		fail(w, 400, "Der skal være mindst én administrator.")
		return
	}
	au.clear2FA(id)
	au.db.Exec(`DELETE FROM users WHERE id=?`, id)
	au.handleUsers(w, r)
}

func (au *Auth) routes(mux *http.ServeMux) {
	admin := func(h http.HandlerFunc) http.HandlerFunc { return au.require(h) }
	mux.HandleFunc("POST /api/login/2fa", au.handleLogin2FA)
	mux.HandleFunc("POST /api/login/passkey/begin", au.handlePasskeyLoginBegin)
	mux.HandleFunc("POST /api/login/passkey/finish", au.handlePasskeyLoginFinish)

	mux.HandleFunc("GET /api/account", au.account(au.handleAccount))
	mux.HandleFunc("POST /api/account/password", au.account(au.handleChangePassword))
	mux.HandleFunc("POST /api/account/totp/begin", au.account(au.handleTOTPBegin))
	mux.HandleFunc("POST /api/account/totp/confirm", au.account(au.handleTOTPConfirm))
	mux.HandleFunc("POST /api/account/totp/disable", au.account(au.handleTOTPDisable))
	mux.HandleFunc("POST /api/account/recovery", au.account(au.handleRecoveryNew))
	mux.HandleFunc("POST /api/account/passkeys/begin", au.account(au.handlePasskeyAddBegin))
	mux.HandleFunc("POST /api/account/passkeys/finish", au.account(au.handlePasskeyAddFinish))
	mux.HandleFunc("POST /api/account/passkeys/{id}/delete", au.account(au.handlePasskeyDelete))

	mux.HandleFunc("GET /api/users", admin(au.handleUsers))
	mux.HandleFunc("POST /api/users", admin(au.handleUserCreate))
	mux.HandleFunc("PUT /api/users/{id}", admin(au.handleUserUpdate))
	mux.HandleFunc("DELETE /api/users/{id}", admin(au.handleUserDelete))
}
