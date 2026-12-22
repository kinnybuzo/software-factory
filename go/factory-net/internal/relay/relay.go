// Package relay forwards the sandbox traffic classes between fixed listeners: model and git
// (ADR-0014), and a lease's MCP lane to the coordinator's MCP gateway (P2-F48).
package relay

import (
	"context"
	"crypto/tls"
	"io"
	"log"
	"net"
	"net/http"
	"net/http/httputil"
	"net/url"
	"strings"
	"time"
)

type Upstream struct {
	Origin *url.URL
	Socket string
	// TLS, when set, is the client configuration for an https Origin: the MCP gateway's front,
	// whose certificate is pinned (its own CA and server name).
	TLS *tls.Config
}

type route string

const (
	model route = "/model"
	git   route = "/git"
	mcp   route = "/mcp"
)

// match implements DATA_PLANE. Validate the escaped path before either
// proxy gets a chance to normalize it.
func match(r *http.Request) route {
	if len(r.Trailer) > 0 || r.URL.IsAbs() || r.Method == http.MethodConnect || len(r.Header.Values("Upgrade")) > 0 || strings.Contains(strings.ToLower(strings.Join(r.Header.Values("Connection"), ",")), "upgrade") {
		return ""
	}
	path := r.URL.EscapedPath()
	// The MCP lane: exactly /mcp, as the gateway's TLS front serves it, with the methods of MCP's
	// streamable HTTP transport and no query.
	if path == string(mcp) {
		if (r.Method == http.MethodPost || r.Method == http.MethodGet || r.Method == http.MethodDelete) &&
			r.URL.RawQuery == "" && !r.URL.ForceQuery {
			return mcp
		}
		return ""
	}
	parts := strings.Split(path, "/")
	if len(parts) < 4 || parts[0] != "" {
		return ""
	}
	for i, part := range parts[1:] {
		decoded, err := url.PathUnescape(part)
		if err != nil || strings.Contains(decoded, "%") || decoded == "." || decoded == ".." ||
			strings.ContainsAny(decoded, "/\\\x00") || (part == "" && i != len(parts)-2) {
			return ""
		}
	}
	switch parts[1] {
	case "model":
		if parts[2] == "anthropic" || parts[2] == "openai" || parts[2] == "gemini" ||
			parts[2] == "ollama" || parts[2] == "openai-compatible" {
			return model
		}
	case "git":
		if len(parts) < 5 || parts[2] == "" || parts[3] == "" || r.URL.ForceQuery {
			return ""
		}
		switch strings.Join(parts[4:], "/") {
		case "info/refs":
			if r.Method == http.MethodGet && (r.URL.RawQuery == "service=git-upload-pack" || r.URL.RawQuery == "service=git-receive-pack") {
				return git
			}
		case "git-upload-pack", "git-receive-pack":
			if r.Method == http.MethodPost && r.URL.RawQuery == "" {
				return git
			}
		}
	}
	return ""
}

// Worker preserves the URL for the coordinator to validate independently.
func Worker(coordinator Upstream) http.Handler {
	return workerProxy(forwarding(coordinator, ""))
}
func workerProxy(proxy *httputil.ReverseProxy) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if match(r) == "" || len(r.Header.Values("Authorization")) > 1 || len(r.Header.Values("Content-Type")) > 1 || len(r.Header.Values("X-Api-Key")) > 1 {
			http.NotFound(w, r)
			return
		}
		// Enable full-duplex so an upstream response arriving before r.Body finishes
		// copying does not make net/http close r.Body underneath ReverseProxy.
		_ = http.NewResponseController(w).EnableFullDuplex()
		proxy.ServeHTTP(w, r)
	})
}

// DataPlane strips the routing prefix after authenticating the tailnet peer. mcpTarget, when it
// has an Origin, is the coordinator's MCP gateway (its loopback TLS front): /mcp goes there as it
// is, under the grant that names the request's bearer. Without one, /mcp is 404.
func DataPlane(modelTarget, gitTarget, mcpTarget Upstream, grant func(*http.Request) context.Context) http.Handler {
	modelProxy := forwarding(modelTarget, model)
	gitProxy := forwarding(gitTarget, git)
	var mcpProxy *httputil.ReverseProxy
	if mcpTarget.Origin != nil {
		mcpProxy = forwarding(mcpTarget, "")
	}
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		kind := match(r)
		if kind == "" || (kind == mcp && mcpProxy == nil) {
			closeUnreadRequest(w)
			http.NotFound(w, r)
			return
		}
		grantCtx := grant(r)
		if grantCtx == nil || grantCtx.Err() != nil {
			closeUnreadRequest(w)
			http.Error(w, "worker grant required", http.StatusForbidden)
			return
		}
		ctx, cancel := context.WithCancel(r.Context())
		defer cancel()
		stop := context.AfterFunc(grantCtx, cancel)
		defer stop()
		r = r.WithContext(ctx)
		_ = http.NewResponseController(w).EnableFullDuplex()
		switch kind {
		case model:
			modelProxy.ServeHTTP(w, r)
		case mcp:
			mcpProxy.ServeHTTP(w, r)
		default:
			gitProxy.ServeHTTP(w, r)
		}
	})
}

func closeUnreadRequest(w http.ResponseWriter) {
	// Reply immediately instead of waiting for net/http to drain the upload.
	w.Header().Set("Connection", "close")
	_ = http.NewResponseController(w).SetReadDeadline(time.Now())
}

func forwarding(target Upstream, strip route) *httputil.ReverseProxy {
	dial := (&net.Dialer{Timeout: 5 * time.Second}).DialContext
	transport := &http.Transport{
		DialContext: dial, DisableCompression: true, IdleConnTimeout: time.Minute,
		TLSClientConfig: target.TLS, ResponseHeaderTimeout: 30 * time.Second,
	}
	if target.Socket != "" {
		transport.DialContext = func(ctx context.Context, _, _ string) (net.Conn, error) {
			return dial(ctx, "unix", target.Socket)
		}
	}
	return &httputil.ReverseProxy{
		Transport:     transport,
		FlushInterval: -1,
		ErrorLog:      log.New(io.Discard, "", 0), // capability URLs must stay out of logs
		Rewrite: func(pr *httputil.ProxyRequest) {
			pr.Out.URL.Path = strings.TrimPrefix(pr.Out.URL.Path, string(strip))
			pr.Out.URL.RawPath = strings.TrimPrefix(pr.Out.URL.RawPath, string(strip))
			pr.SetURL(target.Origin)
			pr.Out.URL.RawQuery = pr.In.URL.RawQuery
			gitRequest := match(pr.In) == git
			for name := range pr.Out.Header {
				k := strings.ToLower(name)
				if k == "x-goog-api-key" || k == "cookie" || k == "forwarded" || strings.HasPrefix(k, "x-forwarded-") || strings.HasPrefix(k, "x-device-") || strings.HasPrefix(k, "x-factory-") || strings.HasPrefix(k, "factory-net-") || (gitRequest && (k == "authorization" || k == "x-api-key")) {
					pr.Out.Header.Del(name)
				}
			}
		},
		ModifyResponse: func(r *http.Response) error {
			r.Header.Del("Set-Cookie")
			if r.StatusCode >= 300 && r.StatusCode < 400 {
				return http.ErrNotSupported
			}
			return nil
		},
		ErrorHandler: func(w http.ResponseWriter, _ *http.Request, _ error) {
			http.Error(w, "data-plane upstream unavailable", http.StatusBadGateway)
		},
	}
}
