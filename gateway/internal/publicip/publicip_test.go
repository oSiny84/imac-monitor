package publicip

import (
	"context"
	"net/http"
	"net/http/httptest"
	"sync/atomic"
	"testing"
	"time"
)

func TestParseAcceptsOnlyOnePublicAddress(t *testing.T) {
	for text, want := range map[string]string{"203.0.113.7\n": "203.0.113.7", " 2001:db8::1 ": "2001:db8::1"} {
		if got, err := Parse(text); err != nil || got != want {
			t.Fatalf("Parse(%q) = %q, %v", text, got, err)
		}
	}
	for _, text := range []string{"", "<html>login</html>", "192.168.0.10", "10.1.2.3", "127.0.0.1", "0.0.0.0", "203.0.113.7 extra"} {
		if got, err := Parse(text); err == nil {
			t.Fatalf("Parse(%q) accepted %q", text, got)
		}
	}
}

func TestLookupFallsBackAndReusesTheAnswer(t *testing.T) {
	var broken, good atomic.Int32
	down := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		broken.Add(1)
		w.WriteHeader(http.StatusServiceUnavailable)
	}))
	defer down.Close()
	portal := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		_, _ = w.Write([]byte("<html>sign in</html>"))
	}))
	defer portal.Close()
	up := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		good.Add(1)
		_, _ = w.Write([]byte("198.51.100.20\n"))
	}))
	defer up.Close()

	now := time.Date(2026, 12, 7, 12, 0, 0, 0, time.UTC)
	finder := New()
	finder.Services = []string{down.URL, portal.URL, up.URL}
	finder.Now = func() time.Time { return now }
	for range 2 {
		if got, err := finder.Lookup(context.Background()); err != nil || got != "198.51.100.20" {
			t.Fatalf("Lookup = %q, %v", got, err)
		}
	}
	if broken.Load() != 1 || good.Load() != 1 {
		t.Fatalf("the second lookup must come from the cache: broken %d, good %d", broken.Load(), good.Load())
	}
	now = now.Add(6 * time.Minute)
	if _, err := finder.Lookup(context.Background()); err != nil || good.Load() != 2 {
		t.Fatalf("an old answer must be looked up again: %v, good %d", err, good.Load())
	}
}

func TestLookupReportsWhenEveryServiceFails(t *testing.T) {
	down := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusBadGateway)
	}))
	defer down.Close()
	finder := New()
	finder.Services = []string{down.URL, down.URL}
	if got, err := finder.Lookup(context.Background()); err == nil || got != "" {
		t.Fatalf("Lookup = %q, %v; want an error", got, err)
	}
}
