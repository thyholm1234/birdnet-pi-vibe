package main

import (
	"database/sql"
	"io/fs"
	"log"
	"net/http"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"syscall"
	"time"
)

// clipsKind says where the clips live: "local" (default), "smb" or "nfs" (set by the compose override).
func clipsKind() string {
	switch k := os.Getenv("CLIPS_KIND"); k {
	case "smb", "nfs":
		return k
	}
	return "local"
}

const clipsMarker = ".birdnet-clips"

// Storage watches the clips folder. A network share can disappear; an empty mount point must not
// be mistaken for "no files" (cleanup would delete nothing useful, but measuring would lie).
type Storage struct {
	kind string
	dir  string // the clips folder
	root string // the data folder
}

func newStorage(dataDir string) *Storage {
	return &Storage{kind: clipsKind(), dir: filepath.Join(dataDir, "clips"), root: dataDir}
}

// ok reports whether the clips folder is the expected one. For a share it checks the marker
// file the analyzer writes at first start, in a goroutine so a hung mount cannot block us.
func (s *Storage) ok() bool {
	if s.kind == "local" {
		return true
	}
	done := make(chan bool, 1)
	go func() {
		_, err := os.Stat(filepath.Join(s.dir, clipsMarker))
		done <- err == nil
	}()
	select {
	case v := <-done:
		return v
	case <-time.After(3 * time.Second):
		return false
	}
}

func (s *Storage) info(db *sql.DB) map[string]any {
	ok := s.ok()
	out := map[string]any{"kind": s.kind, "path": "/data/clips", "ok": ok}
	if ok {
		var st syscall.Statfs_t
		if syscall.Statfs(s.dir, &st) == nil {
			out["total"] = st.Blocks * uint64(st.Bsize)
			out["free"] = st.Bavail * uint64(st.Bsize)
		}
	} else {
		out["error"] = "Netværksdrevet svarer ikke. Nye optagelser gemmes midlertidigt lokalt."
	}
	var files, bytes int64
	filepath.WalkDir(filepath.Join(s.root, "spool"), func(_ string, d fs.DirEntry, err error) error {
		if err == nil && !d.IsDir() {
			files++
			if i, err := d.Info(); err == nil {
				bytes += i.Size()
			}
		}
		return nil
	})
	out["spool_files"], out["spool_bytes"] = files, bytes
	// The analyzer's own view (it is the one writing) adds its last error, if any.
	if raw, _ := statusJSON(db, "storage"); raw != nil {
		out["analyzer"] = raw
	}
	return out
}

// unionFS serves a file from the first folder that has it.
type unionFS []http.FileSystem

func (u unionFS) Open(name string) (http.File, error) {
	var err error
	for _, f := range u {
		var file http.File
		if file, err = f.Open(name); err == nil {
			return file, nil
		}
	}
	return nil, err
}

// nightlyBackup copies the database to clips/backup once a day (VACUUM INTO) and keeps seven copies.
func (a *App) nightlyBackup(s Settings) {
	if !s.DBBackup || !a.storage.ok() {
		return
	}
	dir := filepath.Join(a.storage.dir, "backup")
	name := "birds-" + time.Now().Format("2006-01-02") + ".db"
	target := filepath.Join(dir, name)
	if _, err := os.Stat(target); err == nil || time.Now().Hour() < 3 {
		return // done today, or wait until the night is over
	}
	if err := os.MkdirAll(dir, 0o755); err != nil {
		log.Println("backup:", err)
		return
	}
	// SQLite cannot lock files on a network share, so the copy is made locally and then moved over.
	local := filepath.Join(a.storage.root, "backup-tmp.db")
	os.Remove(local)
	// The path is ours (no user input), but quote it anyway.
	if _, err := a.db.Exec(`VACUUM INTO '` + strings.ReplaceAll(local, "'", "''") + `'`); err != nil {
		log.Println("backup:", err)
		return
	}
	defer os.Remove(local)
	tmp := target + ".part"
	if err := copyFile(local, tmp); err != nil {
		log.Println("backup:", err)
		os.Remove(tmp)
		return
	}
	if err := os.Rename(tmp, target); err != nil {
		log.Println("backup:", err)
		return
	}
	infof("database backed up to %s", name)
	entries, _ := os.ReadDir(dir)
	var old []string
	for _, e := range entries {
		if strings.HasPrefix(e.Name(), "birds-") && strings.HasSuffix(e.Name(), ".db") {
			old = append(old, e.Name())
		}
	}
	sort.Strings(old)
	for len(old) > 7 {
		os.Remove(filepath.Join(dir, old[0]))
		old = old[1:]
	}
}
