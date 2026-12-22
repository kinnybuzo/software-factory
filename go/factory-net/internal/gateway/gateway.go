// Package gateway serves one run's HTTP routes and CONNECT policy on private Unix sockets.
package gateway

import (
	"crypto/tls"
	"crypto/x509"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net"
	"net/http"
	"net/http/httputil"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"time"
)

// Kept in sync with MODEL_PROXY_PLACEHOLDER_KEY by the Docker integration test.
const placeholder = "factory-proxy-placeholder"

// Sandbox leases use a signed 32-bit millisecond timer, rounded up to
// whole seconds for Docker, with five seconds of provisioning grace.
const maxTTLSeconds = (1<<31-1)/1000 + 6

type gatewayTLS struct {
	ServerName string `json:"serverName"`
	CAPEM      string `json:"caPem"`
}

type route struct {
	TLS   *gatewayTLS `json:"tls,omitempty"`
	Host  string      `json:"host"`
	Token string      `json:"token,omitempty"`
	Relay bool        `json:"relay,omitempty"`
}

type connectRoute struct {
	Port  string   `json:"port"`
	Allow []string `json:"allow"`
}

type config struct {
	Connect      *connectRoute `json:"connect,omitempty"`
	UpstreamHost string        `json:"upstreamHost"`
	TTLSeconds   int           `json:"ttlSeconds"`
	Routes       []route       `json:"routes"`
}

func (r route) port() (string, error) {
	host, port, err := net.SplitHostPort(r.Host)
	if err != nil || !validPort(port) ||
		(host != "host.docker.internal" && host != "127.0.0.1" && host != "gateway.factory.internal") {
		return "", errors.New("invalid gateway authority")
	}
	if (host == "gateway.factory.internal") != (r.TLS != nil) {
		return "", errors.New("MCP gateway requires TLS")
	}
	if r.Token == placeholder || (host == "gateway.factory.internal" && r.Token == "") {
		return "", errors.New("unresolved binding")
	}
	if r.Relay && (r.TLS != nil || r.Token == "") {
		return "", errors.New("worker relay requires a model binding")
	}
	for _, c := range r.Token {
		if c < 33 || c > 126 {
			return "", errors.New("invalid binding")
		}
	}
	return port, nil
}

func validAuth(h http.Header, bound bool) bool {
	key, auth := h.Values("X-Api-Key"), h.Values("Authorization")
	goog := h.Values("X-Goog-Api-Key")
	if len(goog) != 0 {
		return bound && len(goog) == 1 && goog[0] == placeholder && len(key) == 0 && len(auth) == 0
	}
	if !bound {
		return len(key) == 0 && len(auth) == 0
	}
	if len(key)+len(auth) == 0 || len(key) > 1 || len(auth) > 1 {
		return false
	}
	if len(key) == 1 && key[0] != placeholder {
		return false
	}
	if len(auth) == 0 {
		return true
	}
	scheme, value, ok := strings.Cut(auth[0], " ")
	return ok && strings.EqualFold(scheme, "Bearer") && value == placeholder
}

// The relay validates the full service path itself. At the gateway, choose the
// credential policy using only literal routing segments and unambiguous paths.
func relayAuth(path string, h http.Header) bool {
	parts := strings.Split(strings.TrimSuffix(path, "/"), "/")
	for _, part := range parts[1:] {
		decoded, err := url.PathUnescape(part)
		if err != nil || decoded == "" || decoded == "." || decoded == ".." ||
			strings.ContainsAny(decoded, "/\\\x00") {
			return false
		}
	}
	return (strings.HasPrefix(path, "/git/") && validAuth(h, false)) ||
		((strings.HasPrefix(path, "/model/openai/") ||
			strings.HasPrefix(path, "/model/anthropic/") ||
			strings.HasPrefix(path, "/model/gemini/") ||
			strings.HasPrefix(path, "/model/ollama/") ||
			strings.HasPrefix(path, "/model/openai-compatible/")) &&
			validAuth(h, true))
}

func handler(r route, target string, transport http.RoundTripper) http.Handler {
	mcp := r.TLS != nil
	proxy := &httputil.ReverseProxy{
		Transport: transport,
		ErrorLog:  log.New(io.Discard, "", 0),
		ErrorHandler: func(w http.ResponseWriter, _ *http.Request, _ error) {
			http.Error(w, "factory: host proxy unavailable", http.StatusBadGateway)
		},
		Rewrite: func(p *httputil.ProxyRequest) {
			out := p.Out
			out.URL.Scheme, out.URL.Host, out.Host = "http", target, target
			out.Header.Del("Authorization")
			out.Header.Del("X-Api-Key")
			out.Header.Del("X-Goog-Api-Key")
			if p.In.Header.Get("X-Api-Key") != "" {
				out.Header.Set("X-Api-Key", r.Token)
			}
			if mcp {
				out.URL.Scheme = "https"
				out.Host = r.Host
			}
			if mcp || p.In.Header.Get("Authorization") != "" || p.In.Header.Get("X-Goog-Api-Key") != "" {
				out.Header.Set("Authorization", "Bearer "+r.Token)
			}
		},
	}
	return http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
		authorityMatches := req.Host == r.Host || (strings.HasSuffix(r.Host, ":80") && req.Host+":80" == r.Host)
		if !authorityMatches || req.URL.IsAbs() || req.URL.Host != "" ||
			!strings.HasPrefix(req.RequestURI, "/") || strings.HasPrefix(req.RequestURI, "//") ||
			(req.Method != "GET" && req.Method != "POST" && !(mcp && req.Method == "DELETE")) || req.Header.Get("Upgrade") != "" ||
			len(req.Trailer) != 0 || req.Header.Get("Proxy-Authorization") != "" {
			http.Error(w, "factory: egress denied", http.StatusForbidden)
			return
		}
		valid := validAuth(req.Header, r.Token != "" && !mcp)
		if r.Relay {
			valid = relayAuth(req.URL.EscapedPath(), req.Header)
		}
		if !valid {
			http.Error(w, "factory: invalid gateway credentials", http.StatusForbidden)
			return
		}
		_ = http.NewResponseController(w).EnableFullDuplex()
		proxy.ServeHTTP(w, req)
	})
}

// Run takes the configuration, including resolved bindings, only on stdin. Nothing
// request-specific is logged. The single readiness line follows all successful binds.
func Run(args []string, input io.Reader, ready io.Writer) error {
	if len(args) != 0 {
		return errors.New("gateway takes its configuration on stdin")
	}
	var cfg config
	dec := json.NewDecoder(io.LimitReader(input, 1<<20))
	dec.DisallowUnknownFields()
	if dec.Decode(&cfg) != nil || dec.Decode(&struct{}{}) != io.EOF || cfg.TTLSeconds <= 0 ||
		cfg.TTLSeconds > maxTTLSeconds || (len(cfg.Routes) == 0 && cfg.Connect == nil) ||
		(cfg.UpstreamHost != "127.0.0.1" && cfg.UpstreamHost != "host.docker.internal") {
		return errors.New("invalid gateway configuration")
	}
	transport := http.DefaultTransport.(*http.Transport).Clone()
	transport.Proxy = nil
	defer transport.CloseIdleConnections()
	listeners := make(map[string]http.Handler)
	if c := cfg.Connect; c != nil {
		p, err := parsePolicy(c.Allow)
		if err != nil || !validPort(c.Port) || len(c.Allow) == 0 {
			return errors.New("invalid CONNECT configuration")
		}
		listeners[c.Port] = p.handler(net.DefaultResolver.LookupNetIP, (&net.Dialer{}).DialContext)
	}
	for _, r := range cfg.Routes {
		port, err := r.port()
		if err != nil || listeners[port] != nil {
			return errors.New("invalid or duplicate gateway port")
		}
		upstream := transport
		if r.TLS != nil {
			roots := x509.NewCertPool()
			if r.TLS.ServerName == "" || !roots.AppendCertsFromPEM([]byte(r.TLS.CAPEM)) {
				return errors.New("invalid MCP gateway TLS configuration")
			}
			upstream = transport.Clone()
			upstream.TLSClientConfig = &tls.Config{ServerName: r.TLS.ServerName, RootCAs: roots, MinVersion: tls.VersionTLS12}
			defer upstream.CloseIdleConnections()
		}
		listeners[port] = handler(r, net.JoinHostPort(cfg.UpstreamHost, port), upstream)
	}
	failed := make(chan error, len(listeners))
	for port, h := range listeners {
		path := filepath.Join("/run/factory-egress", port+".sock")
		listener, err := net.Listen("unix", path)
		if err != nil {
			return errors.New("could not open gateway socket")
		}
		defer listener.Close()
		// Workload images choose their own uid. Only this run mounts the volume,
		// read-only in the sandbox. Each HTTP request is checked against its route.
		if os.Chmod(path, 0666) != nil {
			return errors.New("could not prepare gateway socket")
		}
		server := &http.Server{
			DisableGeneralOptionsHandler: true,
			Handler:                      h,
			ErrorLog:                     log.New(io.Discard, "", 0),
			ReadHeaderTimeout:            10 * time.Second,
			IdleTimeout:                  time.Minute,
		}
		defer server.Close()
		go func() { failed <- server.Serve(listener) }()
	}
	if _, err := fmt.Fprintln(ready, "ready"); err != nil {
		return errors.New("could not signal gateway readiness")
	}
	select {
	case <-time.After(time.Duration(cfg.TTLSeconds) * time.Second):
		return nil
	case <-failed:
		return errors.New("gateway listener stopped")
	}
}
