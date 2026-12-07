// Package publicip asks an outside service which address the home router shows the internet,
// so the owner can see it in the chat without opening the router's page.
package publicip

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"strings"
	"sync"
	"time"
)

// DefaultServices answer a plain GET with the caller's address as text. They are tried in order,
// so one service being down does not hide the address.
var DefaultServices = []string{
	"https://api.ipify.org",
	"https://icanhazip.com",
	"https://ifconfig.me/ip",
}

// Finder looks the address up only when asked and keeps the answer for a while, so repeated
// status requests do not send one lookup each.
type Finder struct {
	Services []string
	Client   *http.Client
	// How long one answer is reused.
	CacheFor time.Duration
	Now      func() time.Time

	mu      sync.Mutex
	address string
	foundAt time.Time
}

func New() *Finder {
	return &Finder{
		Services: DefaultServices,
		Client:   &http.Client{Timeout: 5 * time.Second},
		CacheFor: 5 * time.Minute,
		Now:      time.Now,
	}
}

// Lookup returns the public IP address, from the cache when it is recent.
func (f *Finder) Lookup(ctx context.Context) (string, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	now := f.Now()
	if f.address != "" && now.Sub(f.foundAt) < f.CacheFor {
		return f.address, nil
	}
	var failures []error
	for _, service := range f.Services {
		address, err := f.ask(ctx, service)
		if err == nil {
			f.address, f.foundAt = address, now
			return address, nil
		}
		failures = append(failures, err)
		if ctx.Err() != nil {
			break
		}
	}
	return "", errors.Join(failures...)
}

func (f *Finder) ask(ctx context.Context, service string) (string, error) {
	request, err := http.NewRequestWithContext(ctx, http.MethodGet, service, nil)
	if err != nil {
		return "", err
	}
	request.Header.Set("User-Agent", "MacMonitor")
	response, err := f.Client.Do(request)
	if err != nil {
		return "", err
	}
	defer response.Body.Close()
	if response.StatusCode != http.StatusOK {
		return "", fmt.Errorf("%s: HTTP %d", service, response.StatusCode)
	}
	body, err := io.ReadAll(io.LimitReader(response.Body, 128))
	if err != nil {
		return "", err
	}
	return Parse(string(body))
}

// Parse accepts one public IP address and nothing else, so an error page or a captive portal's
// answer is never shown as the address.
func Parse(text string) (string, error) {
	ip := net.ParseIP(strings.TrimSpace(text))
	if ip == nil {
		return "", fmt.Errorf("not an IP address: %q", strings.TrimSpace(text))
	}
	if !ip.IsGlobalUnicast() || ip.IsPrivate() {
		return "", fmt.Errorf("not a public IP address: %s", ip)
	}
	return ip.String(), nil
}
