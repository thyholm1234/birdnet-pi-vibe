// Command api is the BirdNET Stream web server: it serves the installable web app,
// a small JSON API, live events (SSE), recordings, the live-audio proxy, legacy
// imports and the Home Assistant (MQTT) bridge. One static binary, ~15 MB of RAM.
package main

import (
	"compress/gzip"
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"database/sql"
	"encoding/hex"
	"encoding/json"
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
		webDir:    envOr("WEB_DIR", "/srv/web"),
		legacyDir: envOr("LEGACY_DIR", "/import"),
		settings:  settings,
		hub:       newHub(),
		ha:        newHomeAssistant(db, os.Getenv("PUBLIC_URL")),
		auth:      newAuth(os.Getenv("ADMIN_PASSWORD"), dataDir),
		kick:      make(chan struct{}, 1),
		mtxAPI:    envOr("MTX_API", "http://mediamtx:9997"),
		started:   time.Now(),
		usage:     &usageCache{dir: filepath.Join(dataDir, "clips")},
	}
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

// Auth protects changes (settings, deletes, imports) when ADMIN_PASSWORD is set.
type Auth struct {
	password string
	key      []byte
	limiter  loginLimiter
}

func newAuth(password, dataDir string) *Auth {
	keyPath := filepath.Join(dataDir, ".session-key")
	key, err := os.ReadFile(keyPath)
	if err != nil || len(key) < 32 {
		key = make([]byte, 32)
		rand.Read(key)
		os.WriteFile(keyPath, key, 0o600)
	}
	return &Auth{password: password, key: key}
}

func (au *Auth) enabled() bool { return au.password != "" }

func (au *Auth) sign(exp int64) string {
	m := hmac.New(sha256.New, au.key)
	m.Write([]byte(strconv.FormatInt(exp, 10)))
	return strconv.FormatInt(exp, 10) + "." + hex.EncodeToString(m.Sum(nil))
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

func (au *Auth) ok(r *http.Request) bool {
	if !au.enabled() {
		return true
	}
	tok := au.token(r)
	expStr, _, found := strings.Cut(tok, ".")
	exp, err := strconv.ParseInt(expStr, 10, 64)
	if !found || err != nil || exp < time.Now().Unix() {
		return false
	}
	return hmac.Equal([]byte(tok), []byte(au.sign(exp)))
}

func (au *Auth) require(h http.HandlerFunc) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if !au.ok(r) {
			fail(w, http.StatusUnauthorized, "log ind for at ændre noget")
			return
		}
		h(w, r)
	}
}

func (au *Auth) handleStatus(w http.ResponseWriter, r *http.Request) {
	writeJSON(w, 200, map[string]bool{"required": au.enabled(), "logged_in": au.ok(r)})
}

func isHTTPS(r *http.Request) bool {
	return r.TLS != nil || strings.EqualFold(r.Header.Get("X-Forwarded-Proto"), "https")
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
	if h := r.Header.Get("X-Forwarded-For"); h != "" {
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

func (au *Auth) handleLogin(w http.ResponseWriter, r *http.Request) {
	var body struct {
		Password string `json:"password"`
	}
	json.NewDecoder(io.LimitReader(r.Body, 4096)).Decode(&body)
	if !au.enabled() {
		writeJSON(w, 200, map[string]any{"logged_in": true})
		return
	}
	ip := clientIP(r)
	if au.limiter.blocked(ip) {
		w.Header().Set("Retry-After", strconv.Itoa(int(loginWindow.Seconds())))
		fail(w, http.StatusTooManyRequests, "For mange forsøg. Vent et par minutter og prøv igen.")
		return
	}
	if subtle.ConstantTimeCompare([]byte(body.Password), []byte(au.password)) != 1 {
		au.limiter.record(ip)
		time.Sleep(700 * time.Millisecond)
		fail(w, http.StatusUnauthorized, "forkert adgangskode")
		return
	}
	exp := time.Now().Add(90 * 24 * time.Hour).Unix()
	tok := au.sign(exp)
	setSessionCookie(w, r, tok, exp)
	writeJSON(w, 200, map[string]any{"logged_in": true, "token": tok})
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
	clips := immutable(http.StripPrefix("/media/clips/", http.FileServer(noDirs{http.Dir(filepath.Join(a.dataDir, "clips"))})))
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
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
		hd.Set("Referrer-Policy", "same-origin")
		// Home Assistant may show the app in a dashboard iframe, so framing is allowed.
		hd.Set("Content-Security-Policy", "default-src 'self'; img-src 'self' data: blob: https://upload.wikimedia.org https://live.staticflickr.com; "+
			"connect-src 'self' https://*.wikipedia.org; media-src 'self' blob:; style-src 'self'; script-src 'self'; "+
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
}

func (u *usageCache) get() int64 {
	u.mu.Lock()
	defer u.mu.Unlock()
	if time.Since(u.at) > 10*time.Minute {
		var total int64
		filepath.WalkDir(u.dir, func(_ string, d fs.DirEntry, err error) error {
			if err == nil && !d.IsDir() {
				if info, err := d.Info(); err == nil {
					total += info.Size()
				}
			}
			return nil
		})
		u.bytes, u.at = total, time.Now()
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
		protect := `id NOT IN (SELECT id FROM (SELECT id, ROW_NUMBER() OVER (PARTITION BY sci_name ORDER BY confidence DESC) rn
			FROM detections WHERE file IS NOT NULL) WHERE rn <= ?)`
		if s.RetentionDays > 0 {
			cutoff := time.Now().AddDate(0, 0, -s.RetentionDays).Unix()
			a.purge(`SELECT id, file, spectrogram FROM detections WHERE file LIKE 'clips/%' AND ts < ? AND `+protect+` LIMIT 500`,
				cutoff, s.KeepBest)
		}
		// "keep" means: never delete recordings to make room (the analyzer stops saving audio instead).
		for i := 0; i < 20 && s.FullDisk == "purge" && s.MinFreeGB > 0 && freeGB(a.dataDir) < s.MinFreeGB; i++ {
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
			}
		}
		a.db.Exec(`UPDATE detections SET file = NULL, spectrogram = NULL WHERE id = ?`, it.id)
	}
	if len(items) > 0 {
		infof("housekeeping: removed %d old recordings", len(items))
	}
	return len(items)
}
