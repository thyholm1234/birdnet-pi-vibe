package main

import (
	"database/sql"
	"encoding/csv"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"time"
)

type App struct {
	db            *sql.DB
	dataDir       string
	webDir        string
	legacyDir     string
	settings      *SettingsStore
	hub           *Hub
	ha            *HomeAssistant
	importer      *Importer
	auth          *Auth
	kick          chan struct{}
	mtxAPI        string
	started       time.Time
	usage         *usageCache
	storage       *Storage
	internalToken string
}

func jsonMarshal(v any) ([]byte, error) { return json.Marshal(v) }

func writeJSON(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(v)
}

func fail(w http.ResponseWriter, status int, msg string) {
	writeJSON(w, status, map[string]string{"error": msg})
}

func today() string { return time.Now().Format("2006-01-02") }

func validDate(s string) bool {
	_, err := time.Parse("2006-01-02", s)
	return err == nil
}

func qDate(r *http.Request, key, def string) string {
	if v := r.URL.Query().Get(key); validDate(v) {
		return v
	}
	return def
}

func qInt(r *http.Request, key string, def, lo, hi int) int {
	v, err := strconv.Atoi(r.URL.Query().Get(key))
	if err != nil {
		return def
	}
	return max(lo, min(hi, v))
}

func (a *App) routes() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("GET /healthz", func(w http.ResponseWriter, _ *http.Request) { w.Write([]byte("ok")) })
	mux.HandleFunc("GET /api/config", a.handleConfig)
	mux.HandleFunc("GET /api/summary", a.handleSummary)
	mux.HandleFunc("GET /api/detections", a.handleDetections)
	mux.HandleFunc("GET /api/detections/{id}", a.handleDetection)
	mux.HandleFunc("DELETE /api/detections/{id}", a.auth.requireUser(a.handleDeleteDetection))
	mux.HandleFunc("GET /api/days", a.handleDays)
	mux.HandleFunc("GET /api/species", a.handleSpecies)
	mux.HandleFunc("GET /api/species/{sci}", a.handleSpeciesDetail)
	mux.HandleFunc("GET /api/stats", a.handleStats)
	mux.HandleFunc("GET /api/streams", a.handleStreams)
	mux.HandleFunc("GET /api/system", a.handleSystem)
	mux.HandleFunc("GET /api/labels", a.handleLabels)
	mux.HandleFunc("GET /api/settings", a.handleGetSettings)
	mux.HandleFunc("PUT /api/settings", a.auth.require(a.handlePutSettings))
	mux.HandleFunc("POST /api/mqtt/test", a.auth.require(a.handleMQTTTest))
	mux.HandleFunc("PUT /api/access", a.auth.require(a.handleAccess))
	mux.HandleFunc("POST /api/notifications/test", a.auth.require(a.handleNotifyTest))
	mux.HandleFunc("GET /api/species-filter", a.handleSpeciesFilter)
	mux.HandleFunc("GET /api/image/{sci}", a.handleImage)
	mux.HandleFunc("GET /api/import", a.handleImportStatus)
	mux.HandleFunc("POST /api/import/upload", a.auth.require(a.handleImportUpload))
	mux.HandleFunc("POST /api/import/preview", a.auth.require(a.handleImportPreview))
	mux.HandleFunc("POST /api/import/start", a.auth.require(a.handleImportStart))
	mux.HandleFunc("GET /api/export.csv", a.handleExport)
	mux.HandleFunc("GET /api/ha", a.handleHA)
	mux.HandleFunc("GET /api/events", a.hub.serve)
	mux.HandleFunc("POST /api/internal/notify", a.handleNotify)
	mux.HandleFunc("GET /api/auth", a.auth.handleStatus)
	mux.HandleFunc("POST /api/login", a.auth.handleLogin)
	a.auth.routes(mux)
	mux.HandleFunc("POST /api/logout", a.auth.handleLogout)
	mux.Handle("GET /media/", a.mediaHandler())
	mux.Handle("/live/", a.liveProxy())
	mux.Handle("/", a.staticHandler())
	return securityHeaders(gzipJSON(a.guard(mux)))
}

func (a *App) handleNotify(w http.ResponseWriter, r *http.Request) {
	// The analyzer also reports "a human sound is being filtered now" here (for "mute live").
	var body struct {
		Privacy bool    `json:"privacy"`
		Seconds float64 `json:"seconds"`
	}
	_ = json.NewDecoder(io.LimitReader(r.Body, 4096)).Decode(&body)
	if body.Privacy {
		a.hub.publish("privacy", map[string]float64{"seconds": body.Seconds})
		w.WriteHeader(http.StatusNoContent)
		return
	}
	select {
	case a.kick <- struct{}{}:
	default:
	}
	w.WriteHeader(http.StatusNoContent)
}

func (a *App) handleConfig(w http.ResponseWriter, r *http.Request) {
	s, _ := a.settings.Get()
	role, account := a.auth.session(r)
	username := ""
	if account != nil {
		username = account.Username
	}
	if a.auth.access() != "open" && role != "admin" && role != "user" && !(a.auth.access() == "viewer" && role == "viewer") {
		// Not logged in: just enough to show the login screen (no coordinates, no names of places).
		writeJSON(w, 200, map[string]any{"auth_required": true, "view_required": true, "logged_in": false, "role": "",
			"site_name": s.SiteName, "version": version})
		return
	}
	writeJSON(w, 200, map[string]any{
		"site_name":            s.SiteName,
		"latitude":             s.Latitude,
		"longitude":            s.Longitude,
		"language":             s.Language,
		"show_images":          s.ShowImages,
		"image_source":         s.ImageSource,
		"freqshift":            s.FreqShift,
		"minimal_spectrograms": s.MinimalSpectrograms,
		"public_url":           s.PublicURL,
		"setup_done":           s.SetupDone,
		"auth_required":        a.auth.enabled(),
		"logged_in":            a.auth.enabled() && role != "",
		"role":                 role,
		"username":             username,
		"view_required":        a.auth.access() != "open",
		"rtsp_port":            envOr("RTSP_PORT", "8554"),
		"hls_port":             envOr("HLS_PORT", "8888"),
		"live_transport":       envOr("LIVE_TRANSPORT", "auto"),
		"version":              version,
		"timezone":             time.Local.String(),
	})
}

type speciesDay struct {
	Sci     string  `json:"sci"`
	Com     string  `json:"com"`
	Count   int     `json:"count"`
	MaxConf float64 `json:"max_conf"`
	Last    string  `json:"last"`
	Hours   [24]int `json:"hours"`
	New     bool    `json:"new,omitempty"`
}

// handleSummary returns everything the start page needs in one request.
func (a *App) handleSummary(w http.ResponseWriter, r *http.Request) {
	date := qDate(r, "date", today())
	out := map[string]any{"date": date}
	var total, species int
	_ = a.db.QueryRow(`SELECT COUNT(*), COUNT(DISTINCT sci_name) FROM detections WHERE date = ?`, date).Scan(&total, &species)
	out["total"], out["species_count"] = total, species
	var allDet, allSp int
	_ = a.db.QueryRow(`SELECT COUNT(*), COUNT(DISTINCT sci_name) FROM detections`).Scan(&allDet, &allSp)
	out["all_time"] = map[string]int{"detections": allDet, "species": allSp}
	out["filtered"] = a.filteredCounts(date, date)

	rows, err := a.db.Query(`SELECT sci_name, MAX(com_name), CAST(substr(time,1,2) AS INTEGER), COUNT(*), MAX(confidence), MAX(time)
		FROM detections WHERE date = ? GROUP BY sci_name, substr(time,1,2)`, date)
	if err != nil {
		fail(w, 500, err.Error())
		return
	}
	bySp := map[string]*speciesDay{}
	hourly := [24]int{}
	for rows.Next() {
		var sci, com, last string
		var hour, n int
		var mc float64
		if rows.Scan(&sci, &com, &hour, &n, &mc, &last) != nil || hour < 0 || hour > 23 {
			continue
		}
		sp := bySp[sci]
		if sp == nil {
			sp = &speciesDay{Sci: sci, Com: com}
			bySp[sci] = sp
		}
		sp.Hours[hour] += n
		sp.Count += n
		sp.MaxConf = max(sp.MaxConf, mc)
		if last > sp.Last {
			sp.Last = last
		}
		hourly[hour] += n
	}
	rows.Close()
	// Species seen for the very first time on this date.
	nrows, err := a.db.Query(`SELECT sci_name FROM detections GROUP BY sci_name HAVING MIN(date) = ?`, date)
	if err == nil {
		for nrows.Next() {
			var sci string
			if nrows.Scan(&sci) == nil && bySp[sci] != nil {
				bySp[sci].New = true
			}
		}
		nrows.Close()
	}
	list := make([]*speciesDay, 0, len(bySp))
	for _, sp := range bySp {
		list = append(list, sp)
	}
	sortSlice(list, func(x, y *speciesDay) bool {
		if x.Count != y.Count {
			return x.Count > y.Count
		}
		return x.Com < y.Com
	})
	out["species"] = list
	out["hourly"] = hourly
	recent, _ := queryDetections(a.db, `SELECT `+detCols+` FROM detections WHERE date = ? ORDER BY time DESC, id DESC LIMIT 8`, date)
	out["recent"] = recent
	writeJSON(w, 200, out)
}

// filteredCounts: how many sound snippets were filtered out per group (no audio, only counts).
func (a *App) filteredCounts(from, to string) map[string]int {
	out := map[string]int{"voice": 0, "sounds": 0, "noise": 0}
	rows, err := a.db.Query(`SELECT grp, COALESCE(SUM(count),0) FROM filtered WHERE date BETWEEN ? AND ? GROUP BY grp`, from, to)
	if err != nil {
		return out
	}
	defer rows.Close()
	for rows.Next() {
		var g string
		var n int
		if rows.Scan(&g, &n) == nil {
			out[g] = n
		}
	}
	return out
}

// handleDetections: filtered, keyset-paginated list (fast at any depth).
func (a *App) handleDetections(w http.ResponseWriter, r *http.Request) {
	q := r.URL.Query()
	where := []string{"1=1"}
	args := []any{}
	if d := q.Get("date"); validDate(d) {
		where = append(where, "date = ?")
		args = append(args, d)
	}
	if d := q.Get("from"); validDate(d) {
		where = append(where, "date >= ?")
		args = append(args, d)
	}
	if d := q.Get("to"); validDate(d) {
		where = append(where, "date <= ?")
		args = append(args, d)
	}
	if s := q.Get("sci"); s != "" {
		where = append(where, "sci_name = ?")
		args = append(args, s)
	}
	if s := strings.TrimSpace(q.Get("q")); s != "" {
		where = append(where, "(com_name LIKE ? OR sci_name LIKE ?)")
		args = append(args, "%"+s+"%", "%"+s+"%")
	}
	if c, err := strconv.ParseFloat(q.Get("min_conf"), 64); err == nil && c > 0 {
		where = append(where, "confidence >= ?")
		args = append(args, c)
	}
	if q.Get("audio") == "1" {
		where = append(where, "file IS NOT NULL")
	}
	order := "ts DESC, id DESC"
	if q.Get("sort") == "confidence" {
		order = "confidence DESC, id DESC"
	}
	if cur := q.Get("cursor"); cur != "" {
		// cursor = "<ts or conf>:<id>" of the last row on the previous page
		k, idStr, ok := strings.Cut(cur, ":")
		id, err1 := strconv.ParseInt(idStr, 10, 64)
		if ok && err1 == nil {
			if q.Get("sort") == "confidence" {
				if f, err := strconv.ParseFloat(k, 64); err == nil {
					where = append(where, "(confidence < ? OR (confidence = ? AND id < ?))")
					args = append(args, f, f, id)
				}
			} else if t, err := strconv.ParseInt(k, 10, 64); err == nil {
				where = append(where, "(ts < ? OR (ts = ? AND id < ?))")
				args = append(args, t, t, id)
			}
		}
	}
	limit := qInt(r, "limit", 60, 1, 500)
	items, err := queryDetections(a.db, `SELECT `+detCols+` FROM detections WHERE `+strings.Join(where, " AND ")+
		` ORDER BY `+order+` LIMIT ?`, append(args, limit+1)...)
	if err != nil {
		fail(w, 500, err.Error())
		return
	}
	next := ""
	if len(items) > limit {
		items = items[:limit]
		last := items[len(items)-1]
		if q.Get("sort") == "confidence" {
			next = fmt.Sprintf("%g:%d", last.Confidence, last.ID)
		} else {
			next = fmt.Sprintf("%d:%d", last.TS, last.ID)
		}
	}
	writeJSON(w, 200, map[string]any{"items": items, "next": next})
}

func (a *App) handleDetection(w http.ResponseWriter, r *http.Request) {
	id, _ := strconv.ParseInt(r.PathValue("id"), 10, 64)
	d, err := scanDetection(a.db.QueryRow(`SELECT `+detCols+` FROM detections WHERE id = ?`, id))
	if err != nil {
		fail(w, 404, "findes ikke")
		return
	}
	writeJSON(w, 200, d)
}

func (a *App) handleDeleteDetection(w http.ResponseWriter, r *http.Request) {
	id, _ := strconv.ParseInt(r.PathValue("id"), 10, 64)
	var file, spec sql.NullString
	if err := a.db.QueryRow(`SELECT file, spectrogram FROM detections WHERE id = ?`, id).Scan(&file, &spec); err != nil {
		fail(w, 404, "findes ikke")
		return
	}
	for _, f := range []sql.NullString{file, spec} {
		// Only our own clips are removed; imported files stay in the read-only folder.
		if f.Valid && strings.HasPrefix(f.String, "clips/") {
			os.Remove(filepath.Join(a.dataDir, filepath.Clean(f.String)))
			os.Remove(filepath.Join(a.dataDir, "spool", filepath.Clean(f.String))) // not moved to the share yet
		}
	}
	a.db.Exec(`DELETE FROM detections WHERE id = ?`, id)
	w.WriteHeader(http.StatusNoContent)
}

// handleDays lists days with detections (for the file view's date navigation).
func (a *App) handleDays(w http.ResponseWriter, r *http.Request) {
	rows, err := a.db.Query(`SELECT date, COUNT(*), COUNT(DISTINCT sci_name) FROM detections GROUP BY date ORDER BY date DESC LIMIT ?`,
		qInt(r, "limit", 400, 1, 5000))
	if err != nil {
		fail(w, 500, err.Error())
		return
	}
	defer rows.Close()
	type day struct {
		Date    string `json:"date"`
		Count   int    `json:"count"`
		Species int    `json:"species"`
	}
	out := []day{}
	for rows.Next() {
		var d day
		if rows.Scan(&d.Date, &d.Count, &d.Species) == nil {
			out = append(out, d)
		}
	}
	writeJSON(w, 200, out)
}

type speciesRow struct {
	Sci         string  `json:"sci"`
	Com         string  `json:"com"`
	Count       int     `json:"count"`
	First       string  `json:"first"`
	Last        string  `json:"last"`
	MaxConf     float64 `json:"max_conf"`
	BestID      int64   `json:"best_id"`
	Audio       string  `json:"audio,omitempty"`
	Spectrogram string  `json:"spectrogram,omitempty"`
}

func (a *App) handleSpecies(w http.ResponseWriter, r *http.Request) {
	from, to := qDate(r, "from", "0000-01-01"), qDate(r, "to", "9999-12-31")
	rows, err := a.db.Query(`
		WITH agg AS (
		  SELECT sci_name, COUNT(*) n, MIN(date) first, MAX(date || ' ' || time) last, MAX(confidence) mc
		  FROM detections WHERE date BETWEEN ? AND ? GROUP BY sci_name)
		SELECT agg.sci_name, d.com_name, agg.n, agg.first, agg.last, agg.mc, d.id, COALESCE(d.file,''), COALESCE(d.spectrogram,'')
		FROM agg JOIN detections d ON d.id = (
		  SELECT id FROM detections x WHERE x.sci_name = agg.sci_name AND x.date BETWEEN ? AND ?
		  ORDER BY (x.file IS NOT NULL) DESC, x.confidence DESC LIMIT 1)
		ORDER BY agg.n DESC`, from, to, from, to)
	if err != nil {
		fail(w, 500, err.Error())
		return
	}
	defer rows.Close()
	out := []speciesRow{}
	for rows.Next() {
		var s speciesRow
		var file, spec string
		if rows.Scan(&s.Sci, &s.Com, &s.Count, &s.First, &s.Last, &s.MaxConf, &s.BestID, &file, &spec) != nil {
			continue
		}
		if file != "" {
			s.Audio = "/media/" + file
		}
		if spec != "" {
			s.Spectrogram = "/media/" + spec
		}
		out = append(out, s)
	}
	writeJSON(w, 200, out)
}

func (a *App) handleSpeciesDetail(w http.ResponseWriter, r *http.Request) {
	sci := r.PathValue("sci")
	out := map[string]any{"sci": sci}
	var com, first, last string
	var n int
	var mc float64
	err := a.db.QueryRow(`SELECT MAX(com_name), COUNT(*), MIN(date), MAX(date || ' ' || time), MAX(confidence)
		FROM detections WHERE sci_name = ?`, sci).Scan(&com, &n, &first, &last, &mc)
	if err != nil || n == 0 {
		fail(w, 404, "ingen fund af denne art")
		return
	}
	out["com"], out["count"], out["first"], out["last"], out["max_conf"] = com, n, first, last, mc
	hours := [24]int{}
	months := [12]int{}
	rows, _ := a.db.Query(`SELECT CAST(substr(time,1,2) AS INTEGER), CAST(substr(date,6,2) AS INTEGER), COUNT(*)
		FROM detections WHERE sci_name = ? GROUP BY 1, 2`, sci)
	if rows != nil {
		for rows.Next() {
			var h, m, c int
			if rows.Scan(&h, &m, &c) == nil && h >= 0 && h < 24 && m >= 1 && m <= 12 {
				hours[h] += c
				months[m-1] += c
			}
		}
		rows.Close()
	}
	out["hours"], out["months"] = hours, months
	days := qInt(r, "days", 60, 7, 3660)
	since := time.Now().AddDate(0, 0, -days+1).Format("2006-01-02")
	daily := []map[string]any{}
	rows, _ = a.db.Query(`SELECT date, COUNT(*) FROM detections WHERE sci_name = ? AND date >= ? GROUP BY date ORDER BY date`, sci, since)
	if rows != nil {
		for rows.Next() {
			var d string
			var c int
			if rows.Scan(&d, &c) == nil {
				daily = append(daily, map[string]any{"date": d, "count": c})
			}
		}
		rows.Close()
	}
	out["daily"], out["since"] = daily, since
	best, _ := queryDetections(a.db, `SELECT `+detCols+` FROM detections WHERE sci_name = ? AND file IS NOT NULL ORDER BY confidence DESC LIMIT 6`, sci)
	out["best"] = best
	writeJSON(w, 200, out)
}

func (a *App) handleStats(w http.ResponseWriter, r *http.Request) {
	days := qInt(r, "days", 30, 7, 3660)
	since := time.Now().AddDate(0, 0, -days+1).Format("2006-01-02")
	daily := []map[string]any{}
	rows, err := a.db.Query(`SELECT date, COUNT(*), COUNT(DISTINCT sci_name) FROM detections WHERE date >= ? GROUP BY date ORDER BY date`, since)
	if err != nil {
		fail(w, 500, err.Error())
		return
	}
	for rows.Next() {
		var d string
		var c, s int
		if rows.Scan(&d, &c, &s) == nil {
			daily = append(daily, map[string]any{"date": d, "count": c, "species": s})
		}
	}
	rows.Close()
	top := []map[string]any{}
	rows, _ = a.db.Query(`SELECT sci_name, MAX(com_name), COUNT(*) FROM detections WHERE date >= ? GROUP BY sci_name ORDER BY 3 DESC LIMIT 15`, since)
	if rows != nil {
		for rows.Next() {
			var sci, com string
			var c int
			if rows.Scan(&sci, &com, &c) == nil {
				top = append(top, map[string]any{"sci": sci, "com": com, "count": c})
			}
		}
		rows.Close()
	}
	newest := []map[string]any{}
	rows, _ = a.db.Query(`SELECT sci_name, MAX(com_name), MIN(date) f FROM detections GROUP BY sci_name HAVING f >= ? ORDER BY f DESC LIMIT 20`, since)
	if rows != nil {
		for rows.Next() {
			var sci, com, f string
			if rows.Scan(&sci, &com, &f) == nil {
				newest = append(newest, map[string]any{"sci": sci, "com": com, "first": f})
			}
		}
		rows.Close()
	}
	hours := [24]int{}
	rows, _ = a.db.Query(`SELECT CAST(substr(time,1,2) AS INTEGER), COUNT(*) FROM detections WHERE date >= ? GROUP BY 1`, since)
	if rows != nil {
		for rows.Next() {
			var h, c int
			if rows.Scan(&h, &c) == nil && h >= 0 && h < 24 {
				hours[h] = c
			}
		}
		rows.Close()
	}
	writeJSON(w, 200, map[string]any{"since": since, "daily": daily, "top": top, "new_species": newest, "hours": hours,
		"filtered": a.filteredCounts(since, today())})
}

func (a *App) handleStreams(w http.ResponseWriter, r *http.Request) {
	type stream struct {
		Name    string   `json:"name"`
		Ready   bool     `json:"ready"`
		Readers int      `json:"readers"`
		Tracks  []string `json:"tracks"`
		Raw     bool     `json:"raw"`
	}
	out := []stream{}
	client := &http.Client{Timeout: 3 * time.Second}
	resp, err := client.Get(a.mtxAPI + "/v3/paths/list?itemsPerPage=200")
	if err == nil {
		defer resp.Body.Close()
		var body struct {
			Items []struct {
				Name    string            `json:"name"`
				Ready   bool              `json:"ready"`
				Tracks  []string          `json:"tracks"`
				Readers []json.RawMessage `json:"readers"`
			} `json:"items"`
		}
		if json.NewDecoder(resp.Body).Decode(&body) == nil {
			for _, it := range body.Items {
				out = append(out, stream{it.Name, it.Ready, len(it.Readers), it.Tracks, strings.HasSuffix(it.Name, "_raw")})
			}
		}
	}
	var analyzer json.RawMessage
	var raw string
	if a.db.QueryRow(`SELECT value FROM status WHERE key='analyzer'`).Scan(&raw) == nil {
		analyzer = json.RawMessage(raw)
	}
	var capture json.RawMessage
	if b, err := os.ReadFile(filepath.Join(a.dataDir, "capture.json")); err == nil && json.Valid(b) {
		capture = json.RawMessage(b)
	}
	resp2 := map[string]any{"streams": out, "hub_online": err == nil, "analyzer": analyzer, "capture": capture}
	if u := os.Getenv("MEDIA_USER"); u != "" && a.auth.role(r) == "admin" {
		// Only the administrator sees the stream credentials (for VLC, Home Assistant …).
		resp2["media"] = map[string]string{"user": u, "pass": os.Getenv("MEDIA_PASS")}
	}
	writeJSON(w, 200, resp2)
}

func (a *App) handleSystem(w http.ResponseWriter, r *http.Request) {
	var fs syscall.Statfs_t
	disk := map[string]any{}
	if syscall.Statfs(a.dataDir, &fs) == nil {
		disk["total"] = fs.Blocks * uint64(fs.Bsize)
		disk["free"] = fs.Bavail * uint64(fs.Bsize)
	}
	var dbSize int64
	for _, f := range []string{"birdnet.db", "birdnet.db-wal"} {
		if st, err := os.Stat(filepath.Join(a.dataDir, f)); err == nil {
			dbSize += st.Size()
		}
	}
	var analyzer json.RawMessage
	var raw string
	var updated int64
	if a.db.QueryRow(`SELECT value, updated FROM status WHERE key='analyzer'`).Scan(&raw, &updated) == nil {
		analyzer = json.RawMessage(raw)
	}
	var bw json.RawMessage
	var bwRaw string
	if a.db.QueryRow(`SELECT value FROM status WHERE key='birdweather'`).Scan(&bwRaw) == nil {
		bw = json.RawMessage(bwRaw)
	}
	hub := a.hubOnline()
	writeJSON(w, 200, map[string]any{
		"storage":        a.storage.info(a.db),
		"model":          modelInfo(a.db),
		"timezone":       time.Local.String(),
		"server_time":    time.Now().Format(time.RFC3339),
		"services":       a.serviceStates(hub),
		"birdweather":    bw,
		"version":        version,
		"uptime":         int(time.Since(a.started).Seconds()),
		"disk":           disk,
		"db_bytes":       dbSize,
		"clips_bytes":    a.usage.get(),
		"analyzer":       analyzer,
		"analyzer_seen":  updated,
		"mqtt":           a.ha.Status(),
		"legacy_mounted": a.importer.audioBase() != "" || a.importer.configFile() != "" || firstExisting(a.legacyDir, "birds.db", "scripts/birds.db", "BirdNET-Pi/scripts/birds.db") != "",
	})
}

func (a *App) handleLabels(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-cache")
	path := filepath.Join(a.dataDir, "labels.json")
	if _, err := os.Stat(path); err != nil {
		writeJSON(w, 200, []any{})
		return
	}
	w.Header().Set("Content-Type", "application/json")
	http.ServeFile(w, r, path)
}

func (a *App) handleGetSettings(w http.ResponseWriter, r *http.Request) {
	if a.auth.role(r) != "admin" {
		fail(w, http.StatusForbidden, "indstillinger er kun for administratoren")
		return
	}
	s, tag := a.settings.Get()
	w.Header().Set("ETag", tag)
	writeJSON(w, 200, s.Public())
}

func (a *App) handlePutSettings(w http.ResponseWriter, r *http.Request) {
	body, err := io.ReadAll(io.LimitReader(r.Body, 1<<20))
	if err != nil {
		fail(w, 400, "kunne ikke læse")
		return
	}
	s, tag, err := a.settings.Update(body, r.Header.Get("If-Match"))
	if errors.Is(err, errStale) {
		fail(w, http.StatusPreconditionFailed, "Indstillingerne er ændret et andet sted. Genindlæs og prøv igen.")
		return
	}
	if err != nil {
		fail(w, 400, "ugyldige indstillinger: "+err.Error())
		return
	}
	w.Header().Set("ETag", tag)
	writeJSON(w, 200, s.Public())
}

func (a *App) handleMQTTTest(w http.ResponseWriter, r *http.Request) {
	var cfg MQTTSettings
	if err := json.NewDecoder(io.LimitReader(r.Body, 1<<16)).Decode(&cfg); err != nil {
		fail(w, 400, "ugyldig forespørgsel")
		return
	}
	if cfg.Password == maskedSecret {
		cur, _ := a.settings.Get()
		cfg.Password = cur.MQTT.Password
	}
	if err := testMQTT(cfg); err != nil {
		fail(w, 502, err.Error())
		return
	}
	writeJSON(w, 200, map[string]string{"ok": "forbundet"})
}

func (a *App) handleImportStatus(w http.ResponseWriter, r *http.Request) {
	_, uploadErr := os.Stat(a.importer.uploadPath())
	writeJSON(w, 200, map[string]any{
		"job":      a.importer.Status(),
		"uploaded": uploadErr == nil,
		"folder":   firstExisting(a.legacyDir, "birds.db", "scripts/birds.db", "BirdNET-Pi/scripts/birds.db") != "",
	})
}

func (a *App) handleImportUpload(w http.ResponseWriter, r *http.Request) {
	r.Body = http.MaxBytesReader(w, r.Body, 4<<30)
	dst := a.importer.uploadPath()
	os.MkdirAll(filepath.Dir(dst), 0o755)
	f, err := os.Create(dst + ".part")
	if err != nil {
		fail(w, 500, err.Error())
		return
	}
	// The browser streams the raw file (no multipart parsing, constant memory).
	if _, err := io.Copy(f, r.Body); err != nil {
		f.Close()
		os.Remove(dst + ".part")
		fail(w, 400, "upload afbrudt: "+err.Error())
		return
	}
	f.Close()
	os.Rename(dst+".part", dst)
	p, err := a.importer.Preview("upload")
	if err != nil {
		os.Remove(dst)
		fail(w, 400, err.Error())
		return
	}
	writeJSON(w, 200, p)
}

func (a *App) handleImportPreview(w http.ResponseWriter, r *http.Request) {
	var body struct {
		Source string `json:"source"`
	}
	_ = json.NewDecoder(io.LimitReader(r.Body, 4096)).Decode(&body)
	p, err := a.importer.Preview(body.Source)
	if err != nil {
		fail(w, 400, err.Error())
		return
	}
	writeJSON(w, 200, p)
}

func (a *App) handleImportStart(w http.ResponseWriter, r *http.Request) {
	var opt ImportOptions
	if err := json.NewDecoder(io.LimitReader(r.Body, 4096)).Decode(&opt); err != nil {
		fail(w, 400, "ugyldig forespørgsel")
		return
	}
	if opt.Audio == "" {
		opt.Audio = "link"
	}
	if err := a.importer.Start(opt); err != nil {
		fail(w, 409, err.Error())
		return
	}
	writeJSON(w, 202, a.importer.Status())
}

func (a *App) handleExport(w http.ResponseWriter, r *http.Request) {
	from, to := qDate(r, "from", "0000-01-01"), qDate(r, "to", "9999-12-31")
	rows, err := a.db.Query(`SELECT date, time, sci_name, com_name, confidence, source, COALESCE(lat,''), COALESCE(lon,''), COALESCE(file,'')
		FROM detections WHERE date BETWEEN ? AND ? ORDER BY ts`, from, to)
	if err != nil {
		fail(w, 500, err.Error())
		return
	}
	defer rows.Close()
	w.Header().Set("Content-Type", "text/csv; charset=utf-8")
	w.Header().Set("Content-Disposition", `attachment; filename="birdnet-detections.csv"`)
	cw := csv.NewWriter(w)
	cw.Write([]string{"Date", "Time", "Sci_Name", "Com_Name", "Confidence", "Source", "Lat", "Lon", "File"})
	for rows.Next() {
		var d, t, s, c, src, lat, lon, f string
		var conf float64
		if rows.Scan(&d, &t, &s, &c, &conf, &src, &lat, &lon, &f) == nil {
			cw.Write([]string{d, t, s, c, strconv.FormatFloat(conf, 'f', 4, 64), src, lat, lon, f})
		}
	}
	cw.Flush()
}

// handleHA is a compact state for Home Assistant's RESTful sensor.
func (a *App) handleHA(w http.ResponseWriter, r *http.Request) {
	date := today()
	var n, s int
	_ = a.db.QueryRow(`SELECT COUNT(*), COUNT(DISTINCT sci_name) FROM detections WHERE date = ?`, date).Scan(&n, &s)
	out := map[string]any{"state": "", "today_detections": n, "today_species": s}
	if d, err := queryDetections(a.db, `SELECT `+detCols+` FROM detections ORDER BY ts DESC LIMIT 1`); err == nil && len(d) == 1 {
		out["state"] = d[0].Com
		out["last"] = a.ha.payload(d[0])
	}
	writeJSON(w, 200, out)
}

// modelInfo describes the BirdNET model the analyzer runs (it reports it in its status).
func modelInfo(db *sql.DB) map[string]string {
	info := map[string]string{"name": "BirdNET GLOBAL 6K", "version": "V2.4", "variant": "FP16"}
	if raw, _ := statusJSON(db, "analyzer"); raw != nil {
		var a struct {
			Model map[string]string `json:"model"`
		}
		if json.Unmarshal(raw, &a) == nil {
			for k, v := range a.Model {
				info[k] = v
			}
		}
	}
	return info
}

func envOr(k, def string) string {
	if v := os.Getenv(k); v != "" {
		return v
	}
	return def
}
