package main

import (
	"database/sql"
	"encoding/json"
	"fmt"
	"log"
	"strings"
	"sync"
	"time"

	mqtt "github.com/eclipse/paho.mqtt.golang"
)

// HomeAssistant publishes detections over MQTT with Home Assistant discovery, so
// sensors and an event entity appear automatically under one "BirdNET" device.
type HomeAssistant struct {
	db        *sql.DB
	envURL    string // PUBLIC_URL from the environment (fallback)
	publicURL string
	mu        sync.Mutex
	client    mqtt.Client
	cfg       MQTTSettings
	site      string
	status    string
}

func newHomeAssistant(db *sql.DB, publicURL string) *HomeAssistant {
	u := strings.TrimRight(publicURL, "/")
	return &HomeAssistant{db: db, envURL: u, publicURL: u, status: "off"}
}

func (ha *HomeAssistant) pubURL() string {
	ha.mu.Lock()
	defer ha.mu.Unlock()
	return ha.publicURL
}

func (ha *HomeAssistant) Status() string {
	ha.mu.Lock()
	defer ha.mu.Unlock()
	return ha.status
}

func (ha *HomeAssistant) setStatus(s string) {
	ha.mu.Lock()
	ha.status = s
	ha.mu.Unlock()
}

// Apply (re)connects when the MQTT settings change.
func (ha *HomeAssistant) Apply(s Settings) {
	ha.mu.Lock()
	same := ha.cfg == s.MQTT && ha.site == s.SiteName && ha.client != nil
	old := ha.client
	ha.cfg, ha.site = s.MQTT, s.SiteName
	ha.publicURL = ha.envURL
	if s.PublicURL != "" {
		ha.publicURL = s.PublicURL
	}
	ha.mu.Unlock()
	if same && s.MQTT.Enabled {
		return
	}
	if old != nil {
		old.Publish(ha.topic("status"), 1, true, "offline").WaitTimeout(time.Second)
		old.Disconnect(250)
		ha.mu.Lock()
		ha.client = nil
		ha.mu.Unlock()
	}
	if !s.MQTT.Enabled || s.MQTT.URL == "" {
		ha.setStatus("off")
		return
	}
	cfg := s.MQTT
	url := cfg.URL
	if !strings.Contains(url, "://") {
		url = "tcp://" + url
	}
	opts := mqtt.NewClientOptions().
		AddBroker(url).
		SetClientID("birdnet-stream").
		SetUsername(cfg.Username).
		SetPassword(cfg.Password).
		SetAutoReconnect(true).
		SetConnectRetry(true).
		SetConnectRetryInterval(10*time.Second).
		SetKeepAlive(60*time.Second).
		SetWill(ha.topic("status"), "offline", 1, true)
	opts.SetOnConnectHandler(func(c mqtt.Client) {
		ha.setStatus("connected")
		c.Publish(ha.topic("status"), 1, true, "online")
		ha.announce(c)
		ha.publishToday(c)
		if d, err := queryDetections(ha.db, `SELECT `+detCols+` FROM detections ORDER BY ts DESC LIMIT 1`); err == nil && len(d) == 1 {
			ha.publishLast(c, d[0])
		}
	})
	opts.SetConnectionLostHandler(func(_ mqtt.Client, err error) {
		ha.setStatus("disconnected: " + err.Error())
	})
	c := mqtt.NewClient(opts)
	ha.mu.Lock()
	ha.client = c
	ha.mu.Unlock()
	ha.setStatus("connecting")
	c.Connect() // retries in the background
}

func (ha *HomeAssistant) topic(sub string) string {
	ha.mu.Lock()
	defer ha.mu.Unlock()
	return strings.TrimRight(ha.cfg.Topic, "/") + "/" + sub
}

func (ha *HomeAssistant) announce(c mqtt.Client) {
	ha.mu.Lock()
	disc, site := ha.cfg.Discovery, ha.site
	ha.mu.Unlock()
	if site == "" {
		site = "BirdNET"
	}
	device := map[string]any{
		"identifiers":  []string{"birdnet_stream"},
		"name":         site,
		"manufacturer": "BirdNET Stream",
		"model":        "BirdNET V2.4",
	}
	if u := ha.pubURL(); u != "" {
		device["configuration_url"] = u
	}
	avail := ha.topic("status")
	entities := []struct {
		component, id string
		cfg           map[string]any
	}{
		{"sensor", "last_species", map[string]any{
			"name": "Seneste fugl", "icon": "mdi:bird",
			"state_topic": ha.topic("last"), "value_template": "{{ value_json.com }}",
			"json_attributes_topic": ha.topic("last"),
		}},
		{"sensor", "last_confidence", map[string]any{
			"name": "Seneste sikkerhed", "icon": "mdi:percent", "unit_of_measurement": "%",
			"state_topic": ha.topic("last"), "value_template": "{{ (value_json.confidence * 100) | round(0) }}",
		}},
		{"sensor", "today_detections", map[string]any{
			"name": "Fund i dag", "icon": "mdi:counter", "state_class": "total",
			"state_topic": ha.topic("today"), "value_template": "{{ value_json.detections }}",
		}},
		{"sensor", "today_species", map[string]any{
			"name": "Arter i dag", "icon": "mdi:feather",
			"state_topic": ha.topic("today"), "value_template": "{{ value_json.species }}",
		}},
		{"event", "detection", map[string]any{
			"name": "Fuglefund", "icon": "mdi:bird",
			"state_topic": ha.topic("event"), "event_types": []string{"detection", "new_species"},
		}},
	}
	for _, e := range entities {
		e.cfg["unique_id"] = "birdnet_stream_" + e.id
		e.cfg["object_id"] = "birdnet_" + e.id
		e.cfg["availability_topic"] = avail
		e.cfg["device"] = device
		raw, _ := json.Marshal(e.cfg)
		c.Publish(fmt.Sprintf("%s/%s/birdnet_stream/%s/config", disc, e.component, e.id), 1, true, raw)
	}
}

func (ha *HomeAssistant) payload(d Detection) map[string]any {
	p := map[string]any{
		"id": d.ID, "com": d.Com, "sci": d.Sci, "confidence": d.Confidence,
		"date": d.Date, "time": d.Time, "ts": d.TS, "source": d.Source,
	}
	if u := ha.pubURL(); u != "" {
		if d.Audio != "" {
			p["audio_url"] = u + d.Audio
		}
		if d.Spectrogram != "" {
			p["spectrogram_url"] = u + d.Spectrogram
		}
		p["url"] = fmt.Sprintf("%s/?detection=%d", u, d.ID)
	}
	return p
}

func (ha *HomeAssistant) publishLast(c mqtt.Client, d Detection) {
	raw, _ := json.Marshal(ha.payload(d))
	c.Publish(ha.topic("last"), 1, true, raw)
}

func (ha *HomeAssistant) publishToday(c mqtt.Client) {
	today := time.Now().Format("2006-01-02")
	var n, s int
	_ = ha.db.QueryRow(`SELECT COUNT(*), COUNT(DISTINCT sci_name) FROM detections WHERE date = ?`, today).Scan(&n, &s)
	raw, _ := json.Marshal(map[string]any{"date": today, "detections": n, "species": s})
	c.Publish(ha.topic("today"), 1, true, raw)
}

// OnDetection is called for every new live detection.
func (ha *HomeAssistant) OnDetection(d Detection) {
	ha.mu.Lock()
	c := ha.client
	ha.mu.Unlock()
	if c == nil || !c.IsConnectionOpen() {
		return
	}
	var before int
	_ = ha.db.QueryRow(`SELECT COUNT(*) FROM detections WHERE sci_name = ? AND id < ?`, d.Sci, d.ID).Scan(&before)
	ev := ha.payload(d)
	ev["event_type"] = "detection"
	if before == 0 {
		ev["event_type"] = "new_species"
	}
	raw, _ := json.Marshal(ev)
	c.Publish(ha.topic("event"), 1, false, raw)
	ha.publishLast(c, d)
	ha.publishToday(c)
}

// Test tries a one-off connection with the given settings.
func testMQTT(cfg MQTTSettings) error {
	url := cfg.URL
	if !strings.Contains(url, "://") {
		url = "tcp://" + url
	}
	opts := mqtt.NewClientOptions().AddBroker(url).SetClientID(fmt.Sprintf("birdnet-test-%d", time.Now().Unix())).
		SetUsername(cfg.Username).SetPassword(cfg.Password).SetConnectTimeout(5 * time.Second)
	c := mqtt.NewClient(opts)
	tok := c.Connect()
	if !tok.WaitTimeout(6 * time.Second) {
		return fmt.Errorf("ingen forbindelse inden for 6 sekunder")
	}
	if err := tok.Error(); err != nil {
		return err
	}
	c.Disconnect(100)
	log.Println("mqtt test ok")
	return nil
}
