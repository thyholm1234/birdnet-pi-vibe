package main

import (
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"errors"
	"math"
	"os"
	"slices"
	"strings"
	"sync"
	"time"
)

// Settings is the single document shared with the analyzer (table settings, key "config").
type Settings struct {
	SiteName    string   `json:"site_name"`
	Latitude    *float64 `json:"latitude"`
	Longitude   *float64 `json:"longitude"`
	Confidence  float64  `json:"confidence"`
	Sensitivity float64  `json:"sensitivity"`
	Overlap     float64  `json:"overlap"`
	SFThresh    float64  `json:"sf_thresh"`
	// PrivacyFilter/PrivacyThreshold are the old single-group filter. They are only read to migrate
	// old documents into NoiseFilter (see newSettingsStore); the analyzer uses NoiseFilter.
	PrivacyFilter    bool          `json:"privacy_filter"`
	PrivacyThreshold float64       `json:"privacy_threshold"`
	ClipSeconds      float64       `json:"clip_seconds"`
	Language         string        `json:"language"`
	Include          []string      `json:"include"`
	Exclude          []string      `json:"exclude"`
	AutoStreams      bool          `json:"auto_streams"`
	Streams          []StreamEntry `json:"streams"`
	RetentionDays    int           `json:"retention_days"`
	KeepBest         int           `json:"keep_best"`
	MinFreeGB        float64       `json:"min_free_gb"`
	// ShowImages is kept in the JSON for older clients. It is derived from ImageSource
	// (image_source != "none"); a patch that only carries show_images is mapped to image_source.
	ShowImages          bool                 `json:"show_images"`
	SetupDone           bool                 `json:"setup_done"`
	MQTT                MQTTSettings         `json:"mqtt"`
	BirdWeather         BirdWeatherSettings  `json:"birdweather"`
	AudioFormat         string               `json:"audio_format"`  // mp3, ogg, flac, wav
	AudioBitrate        int                  `json:"audio_bitrate"` // kbit/s, mp3 and ogg only
	FullDisk            string               `json:"full_disk"`     // purge or keep
	PublicURL           string               `json:"public_url"`
	MinimalSpectrograms bool                 `json:"minimal_spectrograms"`
	FreqShift           FreqShiftSettings    `json:"freqshift"`
	HeartbeatURL        string               `json:"heartbeat_url"`
	LogLevel            string               `json:"log_level"` // error, info, debug
	Whitelist           []string             `json:"whitelist"`
	ImageSource         string               `json:"image_source"` // wikipedia, flickr, none
	FlickrAPIKey        string               `json:"flickr_api_key"`
	FlickrUser          string               `json:"flickr_user"`
	Notifications       NotificationSettings `json:"notifications"`
	NoiseFilter         NoiseFilterSettings  `json:"noise_filter"`
	DBBackup            bool                 `json:"db_backup"` // nightly copy of the database next to the clips
	// Access: who may view the app (open, viewer, private). The hashes are never sent to a browser and are
	// only changed through /api/access, never through PUT /api/settings.
	Access      string `json:"access"`
	ViewerHash  string `json:"viewer_hash"`
	HATokenHash string `json:"ha_token_hash"`
	ViewerSet   bool   `json:"viewer_set,omitempty"`   // computed for the browser
	HATokenSet  bool   `json:"ha_token_set,omitempty"` // computed for the browser
}

// NoiseFilterGroup is one family of sounds the analyzer filters out.
type NoiseFilterGroup struct {
	Enabled   bool     `json:"enabled"`
	Threshold float64  `json:"threshold"`
	Classes   []string `json:"classes,omitempty"` // only for other_noise
}

// NoiseFilterSettings: keep human voices, human sounds and other noise out of recordings.
type NoiseFilterSettings struct {
	HumanVoice   NoiseFilterGroup `json:"human_voice"`
	HumanSounds  NoiseFilterGroup `json:"human_sounds"`
	OtherNoise   NoiseFilterGroup `json:"other_noise"`
	Action       string           `json:"action"` // drop, no_audio
	GuardSeconds float64          `json:"guard_seconds"`
	MuteLive     bool             `json:"mute_live"`
}

var defaultNoiseClasses = []string{"Engine", "Siren", "Gun", "Power tools", "Fireworks", "Dog"}

// FreqShiftSettings: lower the pitch of the live sound in the browser (hearing accessibility).
type FreqShiftSettings struct {
	Enabled        bool    `json:"enabled"`
	PitchSemitones float64 `json:"pitch_semitones"`
}

// NotificationSettings: messages sent by the analyzer through Apprise.
type NotificationSettings struct {
	Enabled           bool     `json:"enabled"`
	AppriseURLs       []string `json:"apprise_urls"`
	Title             string   `json:"title"`
	Body              string   `json:"body"`
	EachDetection     bool     `json:"each_detection"`
	NewSpecies        bool     `json:"new_species"`
	NewSpeciesToday   bool     `json:"new_species_today"`
	WeeklyReport      bool     `json:"weekly_report"`
	MinSecondsPerSpec int      `json:"min_seconds_per_species"`
	OnlySpecies       []string `json:"only_species"`
	ExcludeSpecies    []string `json:"exclude_species"`
}

// BirdWeatherSettings: share soundscapes and detections with BirdWeather (the analyzer uploads).
type BirdWeatherSettings struct {
	Enabled bool   `json:"enabled"`
	Token   string `json:"token"`
}

type StreamEntry struct {
	Name    string `json:"name"`
	URL     string `json:"url"`
	Enabled bool   `json:"enabled"`
}

type MQTTSettings struct {
	Enabled   bool   `json:"enabled"`
	URL       string `json:"url"`
	Username  string `json:"username"`
	Password  string `json:"password"`
	Topic     string `json:"topic"`
	Discovery string `json:"discovery"`
}

func defaultSettings() Settings {
	lang := os.Getenv("LANGUAGE")
	if lang == "" {
		lang = "da"
	}
	return Settings{
		Confidence: 0.7, Sensitivity: 1.25, Overlap: 0, SFThresh: 0.03,
		PrivacyFilter: true, PrivacyThreshold: 0.3, ClipSeconds: 6, Language: lang,
		Include: []string{}, Exclude: []string{}, AutoStreams: true, Streams: []StreamEntry{},
		RetentionDays: 0, KeepBest: 5, MinFreeGB: 1, ShowImages: true,
		MQTT:        MQTTSettings{Topic: "birdnet", Discovery: "homeassistant"},
		AudioFormat: "mp3", AudioBitrate: 128, FullDisk: "purge", LogLevel: "info",
		FreqShift: FreqShiftSettings{PitchSemitones: -5}, Whitelist: []string{},
		NoiseFilter: NoiseFilterSettings{
			HumanVoice:  NoiseFilterGroup{Enabled: true, Threshold: 0.3},
			HumanSounds: NoiseFilterGroup{Enabled: true, Threshold: 0.5},
			OtherNoise:  NoiseFilterGroup{Threshold: 0.6, Classes: slices.Clone(defaultNoiseClasses)},
			Action:      "drop", GuardSeconds: 6,
		},
		Notifications: NotificationSettings{
			AppriseURLs: []string{}, OnlySpecies: []string{}, ExcludeSpecies: []string{},
			Title: "Ny fugl: $comname", NewSpecies: true,
			Body: "$comname ($sciname) blev hørt med $confidence sikkerhed kl. $time",
		},
	}
}

func isHTTPURL(u string) bool {
	return strings.HasPrefix(u, "http://") || strings.HasPrefix(u, "https://")
}

// cleanList trims entries, drops empty ones and never returns nil.
func cleanList(in []string) []string {
	out := make([]string, 0, len(in))
	for _, v := range in {
		if v = strings.TrimSpace(v); v != "" {
			out = append(out, v)
		}
	}
	return out
}

func clamp(v, lo, hi float64) float64 { return math.Max(lo, math.Min(hi, v)) }

// normalize repairs out-of-range values instead of refusing the whole document.
func (s *Settings) normalize() {
	d := defaultSettings()
	s.Confidence = clamp(s.Confidence, 0.01, 0.99)
	s.Sensitivity = clamp(s.Sensitivity, 0.5, 1.5)
	s.Overlap = clamp(s.Overlap, 0, 2.5)
	s.SFThresh = clamp(s.SFThresh, 0.0001, 0.99)
	s.PrivacyThreshold = clamp(s.PrivacyThreshold, 0.01, 0.99)
	s.ClipSeconds = clamp(s.ClipSeconds, 3, 15)
	if s.Latitude != nil && (math.IsNaN(*s.Latitude) || *s.Latitude < -90 || *s.Latitude > 90) {
		s.Latitude = nil
	}
	if s.Longitude != nil && (math.IsNaN(*s.Longitude) || *s.Longitude < -180 || *s.Longitude > 180) {
		s.Longitude = nil
	}
	if s.Language == "" {
		s.Language = d.Language
	}
	if s.Include == nil {
		s.Include = []string{}
	}
	if s.Exclude == nil {
		s.Exclude = []string{}
	}
	if s.Streams == nil {
		s.Streams = []StreamEntry{}
	}
	if s.RetentionDays < 0 {
		s.RetentionDays = 0
	}
	if s.KeepBest < 0 {
		s.KeepBest = 0
	}
	s.MinFreeGB = clamp(s.MinFreeGB, 0, 1000)
	s.BirdWeather.Token = strings.TrimSpace(s.BirdWeather.Token)
	if s.BirdWeather.Token == "" {
		s.BirdWeather.Enabled = false
	}
	if !slices.Contains([]string{"mp3", "ogg", "flac", "wav"}, s.AudioFormat) {
		s.AudioFormat = d.AudioFormat
	}
	if s.AudioBitrate == 0 {
		s.AudioBitrate = d.AudioBitrate
	}
	s.AudioBitrate = int(clamp(float64(s.AudioBitrate), 64, 320))
	if s.FullDisk != "keep" {
		s.FullDisk = "purge"
	}
	if !slices.Contains([]string{"error", "info", "debug"}, s.LogLevel) {
		s.LogLevel = d.LogLevel
	}
	s.PublicURL = strings.TrimRight(strings.TrimSpace(s.PublicURL), "/")
	if s.PublicURL != "" && !isHTTPURL(s.PublicURL) {
		s.PublicURL = ""
	}
	if s.Access != "viewer" && s.Access != "private" {
		s.Access = "open"
	}
	s.HeartbeatURL = strings.TrimSpace(s.HeartbeatURL)
	if s.HeartbeatURL != "" && !isHTTPURL(s.HeartbeatURL) {
		s.HeartbeatURL = ""
	}
	s.FreqShift.PitchSemitones = clamp(s.FreqShift.PitchSemitones, -12, 0)
	if math.IsNaN(s.FreqShift.PitchSemitones) {
		s.FreqShift.PitchSemitones = -5
	}
	if s.Whitelist == nil {
		s.Whitelist = []string{}
	}
	switch s.ImageSource {
	case "wikipedia", "flickr", "none":
	default:
		s.ImageSource = "wikipedia"
		if !s.ShowImages {
			s.ImageSource = "none"
		}
	}
	s.ShowImages = s.ImageSource != "none"
	s.FlickrAPIKey = strings.TrimSpace(s.FlickrAPIKey)
	s.FlickrUser = strings.TrimSpace(s.FlickrUser)
	if s.ImageSource == "flickr" && s.FlickrAPIKey == "" {
		s.ImageSource = "wikipedia" // Flickr needs a key
	}
	nf := &s.NoiseFilter
	for _, g := range []*NoiseFilterGroup{&nf.HumanVoice, &nf.HumanSounds, &nf.OtherNoise} {
		if g.Threshold == 0 || math.IsNaN(g.Threshold) {
			g.Threshold = 0.5
		}
		g.Threshold = clamp(g.Threshold, 0.01, 0.99)
	}
	nf.OtherNoise.Classes = cleanList(nf.OtherNoise.Classes)
	if nf.Action != "no_audio" {
		nf.Action = "drop"
	}
	nf.GuardSeconds = clamp(nf.GuardSeconds, 0, 15)
	if math.IsNaN(nf.GuardSeconds) {
		nf.GuardSeconds = 6
	}
	n := &s.Notifications
	if n.Title == "" {
		n.Title = d.Notifications.Title
	}
	if n.Body == "" {
		n.Body = d.Notifications.Body
	}
	n.AppriseURLs = cleanList(n.AppriseURLs)
	n.OnlySpecies = cleanList(n.OnlySpecies)
	n.ExcludeSpecies = cleanList(n.ExcludeSpecies)
	if n.MinSecondsPerSpec < 0 {
		n.MinSecondsPerSpec = 0
	}
	if s.MQTT.Topic == "" {
		s.MQTT.Topic = d.MQTT.Topic
	}
	if s.MQTT.Discovery == "" {
		s.MQTT.Discovery = d.MQTT.Discovery
	}
}

type SettingsStore struct {
	db   *sql.DB
	mu   sync.Mutex
	cur  Settings
	etag string
	subs []func(Settings)
}

var errStale = errors.New("settings changed since they were loaded")

func newSettingsStore(db *sql.DB) (*SettingsStore, error) {
	st := &SettingsStore{db: db}
	s := defaultSettings()
	var raw string
	err := db.QueryRow(`SELECT value FROM settings WHERE key='config'`).Scan(&raw)
	if err == nil {
		_ = json.Unmarshal([]byte(raw), &s) // unknown/invalid fields fall back to defaults
		// Older documents have show_images but no image_source: migrate (false → "none").
		var keys map[string]json.RawMessage
		if json.Unmarshal([]byte(raw), &keys) == nil {
			if _, has := keys["image_source"]; !has {
				s.ImageSource = ""
			}
			if _, has := keys["db_backup"]; !has {
				s.DBBackup = clipsKind() != "local" // on by default when the clips live on a network share
			}
			// The single privacy filter became the human-voice group of the noise filter.
			if _, has := keys["noise_filter"]; !has {
				s.NoiseFilter.HumanVoice = NoiseFilterGroup{Enabled: s.PrivacyFilter, Threshold: s.PrivacyThreshold}
			}
		}
	} else if !errors.Is(err, sql.ErrNoRows) {
		return nil, err
	}
	s.normalize()
	if err := st.save(s); err != nil {
		return nil, err
	}
	return st, nil
}

func (st *SettingsStore) save(s Settings) error {
	raw, _ := json.Marshal(s)
	_, err := st.db.Exec(`INSERT INTO settings(key, value, updated) VALUES('config', ?, ?)
		ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated=excluded.updated`,
		string(raw), time.Now().UnixNano())
	if err != nil {
		return err
	}
	sum := sha256.Sum256(raw)
	st.cur, st.etag = s, `"`+hex.EncodeToString(sum[:8])+`"`
	return nil
}

func (st *SettingsStore) Get() (Settings, string) {
	st.mu.Lock()
	defer st.mu.Unlock()
	return st.cur, st.etag
}

// Update merges a partial JSON document. ifMatch guards against overwriting newer edits.
func (st *SettingsStore) Update(patch []byte, ifMatch string) (Settings, string, error) {
	st.mu.Lock()
	if ifMatch != "" && ifMatch != st.etag {
		st.mu.Unlock()
		return Settings{}, "", errStale
	}
	next := st.cur
	// Deep copies: slices from the stored document must not be shared with the patch result.
	next.Notifications.AppriseURLs = slices.Clone(next.Notifications.AppriseURLs)
	// Keep stored secrets when the form sends them back masked.
	old := st.cur
	if err := json.Unmarshal(patch, &next); err != nil {
		st.mu.Unlock()
		return Settings{}, "", err
	}
	var keys map[string]json.RawMessage
	_ = json.Unmarshal(patch, &keys)
	if _, hasSrc := keys["image_source"]; !hasSrc {
		if _, hasShow := keys["show_images"]; hasShow { // old client
			next.ImageSource = "none"
			if next.ShowImages {
				next.ImageSource = old.ImageSource
				if next.ImageSource == "none" || next.ImageSource == "" {
					next.ImageSource = "wikipedia"
				}
			}
		}
	}
	next.Access, next.ViewerHash, next.HATokenHash = old.Access, old.ViewerHash, old.HATokenHash
	if next.MQTT.Password == maskedSecret {
		next.MQTT.Password = old.MQTT.Password
	}
	if next.BirdWeather.Token == maskedSecret {
		next.BirdWeather.Token = old.BirdWeather.Token
	}
	if next.FlickrAPIKey == maskedSecret {
		next.FlickrAPIKey = old.FlickrAPIKey
	}
	next.Notifications.AppriseURLs = restoreMaskedURLs(next.Notifications.AppriseURLs, old.Notifications.AppriseURLs)
	next.normalize()
	if err := st.save(next); err != nil {
		st.mu.Unlock()
		return Settings{}, "", err
	}
	s, tag, subs := st.cur, st.etag, st.subs
	st.mu.Unlock()
	for _, fn := range subs {
		go fn(s)
	}
	return s, tag, nil
}

// Mutate changes the stored settings in place (used for the access fields, which PUT /api/settings ignores).
func (st *SettingsStore) Mutate(fn func(*Settings)) (Settings, error) {
	st.mu.Lock()
	next := st.cur
	fn(&next)
	next.normalize()
	if err := st.save(next); err != nil {
		st.mu.Unlock()
		return Settings{}, err
	}
	s, subs := st.cur, st.subs
	st.mu.Unlock()
	for _, fn := range subs {
		go fn(s)
	}
	return s, nil
}

func (st *SettingsStore) OnChange(fn func(Settings)) {
	st.mu.Lock()
	st.subs = append(st.subs, fn)
	st.mu.Unlock()
}

const maskedSecret = "••••••••"

// maskURL hides everything after the scheme: Apprise URLs carry tokens and passwords.
func maskURL(u string) string {
	scheme, _, ok := strings.Cut(u, "://")
	if !ok || scheme == "" {
		return maskedSecret
	}
	return scheme + "://" + "••••"
}

// restoreMaskedURLs puts the stored URL back for every entry that is still the masked form.
// Entries with the same scheme are matched in order.
func restoreMaskedURLs(in, old []string) []string {
	byScheme := map[string][]string{}
	for _, u := range old {
		m := maskURL(u)
		byScheme[m] = append(byScheme[m], u)
	}
	out := make([]string, 0, len(in))
	for _, u := range in {
		if q := byScheme[u]; strings.HasSuffix(u, "••••") && len(q) > 0 {
			out = append(out, q[0])
			byScheme[u] = q[1:]
			continue
		}
		out = append(out, u)
	}
	return out
}

// Public returns settings safe to send to a browser.
func (s Settings) Public() Settings {
	s.ViewerSet, s.HATokenSet = s.ViewerHash != "" || os.Getenv("VIEWER_PASSWORD") != "", s.HATokenHash != ""
	s.ViewerHash, s.HATokenHash = "", ""
	s.Notifications.AppriseURLs = slices.Clone(s.Notifications.AppriseURLs)
	for i, u := range s.Notifications.AppriseURLs {
		s.Notifications.AppriseURLs[i] = maskURL(u)
	}
	if s.FlickrAPIKey != "" {
		s.FlickrAPIKey = maskedSecret
	}
	if s.MQTT.Password != "" {
		s.MQTT.Password = maskedSecret
	}
	if s.BirdWeather.Token != "" {
		s.BirdWeather.Token = maskedSecret
	}
	return s
}
