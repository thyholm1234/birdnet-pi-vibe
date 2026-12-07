package main

import (
	"bufio"
	"database/sql"
	"errors"
	"fmt"
	"io"
	"math"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"time"
)

// Importer brings detections, recordings and settings over from an old BirdNET-Pi.
//
// Old layout (inside the mounted folder, typically the old home folder):
//
//	BirdNET-Pi/scripts/birds.db                         table "detections"
//	BirdSongs/Extracted/By_Date/<date>/<Com_Name>/<File_Name>(.png)
//	BirdNET-Pi/birdnet.conf  or  /etc/birdnet/birdnet.conf
type Importer struct {
	db        *sql.DB
	dataDir   string
	legacyDir string
	settings  *SettingsStore

	mu  sync.Mutex
	job ImportJob
}

type ImportJob struct {
	State     string `json:"state"` // idle, running, done, error
	Total     int    `json:"total"`
	Done      int    `json:"done"`
	Imported  int    `json:"imported"`
	Skipped   int    `json:"skipped"`
	WithAudio int    `json:"with_audio"`
	Error     string `json:"error,omitempty"`
	Started   int64  `json:"started,omitempty"`
	Finished  int64  `json:"finished,omitempty"`
}

type ImportPreview struct {
	Database   string            `json:"database"`
	Rows       int               `json:"rows"`
	FirstDate  string            `json:"first_date"`
	LastDate   string            `json:"last_date"`
	Species    int               `json:"species"`
	AudioDir   string            `json:"audio_dir,omitempty"`
	AudioFound int               `json:"audio_found"`
	AudioCheck int               `json:"audio_checked"`
	Config     map[string]string `json:"config,omitempty"`
	ConfigFile string            `json:"config_file,omitempty"`
	Sample     []map[string]any  `json:"sample"`
}

type ImportOptions struct {
	Source        string `json:"source"` // "upload" or "folder"
	Audio         string `json:"audio"`  // "link", "copy" or "none"
	ApplySettings bool   `json:"apply_settings"`
}

func (im *Importer) uploadPath() string { return filepath.Join(im.dataDir, "import", "birds.db") }

func firstExisting(base string, rels ...string) string {
	for _, r := range rels {
		p := filepath.Join(base, r)
		if st, err := os.Stat(p); err == nil && !st.IsDir() {
			return p
		}
	}
	return ""
}

func firstDir(base string, rels ...string) string {
	for _, r := range rels {
		p := filepath.Join(base, r)
		if st, err := os.Stat(p); err == nil && st.IsDir() {
			return p
		}
	}
	return ""
}

func (im *Importer) sourceDB(source string) (string, error) {
	if source == "upload" {
		if _, err := os.Stat(im.uploadPath()); err != nil {
			return "", errors.New("ingen database er uploadet endnu")
		}
		return im.uploadPath(), nil
	}
	p := firstExisting(im.legacyDir, "birds.db", "scripts/birds.db", "BirdNET-Pi/scripts/birds.db")
	if p == "" {
		return "", fmt.Errorf("fandt ingen birds.db i den monterede mappe (%s)", im.legacyDir)
	}
	return p, nil
}

func (im *Importer) audioBase() string {
	d := firstDir(im.legacyDir, "Extracted/By_Date", "BirdSongs/Extracted/By_Date", "By_Date")
	if d == "" {
		return ""
	}
	return filepath.Dir(d) // the folder that contains By_Date
}

func (im *Importer) configFile() string {
	return firstExisting(im.legacyDir, "birdnet.conf", "BirdNET-Pi/birdnet.conf", "etc/birdnet/birdnet.conf", "thisrun.txt", "BirdNET-Pi/scripts/thisrun.txt")
}

func openLegacy(path string) (*sql.DB, error) {
	db, err := sql.Open("sqlite", "file:"+path+"?mode=ro&_pragma=busy_timeout(5000)")
	if err != nil {
		return nil, err
	}
	var n int
	if err := db.QueryRow(`SELECT COUNT(*) FROM sqlite_master WHERE type='table' AND name='detections'`).Scan(&n); err != nil || n == 0 {
		db.Close()
		return nil, errors.New("filen er ikke en BirdNET-Pi-database (mangler tabellen detections)")
	}
	return db, nil
}

func legacyRel(date, com, file string) string {
	com = strings.ReplaceAll(strings.ReplaceAll(com, "'", ""), " ", "_")
	return filepath.Join("By_Date", date, com, file)
}

func (im *Importer) Preview(source string) (*ImportPreview, error) {
	path, err := im.sourceDB(source)
	if err != nil {
		return nil, err
	}
	ldb, err := openLegacy(path)
	if err != nil {
		return nil, err
	}
	defer ldb.Close()
	p := &ImportPreview{Database: strings.TrimPrefix(path, im.dataDir), Sample: []map[string]any{}}
	_ = ldb.QueryRow(`SELECT COUNT(*), COALESCE(MIN(Date),''), COALESCE(MAX(Date),''), COUNT(DISTINCT Sci_Name) FROM detections`).
		Scan(&p.Rows, &p.FirstDate, &p.LastDate, &p.Species)
	rows, err := ldb.Query(`SELECT COALESCE(Date,''), COALESCE(Time,''), Sci_Name, Com_Name, COALESCE(Confidence,0), COALESCE(File_Name,'') FROM detections ORDER BY Date DESC, Time DESC LIMIT 200`)
	if err == nil {
		base := im.audioBase()
		p.AudioDir = strings.TrimPrefix(base, im.legacyDir)
		for rows.Next() {
			var date, tm, sci, com, file string
			var conf float64
			if rows.Scan(&date, &tm, &sci, &com, &conf, &file) != nil {
				continue
			}
			if len(p.Sample) < 8 {
				p.Sample = append(p.Sample, map[string]any{"date": date, "time": tm, "sci": sci, "com": com, "confidence": conf})
			}
			if base != "" && file != "" {
				p.AudioCheck++
				if _, err := os.Stat(filepath.Join(base, legacyRel(date, com, file))); err == nil {
					p.AudioFound++
				}
			}
		}
		rows.Close()
	}
	if cf := im.configFile(); cf != "" {
		p.ConfigFile = strings.TrimPrefix(cf, im.legacyDir)
		p.Config = parseConf(cf)
		for _, k := range []string{"FLICKR_API_KEY"} { // secrets never go to the browser
			if p.Config[k] != "" {
				p.Config[k] = maskedSecret
			}
		}
		if n := len(readLines(firstExisting(im.legacyDir, "apprise.txt", "BirdNET-Pi/apprise.txt"))); n > 0 {
			p.Config["APPRISE_URLS"] = fmt.Sprintf("%d adresse(r)", n)
		}
		if n := len(readList(firstExisting(im.legacyDir, "whitelist_species_list.txt", "BirdNET-Pi/whitelist_species_list.txt"))); n > 0 {
			p.Config["WHITELIST"] = fmt.Sprintf("%d arter", n)
		}
	}
	return p, nil
}

func parseConf(path string) map[string]string {
	out := map[string]string{}
	f, err := os.Open(path)
	if err != nil {
		return out
	}
	defer f.Close()
	keep := map[string]bool{"SITE_NAME": true, "LATITUDE": true, "LONGITUDE": true, "CONFIDENCE": true,
		"SENSITIVITY": true, "OVERLAP": true, "SF_THRESH": true, "DATABASE_LANG": true, "EXTRACTION_LENGTH": true,
		"AUDIOFMT": true, "FULL_DISK": true, "PRIVACY_THRESHOLD": true, "BIRDNETPI_URL": true, "HEARTBEAT_URL": true,
		"FLICKR_API_KEY": true, "FLICKR_FILTER_EMAIL": true, "FREQSHIFT_PITCH": true, "RAW_SPECTROGRAM": true,
		"APPRISE_NOTIFICATION_TITLE": true, "APPRISE_NOTIFICATION_BODY": true, "APPRISE_NOTIFY_EACH_DETECTION": true,
		"APPRISE_NOTIFY_NEW_SPECIES": true, "APPRISE_NOTIFY_NEW_SPECIES_EACH_DAY": true, "APPRISE_WEEKLY_REPORT": true,
		"APPRISE_MINIMUM_SECONDS_BETWEEN_NOTIFICATIONS_PER_SPECIES": true, "APPRISE_ONLY_NOTIFY_SPECIES_NAMES": true,
		"APPRISE_ONLY_NOTIFY_SPECIES_NAMES_2": true}
	sc := bufio.NewScanner(f)
	for sc.Scan() {
		line := strings.TrimSpace(sc.Text())
		k, v, ok := strings.Cut(line, "=")
		if !ok || strings.HasPrefix(line, "#") || !keep[k] {
			continue
		}
		v = strings.Trim(strings.TrimSpace(v), `"'`)
		if v != "" {
			out[k] = v
		}
	}
	return out
}

func (im *Importer) Status() ImportJob {
	im.mu.Lock()
	defer im.mu.Unlock()
	return im.job
}

func (im *Importer) Start(opt ImportOptions) error {
	im.mu.Lock()
	if im.job.State == "running" {
		im.mu.Unlock()
		return errors.New("en import kører allerede")
	}
	path, err := im.sourceDB(opt.Source)
	if err != nil {
		im.mu.Unlock()
		return err
	}
	im.job = ImportJob{State: "running", Started: time.Now().Unix()}
	im.mu.Unlock()
	go func() {
		err := im.run(path, opt)
		im.mu.Lock()
		im.job.Finished = time.Now().Unix()
		if err != nil {
			im.job.State, im.job.Error = "error", err.Error()
		} else {
			im.job.State = "done"
		}
		im.mu.Unlock()
	}()
	return nil
}

func (im *Importer) applyConfig() {
	cf := im.configFile()
	if cf == "" {
		return
	}
	c := parseConf(cf)
	patch := map[string]any{}
	num := func(k string) (float64, bool) {
		f, err := strconv.ParseFloat(c[k], 64)
		return f, err == nil
	}
	if v := c["SITE_NAME"]; v != "" {
		patch["site_name"] = v
	}
	if f, ok := num("LATITUDE"); ok {
		patch["latitude"] = f
	}
	if f, ok := num("LONGITUDE"); ok {
		patch["longitude"] = f
	}
	if f, ok := num("CONFIDENCE"); ok {
		patch["confidence"] = f
	}
	if f, ok := num("SENSITIVITY"); ok {
		patch["sensitivity"] = f
	}
	if f, ok := num("OVERLAP"); ok {
		patch["overlap"] = f
	}
	if f, ok := num("SF_THRESH"); ok {
		patch["sf_thresh"] = f
	}
	if f, ok := num("EXTRACTION_LENGTH"); ok && f > 0 {
		patch["clip_seconds"] = f
	}
	if v := c["DATABASE_LANG"]; v != "" {
		patch["language"] = v
	}
	// Settings that map one-to-one onto the new options.
	if v := strings.ToLower(c["AUDIOFMT"]); v == "mp3" || v == "flac" || v == "wav" || v == "ogg" {
		patch["audio_format"] = v
	} else if v == "aac" {
		patch["audio_format"] = "mp3" // not offered here
	}
	if v := strings.ToLower(c["FULL_DISK"]); v == "purge" || v == "keep" {
		patch["full_disk"] = v
	}
	// BirdNET-Pi's PRIVACY_THRESHOLD is a percentage from 0 to 3 (0 = off, higher = stricter). Ours is a
	// confidence limit (lower = stricter): 1 → 0.4, 2 → 0.3, 3 → 0.2.
	if f, ok := num("PRIVACY_THRESHOLD"); ok {
		g := map[string]any{"enabled": f > 0}
		if f > 0 {
			g["threshold"] = math.Max(0.1, math.Min(0.5, 0.5-0.1*f))
		}
		patch["noise_filter"] = map[string]any{"human_voice": g}
	}
	if v := c["BIRDNETPI_URL"]; v != "" {
		patch["public_url"] = v
	}
	if v := c["HEARTBEAT_URL"]; v != "" {
		patch["heartbeat_url"] = v
	}
	if v := c["FLICKR_API_KEY"]; v != "" {
		patch["flickr_api_key"] = v
		patch["image_source"] = "flickr"
		if u := c["FLICKR_FILTER_EMAIL"]; u != "" {
			patch["flickr_user"] = u
		}
	}
	if f, ok := num("FREQSHIFT_PITCH"); ok && f != 0 {
		// BirdNET-Pi counts in cents (e.g. -1500); small numbers are taken as semitones already.
		semis := abs(f)
		if semis > 12 {
			semis /= 100
		}
		patch["freqshift"] = map[string]any{"enabled": true, "pitch_semitones": -semis}
	}
	if v := c["RAW_SPECTROGRAM"]; v != "" {
		patch["minimal_spectrograms"] = v == "1"
	}
	notif := map[string]any{}
	flag := func(k, key string) {
		if v, ok := c[k]; ok {
			notif[key] = v == "1"
		}
	}
	if v := c["APPRISE_NOTIFICATION_TITLE"]; v != "" {
		notif["title"] = convertVars(v)
	}
	if v := c["APPRISE_NOTIFICATION_BODY"]; v != "" {
		notif["body"] = convertVars(v)
	}
	flag("APPRISE_NOTIFY_EACH_DETECTION", "each_detection")
	flag("APPRISE_NOTIFY_NEW_SPECIES", "new_species")
	flag("APPRISE_NOTIFY_NEW_SPECIES_EACH_DAY", "new_species_today")
	flag("APPRISE_WEEKLY_REPORT", "weekly_report")
	if f, ok := num("APPRISE_MINIMUM_SECONDS_BETWEEN_NOTIFICATIONS_PER_SPECIES"); ok && f >= 0 {
		notif["min_seconds_per_species"] = int(f)
	}
	if v := c["APPRISE_ONLY_NOTIFY_SPECIES_NAMES"]; v != "" {
		notif["only_species"] = splitNames(v)
	}
	if v := c["APPRISE_ONLY_NOTIFY_SPECIES_NAMES_2"]; v != "" {
		notif["exclude_species"] = splitNames(v)
	}
	if urls := readLines(firstExisting(im.legacyDir, "apprise.txt", "BirdNET-Pi/apprise.txt")); len(urls) > 0 {
		notif["apprise_urls"] = urls
		notif["enabled"] = true
	}
	if len(notif) > 0 {
		patch["notifications"] = notif
	}
	if wl := readList(firstExisting(im.legacyDir, "whitelist_species_list.txt", "BirdNET-Pi/whitelist_species_list.txt")); len(wl) > 0 {
		patch["whitelist"] = wl
	}
	if inc := readList(firstExisting(im.legacyDir, "include_species_list.txt", "BirdNET-Pi/include_species_list.txt")); len(inc) > 0 {
		patch["include"] = inc
	}
	if exc := readList(firstExisting(im.legacyDir, "exclude_species_list.txt", "BirdNET-Pi/exclude_species_list.txt")); len(exc) > 0 {
		patch["exclude"] = exc
	}
	raw, _ := jsonMarshal(patch)
	_, _, _ = im.settings.Update(raw, "")
}

func abs(f float64) float64 {
	if f < 0 {
		return -f
	}
	return f
}

// convertVars: BirdNET-Pi writes $comname etc. like we do; this only trims stray quotes.
func convertVars(v string) string { return strings.TrimSpace(v) }

func splitNames(v string) []string {
	var out []string
	for _, n := range strings.Split(v, ",") {
		if n = strings.TrimSpace(n); n != "" {
			out = append(out, n)
		}
	}
	return out
}

// readLines returns the non-empty, non-comment lines of a text file.
func readLines(path string) []string {
	if path == "" {
		return nil
	}
	data, err := os.ReadFile(path)
	if err != nil {
		return nil
	}
	var out []string
	for _, l := range strings.Split(string(data), "\n") {
		if l = strings.TrimSpace(l); l != "" && !strings.HasPrefix(l, "#") {
			out = append(out, l)
		}
	}
	return out
}

// Old species lists hold "Sci_Common" lines; we keep the scientific name.
func readList(path string) []string {
	if path == "" {
		return nil
	}
	data, err := os.ReadFile(path)
	if err != nil {
		return nil
	}
	var out []string
	for _, l := range strings.Split(string(data), "\n") {
		l = strings.TrimSpace(l)
		if sci, _, _ := strings.Cut(l, "_"); sci != "" {
			out = append(out, sci)
		}
	}
	return out
}

func parseLegacyTime(date, tm string, loc *time.Location) (string, time.Time, bool) {
	for _, layout := range []string{"2006-01-02 15:04:05", "01/02/2006 15:04:05", "2006-01-02 15:04"} {
		if t, err := time.ParseInLocation(layout, strings.TrimSpace(date)+" "+strings.TrimSpace(tm), loc); err == nil {
			return t.Format("2006-01-02"), t, true
		}
	}
	return "", time.Time{}, false
}

func (im *Importer) run(path string, opt ImportOptions) error {
	if opt.ApplySettings && opt.Source == "folder" {
		im.applyConfig()
	}
	ldb, err := openLegacy(path)
	if err != nil {
		return err
	}
	defer ldb.Close()
	var total int
	_ = ldb.QueryRow(`SELECT COUNT(*) FROM detections`).Scan(&total)
	im.mu.Lock()
	im.job.Total = total
	im.mu.Unlock()

	base := ""
	if opt.Source == "folder" && opt.Audio != "none" {
		base = im.audioBase()
	}
	rows, err := ldb.Query(`SELECT COALESCE(Date,''), COALESCE(Time,''), COALESCE(Sci_Name,''), COALESCE(Com_Name,''),
		COALESCE(Confidence,0), Lat, Lon, Cutoff, Week, Sens, Overlap, COALESCE(File_Name,'') FROM detections`)
	if err != nil {
		return err
	}
	defer rows.Close()

	tx, err := im.db.Begin()
	if err != nil {
		return err
	}
	stmt, err := tx.Prepare(`INSERT OR IGNORE INTO detections
		(ts, date, time, sci_name, com_name, confidence, source, lat, lon, cutoff, week, sens, overlap, file, spectrogram, legacy)
		VALUES (?,?,?,?,?,?, 'legacy', ?,?,?,?,?,?,?,?,1)`)
	if err != nil {
		tx.Rollback()
		return err
	}
	n, imported, skipped, withAudio := 0, 0, 0, 0
	flush := func(final bool) error {
		stmt.Close()
		if err := tx.Commit(); err != nil {
			return err
		}
		im.mu.Lock()
		im.job.Done, im.job.Imported, im.job.Skipped, im.job.WithAudio = n, imported, skipped, withAudio
		im.mu.Unlock()
		if final {
			return nil
		}
		if tx, err = im.db.Begin(); err != nil {
			return err
		}
		stmt, err = tx.Prepare(`INSERT OR IGNORE INTO detections
		(ts, date, time, sci_name, com_name, confidence, source, lat, lon, cutoff, week, sens, overlap, file, spectrogram, legacy)
		VALUES (?,?,?,?,?,?, 'legacy', ?,?,?,?,?,?,?,?,1)`)
		return err
	}
	for rows.Next() {
		var date, tm, sci, com, file string
		var conf float64
		var lat, lon, cutoff, sens, overlap sql.NullFloat64
		var week sql.NullInt64
		if err := rows.Scan(&date, &tm, &sci, &com, &conf, &lat, &lon, &cutoff, &week, &sens, &overlap, &file); err != nil {
			skipped++
			n++
			continue
		}
		n++
		day, t, ok := parseLegacyTime(date, tm, time.Local)
		if !ok || sci == "" {
			skipped++
			continue
		}
		var audio, spec any
		if base != "" && file != "" {
			rel := legacyRel(date, com, file)
			if _, err := os.Stat(filepath.Join(base, rel)); err == nil {
				switch opt.Audio {
				case "copy":
					if err := copyFile(filepath.Join(base, rel), filepath.Join(im.dataDir, "clips", "legacy", rel)); err == nil {
						audio = filepath.Join("clips", "legacy", rel)
						if copyFile(filepath.Join(base, rel+".png"), filepath.Join(im.dataDir, "clips", "legacy", rel+".png")) == nil {
							spec = filepath.Join("clips", "legacy", rel+".png")
						}
					}
				default: // link: play straight from the read-only mount
					audio = filepath.Join("legacy", rel)
					if _, err := os.Stat(filepath.Join(base, rel+".png")); err == nil {
						spec = filepath.Join("legacy", rel+".png")
					}
				}
			}
		}
		if audio != nil {
			withAudio++
		}
		res, err := stmt.Exec(t.Unix(), day, t.Format("15:04:05"), sci, com, conf,
			nullF(lat), nullF(lon), nullF(cutoff), nullI(week), nullF(sens), nullF(overlap), audio, spec)
		if err != nil {
			skipped++
		} else if k, _ := res.RowsAffected(); k == 1 {
			imported++
		} else {
			skipped++ // already imported
		}
		if n%2000 == 0 {
			if err := flush(false); err != nil {
				return err
			}
		}
	}
	return flush(true)
}

func nullF(v sql.NullFloat64) any {
	if v.Valid {
		return v.Float64
	}
	return nil
}

func nullI(v sql.NullInt64) any {
	if v.Valid {
		return v.Int64
	}
	return nil
}

func copyFile(src, dst string) error {
	in, err := os.Open(src)
	if err != nil {
		return err
	}
	defer in.Close()
	if err := os.MkdirAll(filepath.Dir(dst), 0o755); err != nil {
		return err
	}
	if _, err := os.Stat(dst); err == nil {
		return nil
	}
	out, err := os.Create(dst + ".part")
	if err != nil {
		return err
	}
	if _, err := io.Copy(out, in); err != nil {
		out.Close()
		os.Remove(dst + ".part")
		return err
	}
	if err := out.Close(); err != nil {
		return err
	}
	return os.Rename(dst+".part", dst)
}
