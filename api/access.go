package main

import (
	"crypto/pbkdf2"
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/hex"
	"encoding/json"
	"io"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"strconv"
	"strings"
)

// ---------------------------------------------------------------- hashes --

const pbkdf2Rounds = 600_000

// hashPassword returns "pbkdf2-sha256$rounds$salt$hash". PBKDF2 comes with Go itself, so no extra
// dependency; the rounds follow OWASP's advice for PBKDF2-HMAC-SHA256.
func hashPassword(pw string) string {
	salt := make([]byte, 16)
	rand.Read(salt)
	key, _ := pbkdf2.Key(sha256.New, pw, salt, pbkdf2Rounds, 32)
	return "pbkdf2-sha256$" + strconv.Itoa(pbkdf2Rounds) + "$" + hex.EncodeToString(salt) + "$" + hex.EncodeToString(key)
}

func checkPassword(pw, stored string) bool {
	parts := strings.Split(stored, "$")
	if len(parts) != 4 || parts[0] != "pbkdf2-sha256" {
		return false
	}
	rounds, err := strconv.Atoi(parts[1])
	salt, err2 := hex.DecodeString(parts[2])
	want, err3 := hex.DecodeString(parts[3])
	if err != nil || err2 != nil || err3 != nil || rounds < 1 {
		return false
	}
	key, err := pbkdf2.Key(sha256.New, pw, salt, rounds, len(want))
	return err == nil && subtle.ConstantTimeCompare(key, want) == 1
}

// viewerMatches: the viewer code from VIEWER_PASSWORD or the one set in the app.
func (au *Auth) viewerMatches(pw string) bool {
	if pw == "" {
		return false
	}
	if au.viewer != "" && subtle.ConstantTimeCompare([]byte(pw), []byte(au.viewer)) == 1 {
		return true
	}
	if au.settings != nil {
		s, _ := au.settings.Get()
		if s.ViewerHash != "" && checkPassword(pw, s.ViewerHash) {
			return true
		}
	}
	return false
}

func sha256Hex(s string) string {
	h := sha256.Sum256([]byte(s))
	return hex.EncodeToString(h[:])
}

// ------------------------------------------------------------- the guard --

// guard keeps everything but the app shell behind the login when access is "viewer" or "private".
func (a *App) guard(next http.Handler) http.Handler {
	public := map[string]bool{"/healthz": true, "/api/auth": true, "/api/login": true, "/api/login/2fa": true, "/api/login/passkey/begin": true, "/api/login/passkey/finish": true, "/api/logout": true, "/api/config": true}
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		p := r.URL.Path
		if p == "/api/internal/notify" {
			if !a.internalOK(r) {
				fail(w, http.StatusForbidden, "kun fra netværket mellem tjenesterne")
				return
			}
			next.ServeHTTP(w, r)
			return
		}
		protected := strings.HasPrefix(p, "/api/") || strings.HasPrefix(p, "/media/") || strings.HasPrefix(p, "/live/")
		access := a.auth.access()
		if !protected || public[p] || access == "open" {
			next.ServeHTTP(w, r)
			return
		}
		role := a.auth.role(r)
		allowed := role == "admin" || role == "user" || (access == "viewer" && role == "viewer")
		if !allowed && p == "/api/ha" && a.haTokenOK(r) {
			allowed = true
		}
		if !allowed {
			writeJSON(w, http.StatusUnauthorized, map[string]any{"error": "log ind for at se indholdet", "view_required": true})
			return
		}
		next.ServeHTTP(w, r)
	})
}

// haTokenOK: the long-lived token for Home Assistant's REST sensor (header or ?token=).
func (a *App) haTokenOK(r *http.Request) bool {
	s, _ := a.settings.Get()
	if s.HATokenHash == "" {
		return false
	}
	tok := strings.TrimPrefix(r.Header.Get("Authorization"), "Bearer ")
	if tok == "" || tok == r.Header.Get("Authorization") {
		tok = r.URL.Query().Get("token")
	}
	return tok != "" && subtle.ConstantTimeCompare([]byte(sha256Hex(tok)), []byte(s.HATokenHash)) == 1
}

// ---------------------------------------------------- internal notify auth --

func loadInternalToken(dataDir string) string {
	path := filepath.Join(dataDir, ".internal-token")
	if b, err := os.ReadFile(path); err == nil && len(b) >= 32 {
		return strings.TrimSpace(string(b))
	}
	raw := make([]byte, 24)
	rand.Read(raw)
	tok := hex.EncodeToString(raw)
	os.WriteFile(path, []byte(tok), 0o600)
	return tok
}

// internalOK: /api/internal/notify is for the analyzer only: a private/loopback address plus the shared token.
func (a *App) internalOK(r *http.Request) bool {
	host, _, err := net.SplitHostPort(r.RemoteAddr)
	if err != nil {
		return false
	}
	ip := net.ParseIP(host)
	if ip == nil || !(ip.IsLoopback() || ip.IsPrivate()) {
		return false
	}
	return subtle.ConstantTimeCompare([]byte(r.Header.Get("X-Internal-Token")), []byte(a.internalToken)) == 1
}

// ------------------------------------------------------------- /api/access --

// handleAccess (admin only): who may view the app, the viewer code, and the Home Assistant token.
func (a *App) handleAccess(w http.ResponseWriter, r *http.Request) {
	var body struct {
		Access         *string `json:"access"`
		ViewerPassword *string `json:"viewer_password"` // "" clears it
		NewHAToken     bool    `json:"new_ha_token"`
		ClearHAToken   bool    `json:"clear_ha_token"`
	}
	if err := json.NewDecoder(io.LimitReader(r.Body, 4096)).Decode(&body); err != nil {
		fail(w, 400, "ugyldig forespørgsel")
		return
	}
	if body.Access != nil {
		switch *body.Access {
		case "open", "viewer", "private":
		default:
			fail(w, 400, "ukendt adgangsniveau")
			return
		}
		if *body.Access != "open" && !a.auth.enabled() {
			fail(w, 400, "Sæt ADMIN_PASSWORD i .env først. Ellers kan du låse dig selv ude.")
			return
		}
	}
	if body.ViewerPassword != nil && len(*body.ViewerPassword) > 0 && len(*body.ViewerPassword) < 6 {
		fail(w, 400, "Seerkoden skal være mindst 6 tegn.")
		return
	}
	token := ""
	if body.NewHAToken {
		raw := make([]byte, 24)
		rand.Read(raw)
		token = hex.EncodeToString(raw)
	}
	s, err := a.settings.Mutate(func(s *Settings) {
		if body.Access != nil {
			s.Access = *body.Access
		}
		if body.ViewerPassword != nil {
			if *body.ViewerPassword == "" {
				s.ViewerHash = ""
			} else {
				s.ViewerHash = hashPassword(*body.ViewerPassword)
			}
		}
		if body.NewHAToken {
			s.HATokenHash = sha256Hex(token)
		}
		if body.ClearHAToken {
			s.HATokenHash = ""
		}
	})
	if err != nil {
		fail(w, 500, err.Error())
		return
	}
	out := map[string]any{"access": s.Access, "viewer_set": s.ViewerHash != "" || a.auth.viewer != "", "ha_token_set": s.HATokenHash != ""}
	if token != "" {
		out["ha_token"] = token // shown once
	}
	writeJSON(w, 200, out)
}
