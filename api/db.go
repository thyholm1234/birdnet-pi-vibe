package main

import (
	"database/sql"
	"fmt"
	"path/filepath"

	_ "modernc.org/sqlite"
)

const schema = `
CREATE TABLE IF NOT EXISTS detections (
  id          INTEGER PRIMARY KEY,
  ts          INTEGER NOT NULL,
  date        TEXT    NOT NULL,
  time        TEXT    NOT NULL,
  sci_name    TEXT    NOT NULL,
  com_name    TEXT    NOT NULL,
  confidence  REAL    NOT NULL,
  source      TEXT    NOT NULL DEFAULT '',
  lat REAL, lon REAL, cutoff REAL, week INTEGER, sens REAL, overlap REAL,
  file        TEXT,
  spectrogram TEXT,
  duration    REAL,
  legacy      INTEGER NOT NULL DEFAULT 0
);
CREATE UNIQUE INDEX IF NOT EXISTS det_unique  ON detections(date, time, sci_name, source);
CREATE INDEX        IF NOT EXISTS det_date    ON detections(date, time);
CREATE INDEX        IF NOT EXISTS det_species ON detections(sci_name, ts);
CREATE INDEX        IF NOT EXISTS det_ts      ON detections(ts);
CREATE INDEX        IF NOT EXISTS det_conf    ON detections(sci_name, confidence);

CREATE TABLE IF NOT EXISTS filtered (date TEXT NOT NULL, hour INTEGER NOT NULL, grp TEXT NOT NULL, count INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(date, hour, grp));
CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS status   (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY, username TEXT NOT NULL UNIQUE COLLATE NOCASE, hash TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT 'user', totp_secret TEXT NOT NULL DEFAULT '', totp_on INTEGER NOT NULL DEFAULT 0,
  totp_step INTEGER NOT NULL DEFAULT 0, sv INTEGER NOT NULL DEFAULT 1, created INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS recovery_codes (user_id INTEGER NOT NULL, hash TEXT NOT NULL, used INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(user_id, hash));
CREATE TABLE IF NOT EXISTS passkeys (
  id INTEGER PRIMARY KEY, user_id INTEGER NOT NULL, cred_id BLOB NOT NULL UNIQUE, cred TEXT NOT NULL,
  name TEXT NOT NULL DEFAULT '', created INTEGER NOT NULL, last_used INTEGER NOT NULL DEFAULT 0);
` + imageSchema

func openDB(dataDir string) (*sql.DB, error) {
	dsn := "file:" + filepath.Join(dataDir, "birdnet.db") +
		"?_pragma=journal_mode(WAL)&_pragma=busy_timeout(10000)&_pragma=synchronous(NORMAL)" +
		"&_pragma=temp_store(MEMORY)&_pragma=cache_size(-4000)"
	db, err := sql.Open("sqlite", dsn)
	if err != nil {
		return nil, err
	}
	db.SetMaxOpenConns(4)
	if _, err := db.Exec(schema); err != nil {
		return nil, fmt.Errorf("schema: %w", err)
	}
	// Added later: a detection kept without audio because a human sound was nearby.
	var n int
	if db.QueryRow(`SELECT COUNT(*) FROM pragma_table_info('detections') WHERE name='private'`).Scan(&n) == nil && n == 0 {
		if _, err := db.Exec(`ALTER TABLE detections ADD COLUMN private INTEGER NOT NULL DEFAULT 0`); err != nil {
			return nil, fmt.Errorf("migrate: %w", err)
		}
	}
	return db, nil
}

// Detection is one row as the app sees it.
type Detection struct {
	ID          int64   `json:"id"`
	TS          int64   `json:"ts"`
	Date        string  `json:"date"`
	Time        string  `json:"time"`
	Sci         string  `json:"sci"`
	Com         string  `json:"com"`
	Confidence  float64 `json:"confidence"`
	Source      string  `json:"source"`
	Audio       string  `json:"audio,omitempty"`
	Spectrogram string  `json:"spectrogram,omitempty"`
	Duration    float64 `json:"duration,omitempty"`
	Legacy      bool    `json:"legacy,omitempty"`
	Private     bool    `json:"private,omitempty"` // audio withheld: a human sound was nearby
}

const detCols = `id, ts, date, time, sci_name, com_name, confidence, source,
  COALESCE(file,''), COALESCE(spectrogram,''), COALESCE(duration,0), legacy, private`

type scanner interface{ Scan(...any) error }

func scanDetection(r scanner) (Detection, error) {
	var d Detection
	var file, spec string
	var legacy, private int
	err := r.Scan(&d.ID, &d.TS, &d.Date, &d.Time, &d.Sci, &d.Com, &d.Confidence, &d.Source,
		&file, &spec, &d.Duration, &legacy, &private)
	if file != "" {
		d.Audio = "/media/" + file
	}
	if spec != "" {
		d.Spectrogram = "/media/" + spec
	}
	d.Legacy = legacy == 1
	d.Private = private == 1
	return d, err
}

func queryDetections(db *sql.DB, q string, args ...any) ([]Detection, error) {
	rows, err := db.Query(q, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []Detection{}
	for rows.Next() {
		d, err := scanDetection(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, d)
	}
	return out, rows.Err()
}
