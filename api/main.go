// Command api is the BirdNET Stream web server: it serves the installable web app,
// a small JSON API, live events (SSE), recordings, the live-audio proxy, legacy
// imports and the Home Assistant (MQTT) bridge. One static binary, ~15 MB of RAM.
package main

import (
	"compress/gzip"
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"flag"
	"io"
	"io/fs"
	"log"
	"net"
	"net/http"
	"net/http/httputil"
	"net/url"
	"os"
	"path"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"time"
	_ "time/tzdata"
)

var version = "2026.12.1"

func sortSlice[T any](s []T, less func(a, b T) bool) {
	slices.SortFunc(s, func(a, b T) int {
		if less(a, b) {
			return -1
		}
		if less(b, a) {
			return 1
		}
		return 0
	})
}

func main() {
	health := flag.Bool("healthcheck", false, "check the local server and exit")
	flag.Parse()
	addr := envOr("ADDR", ":8080")
	if *health {
		c := http.Client{Timeout: 2 * time.Second}
		resp, err := c.Get("http://127.0.0.1" + addr + "/healthz")
		if err != nil || resp.StatusCode != 200 {
			os.Exit(1)
		}
		os.Exit(0)
	}
	dataDir := envOr("DATA_DIR", "/data")
	os.MkdirAll(filepath.Join(dataDir, "clips"), 0o755)
	db, err := openDB(dataDir)
	if err != nil {
		log.Fatal(err)
	}
	settings, err := newSettingsStore(db)
	if err != nil {
		log.Fatal(err)
	}
	a := &App{
		db: db, dataDir: dataDir,
		webDir:        envOr("WEB_DIR", "/srv/web"),
		legacyDir:     envOr("LEGACY_DIR", "/import"),
		settings:      settings,
		hub:           newHub(),
		ha:            newHomeAssistant(db, os.Getenv("PUBLIC_URL")),
		auth:          newAuth(os.Getenv("ADMIN_PASSWORD"), dataDir, db),
		kick:          make(chan struct{}, 1),
		mtxAPI:        envOr("MTX_API", "http://mediamtx:9997"),
		started:       time.Now(),
		usage:         &usageCache{dir: filepath.Join(dataDir, "clips")},
		storage:       newStorage(dataDir),
		internalToken: loadInternalToken(dataDir),
	}
	a.auth.settings = settings
	a.importer = &Importer{db: db, dataDir: dataDir, legacyDir: a.legacyDir, settings: settings}
	a.hub.onDet = append(a.hub.onDet, a.ha.OnDetection)
	cur, _ := settings.Get()
	setLogLevel(cur)
	a.ha.Apply(cur)
	settings.OnChange(a.ha.Apply)
	settings.OnChange(setLogLevel)
	go watchDetections(db, a.hub, a.kick)
	go a.housekeeping()

	srv := &http.Server{
		Addr:              addr,
		Handler:           a.routes(),
		ReadHeaderTimeout: 10 * time.Second,
		IdleTimeout:       120 * time.Second,
	}
	log.Printf("BirdNET Stream %s listening on %s", version, addr)
	log.Fatal(srv.ListenAndServe())
}

// ---------------------------------------------------------------- auth --

// Auth: accounts (username + password, optional TOTP/passkeys), sessions and the login guard.
// Without any account (no ADMIN_PASSWORD) the app is open and everyone is admin.
type Auth struct {
	password string // ADMIN_PASSWORD: seeds the first admin account
	key      []byte
	limiter  loginLimiter
	viewer   string // VIEWER_PASSWORD from the environment (optional)
	settings *SettingsStore
	db       *sql.DB
	hasUsers atomic.Bool
	chal     challenges
}

func newAuth(password, dataDir string, db *sql.DB) *Auth {
	return newAuthWith(password, os.Getenv("VIEWER_PASSWORD"), dataDir, db)
}

func newAuthWith(password, viewer, dataDir string, db *sql.DB) *Auth {
	keyPath := filepath.Join(dataDir, ".session-key")
	key, err := os.ReadFile(keyPath)
	if err != nil || len(key) < 32 {
		key = make([]byte, 32)
		rand.Read(key)
		os.WriteFile(keyPath, key, 0o600)
	}
	au := &Auth{password: password, viewer: viewer, key: key, db: db}
	au.seedAdmin()
	return au
}

func (au *Auth) enabled() bool { return au.hasUsers.Load() }

// signParts MACs the parts of a token or ticket: "<part>.<part>...<hmac>".
func (au *Auth) signParts(parts ...string) string {
	body := strings.Join(parts, ".")
	m := hmac.New(sha256.New, au.key)
	m.Write([]byte(body))
	return body + "." + hex.EncodeToString(m.Sum(nil))
}

// checkParts verifies a signed string and returns its parts (without the MAC).
func (au *Auth) checkParts(tok string) []string {
	i := strings.LastIndex(tok, ".")
	if i < 0 {
		return nil
	}
	if !hmac.Equal([]byte(tok), []byte(au.signParts(strings.Split(tok[:i], ".")...))) {
		return nil
	}
	return strings.Split(tok[:i], ".")
}

// token extracts the session token from the cookie or an "Authorization: Bearer" header.
// The header is the fallback for places where the cookie is not sent (a cross-site iframe).
func (au *Auth) token(r *http.Request) string {
	if h := r.Header.Get("Authorization"); strings.HasPrefix(h, "Bearer ") {
		return strings.TrimSpace(h[len("Bearer "):])
	}
	if c, err := r.Cookie("bn_session"); err == nil {
		return c.Value
	}
	return ""
}

// session returns who is logged in: the role ("admin", "user", the legacy "viewer", or "" when
// not logged in) and the account. Without any account everyone is admin.
func (au *Auth) session(r *http.Request) (string, *User) {
	if !au.enabled() {
		return "admin", nil
	}
	parts := au.checkParts(au.token(r))
	switch {
	case len(parts) == 2 && parts[1] == "viewer": // viewer code: <exp>.viewer
		if exp, err := strconv.ParseInt(parts[0], 10, 64); err == nil && exp > time.Now().Unix() {
			return "viewer", nil
		}
	case len(parts) == 4 && parts[1] == "u": // <exp>.u.<uid>.<session version>
		exp, err := strconv.ParseInt(parts[0], 10, 64)
		uid, err2 := strconv.ParseInt(parts[2], 10, 64)
		sv, err3 := strconv.ParseInt(parts[3], 10, 64)
		if err != nil || err2 != nil || err3 != nil || exp < time.Now().Unix() {
			return "", nil
		}
		// The role and the version come from the database: a demoted, deleted or password-changed
		// account loses its sessions at once.
		if u := au.userByID(uid); u != nil && u.SV == sv {
			return u.Role, u
		}
	}
	return "", nil
}

func (au *Auth) role(r *http.Request) string { role, _ := au.session(r); return role }

// ok: may this request change settings (admin)?
func (au *Auth) ok(r *http.Request) bool { return au.role(r) == "admin" }

// require: administrators only (settings, access, imports).
func (au *Auth) require(h http.HandlerFunc) http.HandlerFunc {
	return au.requireRoles("kun administratoren kan ændre indstillinger", h, "admin")
}

// requireUser: any account (administrators and users), for everything but settings.
func (au *Auth) requireUser(h http.HandlerFunc) http.HandlerFunc {
	return au.requireRoles("log ind med en konto for at ændre noget", h, "admin", "user")
}

func (au *Auth) requireRoles(denied string, h http.HandlerFunc, roles ...string) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		role := au.role(r)
		switch {
		case slices.Contains(roles, role):
			h(w, r)
		case role == "":
			fail(w, http.StatusUnauthorized, "log ind for at ændre noget")
		default:
			fail(w, http.StatusForbidden, denied)
		}
	}
}

func (au *Auth) access() string {
	if au.settings == nil || !au.enabled() {
		return "open"
	}
	s, _ := au.settings.Get()
	if s.Access == "viewer" || s.Access == "private" {
		return s.Access
	}
	return "open"
}

func (au *Auth) handleStatus(w http.ResponseWriter, r *http.Request) {
	role, u := au.session(r)
	out := map[string]any{"required": au.enabled(), "view_required": au.access() != "open",
		"logged_in": au.enabled() && role != "", "role": role}
	if u != nil {
		out["username"] = u.Username
	}
	writeJSON(w, 200, out)
}

// Only proxies listed in TRUSTED_PROXIES (CIDRs) are believed about X-Forwarded-* headers.
var trustedNets = parseCIDRs(os.Getenv("TRUSTED_PROXIES"))

func parseCIDRs(list string) []*net.IPNet {
	var out []*net.IPNet
	for _, c := range strings.FieldsFunc(list, func(r rune) bool { return r == ',' || r == ' ' }) {
		if !strings.Contains(c, "/") {
			if strings.Contains(c, ":") {
				c += "/128"
			} else {
				c += "/32"
			}
		}
		if _, n, err := net.ParseCIDR(c); err == nil {
			out = append(out, n)
		}
	}
	return out
}

func trustedProxy(r *http.Request) bool {
	host, _, err := net.SplitHostPort(r.RemoteAddr)
	if err != nil {
		host = r.RemoteAddr
	}
	ip := net.ParseIP(host)
	for _, n := range trustedNets {
		if ip != nil && n.Contains(ip) {
			return true
		}
	}
	return false
}

func isHTTPS(r *http.Request) bool {
	return r.TLS != nil || (trustedProxy(r) && strings.EqualFold(r.Header.Get("X-Forwarded-Proto"), "https"))
}

// setSessionCookie sets (value != "") or deletes the cookie with identical attributes, so
// deleting always works. Over HTTPS the cookie is SameSite=None; Secure; Partitioned so it
// also survives inside a Home Assistant iframe; over plain HTTP browsers reject that, so Lax.
func setSessionCookie(w http.ResponseWriter, r *http.Request, value string, exp int64) {
	c := http.Cookie{Name: "bn_session", Value: value, Path: "/", HttpOnly: true}
	if isHTTPS(r) {
		c.SameSite, c.Secure, c.Partitioned = http.SameSiteNoneMode, true, true
	} else {
		c.SameSite = http.SameSiteLaxMode
	}
	if value == "" {
		c.MaxAge = -1
	} else {
		c.Expires = time.Unix(exp, 0)
	}
	http.SetCookie(w, &c)
}

// loginLimiter: at most 10 failed attempts per IP per 10 minutes.
type loginLimiter struct {
	mu   sync.Mutex
	fail map[string][]time.Time
}

const (
	loginMax    = 10
	loginWindow = 10 * time.Minute
)

func clientIP(r *http.Request) string {
	if h := r.Header.Get("X-Forwarded-For"); h != "" && trustedProxy(r) {
		first, _, _ := strings.Cut(h, ",")
		return strings.TrimSpace(first)
	}
	host, _, err := net.SplitHostPort(r.RemoteAddr)
	if err != nil {
		return r.RemoteAddr
	}
	return host
}

func (l *loginLimiter) recent(ip string) []time.Time {
	cut := time.Now().Add(-loginWindow)
	list := l.fail[ip][:0]
	for _, t := range l.fail[ip] {
		if t.After(cut) {
			list = append(list, t)
		}
	}
	if len(list) == 0 {
		delete(l.fail, ip)
	} else {
		l.fail[ip] = list
	}
	return list
}

func (l *loginLimiter) blocked(ip string) bool {
	l.mu.Lock()
	defer l.mu.Unlock()
	return len(l.recent(ip)) >= loginMax
}

func (l *loginLimiter) record(ip string) {
	l.mu.Lock()
	defer l.mu.Unlock()
	if l.fail == nil {
		l.fail = map[string][]time.Time{}
	}
	l.fail[ip] = append(l.recent(ip), time.Now())
}

func (au *Auth) handleLogout(w http.ResponseWriter, r *http.Request) {
	setSessionCookie(w, r, "", 0)
	writeJSON(w, 200, map[string]bool{"logged_in": false})
}

// --------------------------------------------------------------- media --

func immutable(h http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Cache-Control", "public, max-age=31536000, immutable")
		h.ServeHTTP(w, r)
	})
}

// mediaHandler serves our clips and, read-only, recordings from the old BirdNET-Pi.
func (a *App) mediaHandler() http.Handler {
	// Clips still waiting in the local spool (the network share was away) are served from there.
	clips := immutable(http.StripPrefix("/media/clips/", http.FileServer(noDirs{unionFS{
		http.Dir(filepath.Join(a.dataDir, "clips")), http.Dir(filepath.Join(a.dataDir, "spool", "clips"))}})))
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case strings.HasPrefix(r.URL.Path, "/media/clips/backup"):
			http.NotFound(w, r) // database backups are never served
		case strings.HasPrefix(r.URL.Path, "/media/clips/"):
			clips.ServeHTTP(w, r)
		case strings.HasPrefix(r.URL.Path, "/media/legacy/"):
			base := a.importer.audioBase()
			if base == "" {
				http.NotFound(w, r)
				return
			}
			immutable(http.StripPrefix("/media/legacy/", http.FileServer(noDirs{http.Dir(base)}))).ServeHTTP(w, r)
		default:
			http.NotFound(w, r)
		}
	})
}

// noDirs hides directory listings.
type noDirs struct{ fs http.FileSystem }

func (n noDirs) Open(name string) (http.File, error) {
	f, err := n.fs.Open(name)
	if err != nil {
		return nil, err
	}
	if st, err := f.Stat(); err == nil && st.IsDir() {
		f.Close()
		return nil, fs.ErrNotExist
	}
	return f, nil
}

// liveProxy forwards WebRTC (WHEP) signalling and HLS to MediaMTX on the same origin.
func (a *App) liveProxy() http.Handler {
	webrtc, _ := url.Parse(envOr("MTX_WEBRTC", "http://mediamtx:8889"))
	hls, _ := url.Parse(envOr("MTX_HLS", "http://mediamtx:8888"))
	mk := func(target *url.URL) *httputil.ReverseProxy {
		p := httputil.NewSingleHostReverseProxy(target)
		p.FlushInterval = -1
		p.ModifyResponse = func(resp *http.Response) error {
			if loc := resp.Header.Get("Location"); strings.HasPrefix(loc, "/") {
				resp.Header.Set("Location", "/live"+loc)
			}
			resp.Header.Del("Access-Control-Allow-Origin")
			// Zero-config WebRTC: tell the browser to reach MediaMTX on the same
			// address it already uses for this app (no HOST_IP needed).
			if resp.Request.Method == http.MethodPost && strings.HasPrefix(resp.Header.Get("Content-Type"), "application/sdp") {
				body, err := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
				resp.Body.Close()
				if err != nil {
					return err
				}
				sdp := addHostCandidates(string(body), browserHost(resp.Request))
				resp.Body = io.NopCloser(strings.NewReader(sdp))
				resp.ContentLength = int64(len(sdp))
				resp.Header.Set("Content-Length", strconv.Itoa(len(sdp)))
			}
			return nil
		}
		p.ErrorHandler = func(w http.ResponseWriter, _ *http.Request, err error) {
			fail(w, http.StatusBadGateway, "lydstreamen er ikke tilgængelig")
		}
		return p
	}
	rtc, hl := mk(webrtc), mk(hls)
	return http.StripPrefix("/live", http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if strings.Contains(r.URL.Path, "/whep") {
			rtc.ServeHTTP(w, r)
			return
		}
		hl.ServeHTTP(w, r)
	}))
}

func browserHost(r *http.Request) string {
	h := r.Header.Get("X-Forwarded-Host")
	if h == "" {
		h = r.Host
	}
	if host, _, err := net.SplitHostPort(h); err == nil {
		return host
	}
	return strings.Trim(h, "[]")
}

// addHostCandidates appends ICE host candidates for the address the browser used.
func addHostCandidates(sdp, host string) string {
	ip := net.ParseIP(host)
	if ip == nil {
		if ips, err := net.LookupIP(host); err == nil {
			for _, c := range ips {
				if c.To4() != nil {
					ip = c
					break
				}
			}
		}
	}
	if ip == nil || ip.IsLoopback() || ip.IsUnspecified() || strings.Contains(sdp, " "+ip.String()+" ") {
		return sdp
	}
	port := envOr("WEBRTC_ICE_PORT", "8189")
	extra := "a=candidate:9001 1 udp 2130706431 " + ip.String() + " " + port + " typ host\r\n" +
		"a=candidate:9002 1 tcp 1671430143 " + ip.String() + " " + port + " typ host tcptype passive\r\n"
	if i := strings.Index(sdp, "a=end-of-candidates"); i >= 0 {
		return sdp[:i] + extra + sdp[i:]
	}
	if !strings.HasSuffix(sdp, "\n") {
		sdp += "\r\n"
	}
	return sdp + extra
}

// staticHandler serves the PWA, pre-compressed files first, and falls back to
// index.html for app routes.
func (a *App) staticHandler() http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodGet && r.Method != http.MethodHead {
			http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
			return
		}
		p := path.Clean("/" + r.URL.Path)
		file := filepath.Join(a.webDir, filepath.FromSlash(p))
		if st, err := os.Stat(file); err != nil || st.IsDir() {
			if path.Ext(p) != "" && !strings.HasSuffix(p, ".html") {
				http.NotFound(w, r)
				return
			}
			file, p = filepath.Join(a.webDir, "index.html"), "/index.html"
		}
		switch {
		case r.URL.Query().Get("v") != "" && p != "/index.html":
			// Versioned by the build (?v=<hash>): the URL changes with every release.
			w.Header().Set("Cache-Control", "public, max-age=31536000, immutable")
		case strings.HasPrefix(p, "/icons/"):
			w.Header().Set("Cache-Control", "public, max-age=86400")
		default:
			// File names aren't versioned, so browsers revalidate (a cheap 304); the
			// service worker keeps the app instant and offline-capable.
			w.Header().Set("Cache-Control", "no-cache")
		}
		if strings.HasSuffix(p, ".webmanifest") {
			w.Header().Set("Content-Type", "application/manifest+json")
		}
		w.Header().Add("Vary", "Accept-Encoding")
		if strings.Contains(r.Header.Get("Accept-Encoding"), "gzip") {
			if gz, err := os.Open(file + ".gz"); err == nil {
				defer gz.Close()
				st, _ := gz.Stat()
				if w.Header().Get("Content-Type") == "" {
					if ct := mimeFor(p); ct != "" {
						w.Header().Set("Content-Type", ct)
					}
				}
				w.Header().Set("Content-Encoding", "gzip")
				http.ServeContent(w, r, "", st.ModTime(), gz)
				return
			}
		}
		http.ServeFile(w, r, file)
	})
}

func mimeFor(p string) string {
	switch path.Ext(p) {
	case ".html":
		return "text/html; charset=utf-8"
	case ".js", ".mjs":
		return "text/javascript; charset=utf-8"
	case ".css":
		return "text/css; charset=utf-8"
	case ".svg":
		return "image/svg+xml"
	case ".json":
		return "application/json"
	case ".webmanifest":
		return "application/manifest+json"
	}
	return ""
}

func securityHeaders(h http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		hd := w.Header()
		hd.Set("X-Content-Type-Options", "nosniff")
		if isHTTPS(r) {
			hd.Set("Strict-Transport-Security", "max-age=31536000")
		}
		hd.Set("Referrer-Policy", "same-origin")
		// Home Assistant may show the app in a dashboard iframe, so framing is allowed.
		// connect-src lists the photo hosts too: the service worker fetches (and caches) photos,
		// and a worker's fetch() is checked against connect-src, not img-src.
		hd.Set("Content-Security-Policy", "default-src 'self'; img-src 'self' data: blob: https://upload.wikimedia.org https://live.staticflickr.com; "+
			"connect-src 'self' https://*.wikipedia.org https://upload.wikimedia.org https://live.staticflickr.com; media-src 'self' blob:; style-src 'self'; script-src 'self'; "+
			"worker-src 'self'; object-src 'none'; base-uri 'self'")
		h.ServeHTTP(w, r)
	})
}

type gzipWriter struct {
	http.ResponseWriter
	gz *gzip.Writer
}

func (g gzipWriter) Write(b []byte) (int, error) { return g.gz.Write(b) }

var gzPool = sync.Pool{New: func() any { w, _ := gzip.NewWriterLevel(io.Discard, 5); return w }}

// gzipJSON compresses API JSON responses (not SSE, media or proxied streams).
func gzipJSON(h http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if !strings.HasPrefix(r.URL.Path, "/api/") || r.URL.Path == "/api/events" || r.URL.Path == "/api/labels" ||
			!strings.Contains(r.Header.Get("Accept-Encoding"), "gzip") {
			h.ServeHTTP(w, r)
			return
		}
		gz := gzPool.Get().(*gzip.Writer)
		gz.Reset(w)
		defer func() { gz.Close(); gzPool.Put(gz) }()
		w.Header().Set("Content-Encoding", "gzip")
		w.Header().Add("Vary", "Accept-Encoding")
		h.ServeHTTP(gzipWriter{w, gz}, r)
	})
}

// --------------------------------------------------------- housekeeping --

type usageCache struct {
	dir   string
	mu    sync.Mutex
	bytes int64
	at    time.Time
	busy  bool
}

// get returns the last measured size at once and refreshes it in the background (at most every
// 10 minutes): walking a network share on every request would make the app slow.
func (u *usageCache) get() int64 {
	u.mu.Lock()
	defer u.mu.Unlock()
	if !u.busy && time.Since(u.at) > 10*time.Minute {
		u.busy = true
		go func() {
			var total int64
			filepath.WalkDir(u.dir, func(_ string, d fs.DirEntry, err error) error {
				if err == nil && !d.IsDir() {
					if info, err := d.Info(); err == nil {
						total += info.Size()
					}
				}
				return nil
			})
			u.mu.Lock()
			u.bytes, u.at, u.busy = total, time.Now(), false
			u.mu.Unlock()
		}()
	}
	return u.bytes
}

func freeGB(dir string) float64 {
	var fs syscall.Statfs_t
	if syscall.Statfs(dir, &fs) != nil {
		return 1e9
	}
	return float64(fs.Bavail*uint64(fs.Bsize)) / 1e9
}

// housekeeping removes old clips by age and when the disk runs low, but always
// keeps the best recordings of every species.
func (a *App) housekeeping() {
	for {
		time.Sleep(time.Minute)
		s, _ := a.settings.Get()
		a.nightlyBackup(s)
		// An unreachable network share looks empty: never clean up (or measure) while it is away.
		if !a.storage.ok() {
			continue
		}
		protect := `id NOT IN (SELECT id FROM (SELECT id, ROW_NUMBER() OVER (PARTITION BY sci_name ORDER BY confidence DESC) rn
			FROM detections WHERE file IS NOT NULL) WHERE rn <= ?)`
		if s.RetentionDays > 0 {
			cutoff := time.Now().AddDate(0, 0, -s.RetentionDays).Unix()
			a.purge(`SELECT id, file, spectrogram FROM detections WHERE file LIKE 'clips/%' AND ts < ? AND `+protect+` LIMIT 500`,
				cutoff, s.KeepBest)
		}
		// "keep" means: never delete recordings to make room (the analyzer stops saving audio instead).
		for i := 0; i < 20 && s.FullDisk == "purge" && s.MinFreeGB > 0 && freeGB(a.storage.dir) < s.MinFreeGB; i++ {
			if a.purge(`SELECT id, file, spectrogram FROM detections WHERE file LIKE 'clips/%' AND `+protect+` ORDER BY ts LIMIT 200`, s.KeepBest) == 0 {
				break
			}
		}
		time.Sleep(59 * time.Minute)
	}
}

func (a *App) purge(q string, args ...any) int {
	rows, err := a.db.Query(q, args...)
	if err != nil {
		log.Println("purge:", err)
		return 0
	}
	type item struct {
		id         int64
		file, spec sql.NullString
	}
	var items []item
	for rows.Next() {
		var it item
		if rows.Scan(&it.id, &it.file, &it.spec) == nil {
			items = append(items, it)
		}
	}
	rows.Close()
	for _, it := range items {
		for _, f := range []sql.NullString{it.file, it.spec} {
			if f.Valid && strings.HasPrefix(f.String, "clips/") {
				os.Remove(filepath.Join(a.dataDir, filepath.Clean(f.String)))
				os.Remove(filepath.Join(a.dataDir, "spool", filepath.Clean(f.String)))
			}
		}
		a.db.Exec(`UPDATE detections SET file = NULL, spectrogram = NULL WHERE id = ?`, it.id)
	}
	if len(items) > 0 {
		infof("housekeeping: removed %d old recordings", len(items))
	}
	return len(items)
}
