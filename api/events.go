package main

import (
	"database/sql"
	"encoding/json"
	"fmt"
	"log"
	"net/http"
	"sync"
	"time"
)

// Hub fans detections out to Server-Sent-Event clients and other listeners.
type Hub struct {
	mu      sync.Mutex
	clients map[chan []byte]struct{}
	onDet   []func(Detection)
}

func newHub() *Hub { return &Hub{clients: map[chan []byte]struct{}{}} }

func (h *Hub) publish(event string, v any) {
	data, _ := json.Marshal(v)
	msg := []byte(fmt.Sprintf("event: %s\ndata: %s\n\n", event, data))
	h.mu.Lock()
	for c := range h.clients {
		select {
		case c <- msg:
		default: // slow client: drop rather than block everyone
		}
	}
	h.mu.Unlock()
}

func (h *Hub) serve(w http.ResponseWriter, r *http.Request) {
	fl, ok := w.(http.Flusher)
	if !ok {
		http.Error(w, "streaming unsupported", http.StatusInternalServerError)
		return
	}
	w.Header().Set("Content-Type", "text/event-stream")
	w.Header().Set("Cache-Control", "no-cache")
	w.Header().Set("X-Accel-Buffering", "no")
	c := make(chan []byte, 16)
	h.mu.Lock()
	h.clients[c] = struct{}{}
	h.mu.Unlock()
	defer func() {
		h.mu.Lock()
		delete(h.clients, c)
		h.mu.Unlock()
	}()
	fmt.Fprint(w, "retry: 3000\n: hello\n\n")
	fl.Flush()
	ping := time.NewTicker(25 * time.Second)
	defer ping.Stop()
	for {
		select {
		case <-r.Context().Done():
			return
		case msg := <-c:
			w.Write(msg)
			fl.Flush()
		case <-ping.C:
			fmt.Fprint(w, ": ping\n\n")
			fl.Flush()
		}
	}
}

// watchDetections notices new rows written by the analyzer (instantly on notify,
// otherwise by a cheap indexed poll) and announces them.
func watchDetections(db *sql.DB, hub *Hub, kick <-chan struct{}) {
	var last int64
	_ = db.QueryRow(`SELECT COALESCE(MAX(id),0) FROM detections`).Scan(&last)
	t := time.NewTicker(3 * time.Second)
	defer t.Stop()
	for {
		select {
		case <-kick:
		case <-t.C:
		}
		dets, err := queryDetections(db, `SELECT `+detCols+` FROM detections WHERE id > ? AND legacy = 0 ORDER BY id LIMIT 100`, last)
		if err != nil {
			log.Println("watch:", err)
			continue
		}
		for _, d := range dets {
			last = d.ID
			var before int
			_ = db.QueryRow(`SELECT COUNT(*) FROM detections WHERE sci_name = ? AND id < ?`, d.Sci, d.ID).Scan(&before)
			payload := struct {
				Detection
				NewSpecies bool `json:"new_species"`
			}{d, before == 0}
			hub.publish("detection", payload)
			for _, fn := range hub.onDet {
				fn(d)
			}
		}
		// Imports jump the id forward without announcing old birds.
		var maxID int64
		_ = db.QueryRow(`SELECT COALESCE(MAX(id),0) FROM detections`).Scan(&maxID)
		if len(dets) == 0 && maxID > last {
			last = maxID
		}
	}
}
