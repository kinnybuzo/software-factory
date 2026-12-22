package gateway

import (
	"context"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

func TestForwarding(t *testing.T) {
	const authority = "host.docker.internal:1234"
	const token = "test-token-gateway"
	for _, key := range []string{"X-Api-Key", "X-Goog-Api-Key", "Authorization", ""} {
		r := route{Host: authority}
		if key != "" {
			r.Token = token
		}
		var received atomic.Bool
		up := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
			received.Store(true)
			data, err := io.ReadAll(req.Body)
			if err != nil || string(data) != "request" || req.URL.RequestURI() != "/api?x=1" {
				t.Error("request body or URL changed")
			}
			wantKey, wantBearer := "", ""
			if key == "X-Api-Key" {
				wantKey = token
			}
			if key == "Authorization" || key == "X-Goog-Api-Key" {
				wantBearer = "Bearer " + token
			}
			if req.Header.Get("X-Goog-Api-Key") != "" || req.Header.Get("X-Api-Key") != wantKey || req.Header.Get("Authorization") != wantBearer {
				t.Error("unexpected credential at upstream")
			}
			w.WriteHeader(http.StatusCreated)
			io.WriteString(w, "response")
		}))
		t.Cleanup(up.Close)
		req := httptest.NewRequest("POST", "/api?x=1", strings.NewReader("request"))
		req.Host = authority
		if key == "X-Api-Key" || key == "X-Goog-Api-Key" {
			req.Header.Set(key, placeholder)
		}
		if key == "Authorization" {
			req.Header.Set(key, "Bearer "+placeholder)
		}
		w := httptest.NewRecorder()
		handler(r, up.Listener.Addr().String(), up.Client().Transport).ServeHTTP(w, req)
		if !received.Load() || w.Code != 201 || w.Body.String() != "response" {
			t.Fatal("proxy did not forward response")
		}
	}
}

func TestRelayCredentialRoutes(t *testing.T) {
	const host = "127.0.0.1:1234"
	const token = "test-token-model"
	for _, c := range []struct {
		path, key, auth, wantKey, wantAuth string
		status                             int
	}{
		{"/git/gs:test/test-token-git/info/refs?service=git-upload-pack", "", "", "", "", http.StatusOK},
		{"/git/gs:test/test-token-git/git-receive-pack", placeholder, "", "", "", http.StatusForbidden},
		{"/git/gs:test/test-token-git/git-receive-pack", "", "Bearer " + placeholder, "", "", http.StatusForbidden},
		{"/model/openai/v1/responses", "", "Bearer " + placeholder, "", "Bearer " + token, http.StatusOK},
		{"/model/ollama/v1/chat/completions", "", "Bearer " + placeholder, "", "Bearer " + token, http.StatusOK},
		{"/model/openai-compatible/v1/chat/completions", "", "Bearer " + placeholder, "", "Bearer " + token, http.StatusOK},
		{"/model/gemini/v1beta/models/test:generateContent", "", "Bearer " + placeholder, "", "Bearer " + token, http.StatusOK},
		{"/model/anthropic/v1/messages", placeholder, "", token, "", http.StatusOK},
		{"/model/openai/v1/responses", "", "", "", "", http.StatusForbidden},
		{"/modelish/openai/v1/responses", placeholder, "", "", "", http.StatusForbidden},
		{"/%6dodel/openai/v1/responses", placeholder, "", "", "", http.StatusForbidden},
		{"/model/openai/../../git/gs:test/test-token-git/git-receive-pack", placeholder, "", "", "", http.StatusForbidden},
	} {
		t.Run(c.path, func(t *testing.T) {
			var reached atomic.Bool
			up := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				reached.Store(true)
				if r.URL.RequestURI() != c.path || r.Header.Get("X-Api-Key") != c.wantKey ||
					r.Header.Get("Authorization") != c.wantAuth {
					t.Error("gateway changed the relay URL or forwarded unexpected credentials")
				}
				w.WriteHeader(http.StatusOK)
			}))
			defer up.Close()
			req := httptest.NewRequest(http.MethodPost, c.path, nil)
			req.Host = host
			if c.key != "" {
				req.Header.Set("X-Api-Key", c.key)
			}
			if c.auth != "" {
				req.Header.Set("Authorization", c.auth)
			}
			w := httptest.NewRecorder()
			handler(route{Host: host, Token: token, Relay: true}, up.Listener.Addr().String(), up.Client().Transport).
				ServeHTTP(w, req)
			if w.Code != c.status || reached.Load() != (c.status == http.StatusOK) {
				t.Fatalf("got %d, want %d with matching upstream access", w.Code, c.status)
			}
		})
	}
}

func TestRefusalBeforeForwarding(t *testing.T) {
	const host = "host.docker.internal:1234"
	for _, c := range []struct {
		name, method, uri, authority string
		headers                      http.Header
		bound                        bool
	}{
		{"port", "GET", "/", "host.docker.internal:1235", nil, false},
		{"destination", "GET", "/", "192.0.2.1:1234", nil, false},
		{"absolute", "GET", "http://host.docker.internal:1234/path", host, nil, false},
		{"authority form", "GET", "//192.0.2.1/path", host, nil, false},
		{"tunnel", "CONNECT", host, host, nil, false},
		{"trace", "TRACE", "/", host, nil, false},
		{"upgrade", "GET", "/", host, http.Header{"Upgrade": {"websocket"}}, false},
		{"missing", "GET", "/", host, nil, true},
		{"duplicate google key", "GET", "/", host, http.Header{"X-Goog-Api-Key": {placeholder, placeholder}}, true},
		{"key", "GET", "/", host, http.Header{"X-Api-Key": {"test-token-other"}}, true},
		{"bearer", "GET", "/", host, http.Header{"Authorization": {"Bearer test-token-other"}}, true},
		{"duplicate", "GET", "/", host, http.Header{"X-Api-Key": {placeholder, placeholder}}, true},
		{"mixed", "GET", "/", host, http.Header{"X-Api-Key": {placeholder}, "Authorization": {"Basic test-token-other"}}, true},
		{"unbound", "GET", "/", host, http.Header{"Authorization": {"Bearer test-token-other"}}, false},
	} {
		t.Run(c.name, func(t *testing.T) {
			req := httptest.NewRequest(c.method, c.uri, nil)
			req.Host = c.authority
			if c.headers != nil {
				req.Header = c.headers
			}
			r := route{Host: host}
			if c.bound {
				r.Token = "test-token-gateway"
			}
			w := httptest.NewRecorder()
			handler(r, "unused", unexpectedTransport{t}).ServeHTTP(w, req)
			if w.Code != 403 {
				t.Fatalf("got status %d", w.Code)
			}
		})
	}
}

type unexpectedTransport struct{ t *testing.T }

func (u unexpectedTransport) RoundTrip(_ *http.Request) (*http.Response, error) {
	u.t.Fatal("refused request reached transport")
	return nil, nil
}

func TestInvalidConfiguration(t *testing.T) {
	for _, value := range []string{"host.docker.internal", "host.docker.internal:0", "host.docker.internal:65536", "192.0.2.1:80", "*.example:443", "127.0.0.1:080"} {
		if _, err := (route{Host: value}).port(); err == nil {
			t.Fatal("unsupported route accepted")
		}
	}
	if _, err := (route{Host: "127.0.0.1:12", Token: "test-token\r\nX: value"}).port(); err == nil {
		t.Fatal("invalid credential accepted")
	}
}

func TestStreamsBeforeUpstreamFinishes(t *testing.T) {
	const event = "data: first\n\n"
	release := make(chan struct{})
	up := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/event-stream")
		io.WriteString(w, event)
		http.NewResponseController(w).Flush()
		select {
		case <-release:
			io.WriteString(w, "data: done\n\n")
		case <-r.Context().Done():
		}
	}))
	defer up.Close()
	route := route{Host: "host.docker.internal:80", Token: "test-token-stream"}
	gw := httptest.NewServer(handler(route, up.Listener.Addr().String(), up.Client().Transport))
	defer gw.Close()
	defer close(release)
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, "GET", gw.URL+"/model", nil)
	if err != nil {
		t.Fatal(err)
	}
	req.Host = "host.docker.internal"
	req.Header.Set("X-Api-Key", placeholder)
	res, err := gw.Client().Do(req)
	if err != nil {
		t.Fatal("stream did not open")
	}
	defer res.Body.Close()
	buf := make([]byte, len(event))
	if _, err := io.ReadFull(res.Body, buf); err != nil || string(buf) != event {
		t.Fatal("first event did not arrive while upstream was still open")
	}
}
