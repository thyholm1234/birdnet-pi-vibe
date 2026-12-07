package main

import (
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"errors"
	"math"
	"os"
	"strings"
	"sync"
	"time"
)

// Settings is the single document shared with the analyzer (table settings, key "config").
type Settings struct {
	SiteName         string              `json:"site_name"`
	Latitude         *float64            `json:"latitude"`
	Longitude        *float64            `json:"longitude"`
	Confidence       float64             `json:"confidence"`
	Sensitivity      float64             `json:"sensitivity"`
	Overlap          float64             `json:"overlap"`
	SFThresh         float64             `json:"sf_thresh"`
	PrivacyFilter    bool                `json:"privacy_filter"`
	PrivacyThreshold float64             `json:"privacy_threshold"`
	ClipSeconds      float64             `json:"clip_seconds"`
	Language         string              `json:"language"`
	Include          []string            `json:"include"`
	Exclude          []string            `json:"exclude"`
	AutoStreams      bool                `json:"auto_streams"`
	Streams          []StreamEntry       `json:"streams"`
	RetentionDays    int                 `json:"retention_days"`
	KeepBest         int                 `json:"keep_best"`
	MinFreeGB        float64             `json:"min_free_gb"`
	ShowImages       bool                `json:"show_images"`
	SetupDone        bool                `json:"setup_done"`
	MQTT             MQTTSettings        `json:"mqtt"`
	BirdWeather      BirdWeatherSettings `json:"birdweather"`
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
		MQTT: MQTTSettings{Topic: "birdnet", Discovery: "homeassistant"},
	}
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
	// Keep the stored MQTT password when the form sends it back masked.
	oldPass, oldToken := next.MQTT.Password, next.BirdWeather.Token
	if err := json.Unmarshal(patch, &next); err != nil {
		st.mu.Unlock()
		return Settings{}, "", err
	}
	if next.MQTT.Password == maskedSecret {
		next.MQTT.Password = oldPass
	}
	if next.BirdWeather.Token == maskedSecret {
		next.BirdWeather.Token = oldToken
	}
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

func (st *SettingsStore) OnChange(fn func(Settings)) {
	st.mu.Lock()
	st.subs = append(st.subs, fn)
	st.mu.Unlock()
}

const maskedSecret = "••••••••"

// Public returns settings safe to send to a browser.
func (s Settings) Public() Settings {
	if s.MQTT.Password != "" {
		s.MQTT.Password = maskedSecret
	}
	if s.BirdWeather.Token != "" {
		s.BirdWeather.Token = maskedSecret
	}
	return s
}
