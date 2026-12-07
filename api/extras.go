package main

import (
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync/atomic"
	"time"
)

// ------------------------------------------------------------ log level --

// logLevel: 0 = error, 1 = info (default), 2 = debug. Set from the settings.
var logLevel atomic.Int32

func setLogLevel(s Settings) {
	switch s.LogLevel {
	case "error":
		logLevel.Store(0)
	case "debug":
		logLevel.Store(2)
	default:
		logLevel.Store(1)
	}
}

func infof(format string, a ...any) {
	if logLevel.Load() >= 1 {
		log.Printf(format, a...)
	}
}

func debugf(format string, a ...any) {
	if logLevel.Load() >= 2 {
		log.Printf("debug: "+format, a...)
	}
}

// --------------------------------------------------- images from Flickr --

const imageSchema = `CREATE TABLE IF NOT EXISTS image_cache (
  sci TEXT PRIMARY KEY, src TEXT NOT NULL, page TEXT NOT NULL, credit TEXT NOT NULL, fetched INTEGER NOT NULL)`

const (
	imageTTL     = 30 * 24 * time.Hour
	imageMissTTL = 24 * time.Hour
)

type flickrImage struct {
	Src    string `json:"src"`
	Page   string `json:"page"`
	Credit string `json:"credit"`
}

// handleImage looks a species up on Flickr with the stored key, so the key never reaches the
// browser. Answers (and misses) are cached in SQLite.
func (a *App) handleImage(w http.ResponseWriter, r *http.Request) {
	s, _ := a.settings.Get()
	sci := strings.TrimSpace(r.PathValue("sci"))
	if s.ImageSource != "flickr" || s.FlickrAPIKey == "" || sci == "" || len(sci) > 120 {
		fail(w, http.StatusNotFound, "billedkilden er ikke Flickr")
		return
	}
	// The cache key includes the filter, so changing the Flickr user does not serve old pictures.
	key := sci + "|" + s.FlickrUser
	var img flickrImage
	var fetched int64
	err := a.db.QueryRow(`SELECT src, page, credit, fetched FROM image_cache WHERE sci = ?`, key).Scan(&img.Src, &img.Page, &img.Credit, &fetched)
	if err == nil {
		age := time.Since(time.Unix(fetched, 0))
		if img.Src == "" && age < imageMissTTL {
			fail(w, http.StatusNotFound, "intet billede")
			return
		}
		if img.Src != "" && age < imageTTL {
			w.Header().Set("Cache-Control", "private, max-age=86400")
			writeJSON(w, 200, img)
			return
		}
	}
	got, err := flickrLookup(s, sci)
	if err != nil {
		debugf("flickr %s: %v", sci, err)
		fail(w, http.StatusBadGateway, "Flickr svarer ikke")
		return
	}
	a.db.Exec(`INSERT INTO image_cache(sci, src, page, credit, fetched) VALUES(?,?,?,?,?)
		ON CONFLICT(sci) DO UPDATE SET src=excluded.src, page=excluded.page, credit=excluded.credit, fetched=excluded.fetched`,
		key, got.Src, got.Page, got.Credit, time.Now().Unix())
	if got.Src == "" {
		fail(w, http.StatusNotFound, "intet billede")
		return
	}
	w.Header().Set("Cache-Control", "private, max-age=86400")
	writeJSON(w, 200, got)
}

var flickrClient = &http.Client{Timeout: 8 * time.Second}

func flickrCall(params url.Values, out any) error {
	params.Set("format", "json")
	params.Set("nojsoncallback", "1")
	resp, err := flickrClient.Get("https://api.flickr.com/services/rest/?" + params.Encode())
	if err != nil {
		return errors.New("kunne ikke nå Flickr")
	}
	defer resp.Body.Close()
	return json.NewDecoder(io.LimitReader(resp.Body, 1<<20)).Decode(out)
}

func flickrLookup(s Settings, sci string) (flickrImage, error) {
	q := url.Values{
		"method": {"flickr.photos.search"}, "api_key": {s.FlickrAPIKey}, "text": {sci}, "sort": {"relevance"},
		"per_page": {"1"}, "content_type": {"1"}, "media": {"photos"}, "safe_search": {"1"},
		"license": {"1,2,3,4,5,6,9,10"}, // Creative Commons and public domain only
		"extras":  {"url_m,owner_name,license"},
	}
	if u := s.FlickrUser; u != "" {
		if strings.Contains(u, "@") { // BirdNET-Pi used an e-mail address: resolve it to a user id
			var f struct {
				Stat string `json:"stat"`
				User struct {
					NSID string `json:"nsid"`
				} `json:"user"`
			}
			if err := flickrCall(url.Values{"method": {"flickr.people.findByEmail"}, "api_key": {s.FlickrAPIKey}, "find_email": {u}}, &f); err == nil && f.User.NSID != "" {
				u = f.User.NSID
			}
		}
		q.Set("user_id", u)
		q.Del("license") // a person's own photos: no licence filter
	}
	var res struct {
		Stat    string `json:"stat"`
		Message string `json:"message"`
		Photos  struct {
			Photo []struct {
				ID        string `json:"id"`
				Owner     string `json:"owner"`
				OwnerName string `json:"ownername"`
				URLM      string `json:"url_m"`
			} `json:"photo"`
		} `json:"photos"`
	}
	if err := flickrCall(q, &res); err != nil {
		return flickrImage{}, err
	}
	if res.Stat != "ok" {
		return flickrImage{}, fmt.Errorf("flickr: %s", res.Message)
	}
	if len(res.Photos.Photo) == 0 || !strings.HasPrefix(res.Photos.Photo[0].URLM, "https://live.staticflickr.com/") {
		return flickrImage{}, nil
	}
	p := res.Photos.Photo[0]
	return flickrImage{Src: p.URLM, Page: fmt.Sprintf("https://www.flickr.com/photos/%s/%s", p.Owner, p.ID), Credit: "Foto: " + p.OwnerName + " / Flickr"}, nil
}

// ------------------------------------------------- analyzer round trips --

func statusJSON(db *sql.DB, key string) (json.RawMessage, int64) {
	var raw string
	var updated int64
	if db.QueryRow(`SELECT value, updated FROM status WHERE key = ?`, key).Scan(&raw, &updated) != nil || !json.Valid([]byte(raw)) {
		return nil, 0
	}
	return json.RawMessage(raw), updated
}

// handleSpeciesFilter returns the species that pass the location filter right now; the
// analyzer computes the list and publishes it in the status table.
func (a *App) handleSpeciesFilter(w http.ResponseWriter, r *http.Request) {
	raw, updated := statusJSON(a.db, "species_filter")
	s, _ := a.settings.Get()
	out := map[string]any{"updated": updated, "has_location": s.Latitude != nil && s.Longitude != nil, "sf_thresh": s.SFThresh}
	if raw != nil {
		var f map[string]any
		if json.Unmarshal(raw, &f) == nil {
			for k, v := range f {
				out[k] = v
			}
		}
	}
	writeJSON(w, 200, out)
}

// handleNotifyTest asks the analyzer (which has Apprise) to send a test message and waits for the answer.
func (a *App) handleNotifyTest(w http.ResponseWriter, r *http.Request) {
	s, _ := a.settings.Get()
	if len(s.Notifications.AppriseURLs) == 0 {
		fail(w, http.StatusBadRequest, "Tilføj mindst én Apprise-adresse og gem først.")
		return
	}
	id := strconv.FormatInt(time.Now().UnixNano(), 10)
	req, _ := json.Marshal(map[string]string{"id": id})
	if _, err := a.db.Exec(`INSERT INTO status(key, value, updated) VALUES('notify_test_request', ?, ?)
		ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated=excluded.updated`, string(req), time.Now().Unix()); err != nil {
		fail(w, 500, err.Error())
		return
	}
	deadline := time.Now().Add(20 * time.Second)
	for time.Now().Before(deadline) {
		time.Sleep(500 * time.Millisecond)
		raw, _ := statusJSON(a.db, "notify_test_result")
		var res struct {
			ID    string `json:"id"`
			OK    bool   `json:"ok"`
			Error string `json:"error"`
		}
		if raw != nil && json.Unmarshal(raw, &res) == nil && res.ID == id {
			if !res.OK {
				fail(w, http.StatusBadGateway, res.Error)
				return
			}
			writeJSON(w, 200, map[string]string{"ok": "sendt"})
			return
		}
	}
	fail(w, http.StatusGatewayTimeout, "Genkenderen svarede ikke. Kører den?")
}

// -------------------------------------------------------------- services --

// serviceStates: when each part of the stack was last seen.
func (a *App) serviceStates(hubOnline bool) map[string]map[string]any {
	now := time.Now().Unix()
	mk := func(ok bool, seen int64) map[string]any { return map[string]any{"ok": ok, "seen": seen} }
	out := map[string]map[string]any{"api": mk(true, now)}
	_, upd := statusJSON(a.db, "analyzer")
	out["analyzer"] = mk(upd > 0 && now-upd < 90, upd)
	var capSeen int64
	if st, err := os.Stat(filepath.Join(a.dataDir, "capture.json")); err == nil {
		capSeen = st.ModTime().Unix()
	}
	out["capture"] = mk(capSeen > 0 && now-capSeen < 300, capSeen)
	seen := int64(0)
	if hubOnline {
		seen = now
	}
	out["mediamtx"] = mk(hubOnline, seen)
	return out
}

func (a *App) hubOnline() bool {
	c := &http.Client{Timeout: 2 * time.Second}
	resp, err := c.Get(a.mtxAPI + "/v3/paths/list?itemsPerPage=1")
	if err != nil {
		return false
	}
	resp.Body.Close()
	return resp.StatusCode == 200
}

// shortHash is handy for cache keys in logs without exposing secrets.
func shortHash(s string) string {
	h := sha256.Sum256([]byte(s))
	return hex.EncodeToString(h[:4])
}
