package server

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"macmonitor.local/gateway/internal/config"
	"macmonitor.local/gateway/internal/recordings"
)

func bulkDeleteHarness(t *testing.T, ids ...string) (string, *Server, func(body, csrf string) (int, recordings.BulkDeleteResult)) {
	t.Helper()
	dir := t.TempDir()
	for _, id := range ids {
		if err := os.WriteFile(filepath.Join(dir, id), []byte("video"), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	server, err := New(config.Config{RecordingsDirectory: dir, MediaMTXURL: "http://127.0.0.1:8889", PublicOrigin: "https://camera.example", SessionIdleMinutes: 30, SessionMaxHours: 24})
	if err != nil {
		t.Fatal(err)
	}
	token, session, err := server.sessions.Create()
	if err != nil {
		t.Fatal(err)
	}
	handler := server.Handler()
	send := func(body, csrf string) (int, recordings.BulkDeleteResult) {
		if csrf == "" {
			csrf = session.CSRF
		}
		request := httptest.NewRequest(http.MethodPost, "/api/recordings/delete", strings.NewReader(body))
		request.Header.Set("Origin", "https://camera.example")
		request.Header.Set("Content-Type", "application/json")
		request.Header.Set("X-CSRF-Token", csrf)
		request.AddCookie(&http.Cookie{Name: sessionCookieName, Value: token})
		response := httptest.NewRecorder()
		handler.ServeHTTP(response, request)
		var result recordings.BulkDeleteResult
		if response.Code == http.StatusOK {
			if err := json.Unmarshal(response.Body.Bytes(), &result); err != nil {
				t.Fatal(err)
			}
		}
		return response.Code, result
	}
	return dir, server, send
}

func exists(t *testing.T, dir, id string) bool {
	t.Helper()
	_, err := os.Stat(filepath.Join(dir, id))
	return err == nil
}

func TestDeleteSelectedKeepsProtectedAndCountsEachOutcome(t *testing.T) {
	a, b, kept := "remote-20261201T090000.mp4", "motion-20261201T100000.mp4", "remote-20261201T110000.mp4"
	dir, server, send := bulkDeleteHarness(t, a, b, kept)
	if err := server.recordings.SetProtected(context.Background(), kept, true); err != nil {
		t.Fatal(err)
	}
	if code, _ := send(`{"ids":["`+a+`"]}`, "wrong"); code != http.StatusForbidden || !exists(t, dir, a) {
		t.Fatalf("bad CSRF: %d", code)
	}
	code, result := send(`{"ids":["`+a+`","`+b+`","`+kept+`","`+a+`","gone-20261201T120000.mp4","segment-20261201T090000.mp4","../x.mp4"]}`, "")
	if code != http.StatusOK {
		t.Fatalf("status %d", code)
	}
	want := recordings.BulkDeleteResult{Deleted: 2, Protected: 1, Skipped: 2, Missing: 1}
	if result != want {
		t.Fatalf("result %+v, want %+v", result, want)
	}
	if exists(t, dir, a) || exists(t, dir, b) || !exists(t, dir, kept) {
		t.Fatalf("files: a %v, b %v, kept %v", exists(t, dir, a), exists(t, dir, b), exists(t, dir, kept))
	}
}

func TestDeleteAllUsesTheDateRangeAndKeepsProtected(t *testing.T) {
	before, inside, protected, after := "remote-20261130T230000.mp4", "remote-20261201T090000.mp4", "motion-20261201T100000.mp4", "remote-20261202T010000.mp4"
	dir, server, send := bulkDeleteHarness(t, before, inside, protected, after)
	if err := server.recordings.SetProtected(context.Background(), protected, true); err != nil {
		t.Fatal(err)
	}
	from := "2026-12-01T00:00:00" + localOffset(t, "20261201T000000")
	to := "2026-12-02T00:00:00" + localOffset(t, "20261202T000000")
	code, result := send(`{"all":true,"from":"`+from+`","to":"`+to+`"}`, "")
	if code != http.StatusOK || result != (recordings.BulkDeleteResult{Deleted: 1, Protected: 1}) {
		t.Fatalf("ranged: %d %+v", code, result)
	}
	if !exists(t, dir, before) || exists(t, dir, inside) || !exists(t, dir, protected) || !exists(t, dir, after) {
		t.Fatal("the range deleted the wrong files")
	}
	code, result = send(`{"all":true}`, "")
	if code != http.StatusOK || result != (recordings.BulkDeleteResult{Deleted: 2, Protected: 1}) {
		t.Fatalf("all: %d %+v", code, result)
	}
	if exists(t, dir, before) || exists(t, dir, after) || !exists(t, dir, protected) {
		t.Fatal("delete all must remove every unprotected recording and keep the protected one")
	}
}

func TestDeleteRecordingsRejectsAmbiguousRequests(t *testing.T) {
	id := "remote-20261201T090000.mp4"
	dir, _, send := bulkDeleteHarness(t, id)
	for _, body := range []string{
		`{}`,
		`{"ids":[]}`,
		`{"all":true,"ids":["` + id + `"]}`,
		`{"ids":["` + id + `"],"from":"2026-12-01T00:00:00Z"}`,
		`{"all":true,"from":"yesterday"}`,
		`{"all":true,"from":"2026-12-02T00:00:00Z","to":"2026-12-01T00:00:00Z"}`,
		`{"ids":["` + id + `"],"extra":1}`,
		`{"ids":["` + id + `"]}{}`,
	} {
		if code, _ := send(body, ""); code != http.StatusBadRequest {
			t.Fatalf("%s: status %d", body, code)
		}
	}
	many := make([]string, maxBulkDeleteIDs+1)
	for i := range many {
		many[i] = id
	}
	data, _ := json.Marshal(map[string]any{"ids": many})
	if code, _ := send(string(data), ""); code != http.StatusBadRequest {
		t.Fatalf("too many ids: %d", code)
	}
	if !exists(t, dir, id) {
		t.Fatal("a rejected request deleted a recording")
	}
}

// localOffset gives the RFC 3339 zone suffix for a file-name time in the Mac's local zone,
// which is how recordings.recordingTime reads names.
func localOffset(t *testing.T, stamp string) string {
	t.Helper()
	parsed, err := time.ParseInLocation("20060102T150405", stamp, time.Local)
	if err != nil {
		t.Fatal(err)
	}
	return parsed.Format("Z07:00")
}
