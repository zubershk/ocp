package handlers

import (
	"io"
	"log"
	"net"
	"net/http"
	"net/http/httputil"
	"net/url"
	"os"
	"strings"
	"time"
)

// CloudProxy wraps a handler and, when OCP_CLOUD_API_URL is set, forwards API
// calls to that origin instead of handling them locally.
//
// The Electron shell loads the SPA from localhost:8090, so every fetch is
// same-origin. The local bot forwards those calls server-side to the hosted
// backend, injecting the hosted admin key. No frontend changes, no browser
// CORS, and web/Docker/Vercel behavior stays identical.
type CloudProxy struct {
	target   *url.URL
	proxy    *httputil.ReverseProxy
	adminKey string
}

// NewCloudProxy returns a CloudProxy when cloud mode is enabled, else nil.
func NewCloudProxy() *CloudProxy {
	raw := strings.TrimSpace(os.Getenv("OCP_CLOUD_API_URL"))
	if raw == "" {
		return nil
	}
	target, err := url.Parse(raw)
	if err != nil || (target.Scheme != "http" && target.Scheme != "https") || target.Host == "" {
		log.Printf("[cloud] ignoring invalid OCP_CLOUD_API_URL %q", raw)
		return nil
	}
	// Strip userinfo so credentials never travel inside the target address.
	target.User = nil

	cp := &CloudProxy{
		target:   target,
		adminKey: strings.TrimSpace(os.Getenv("OCP_CLOUD_ADMIN_KEY")),
	}
	// Dedicated transport with explicit timeouts (#21).
	transport := &http.Transport{
		Proxy: http.ProxyFromEnvironment,
		DialContext: (&net.Dialer{
			Timeout:   10 * time.Second,
			KeepAlive: 30 * time.Second,
		}).DialContext,
		TLSHandshakeTimeout:   10 * time.Second,
		ResponseHeaderTimeout: 30 * time.Second,
		IdleConnTimeout:       90 * time.Second,
		MaxIdleConnsPerHost:   10,
	}
	cp.proxy = &httputil.ReverseProxy{
		Director:      cp.director,
		Transport:     transport,
		FlushInterval: -1, // stream SSE immediately (#3)
		ErrorHandler: func(w http.ResponseWriter, r *http.Request, err error) {
			log.Printf("[cloud] proxy error %s %s: %v", r.Method, r.URL.Path, err)
			// Explicit JSON so the frontend's response.json() works (#13).
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(http.StatusBadGateway)
			_, _ = io.WriteString(w, `{"error":"cloud backend unreachable"}`)
		},
	}
	log.Printf("[cloud] API proxy enabled -> %s", target.String())
	return cp
}

func (cp *CloudProxy) director(req *http.Request) {
	// Preserve caller path/query, retarget origin, prepend configured base path
	// so a hosted URL like https://host/ocp keeps its prefix (#15).
	req.URL.Scheme = cp.target.Scheme
	req.URL.Host = cp.target.Host
	req.Host = cp.target.Host
	if base := strings.TrimSuffix(cp.target.Path, "/"); base != "" {
		req.URL.Path = singleJoin(base, req.URL.Path)
	}

	// Sanitize forwarded headers to prevent client-IP spoofing (#11).
	for _, h := range []string{
		"X-Forwarded-For", "X-Real-IP", "X-Forwarded-Host",
		"X-Forwarded-Proto", "Forwarded",
	} {
		req.Header.Del(h)
	}

	// Preserve the Connection header from the client so SSE (EventSource)
	// connections stay alive. Without this, the backend closes the connection
	// after the first response, causing ERR_CONNECTION_RESET on the client.
	if req.Header.Get("Connection") != "" {
		req.Header.Set("Connection", req.Header.Get("Connection"))
	} else {
		req.Header.Set("Connection", "keep-alive")
	}

	// Override the admin key with the hosted account key. The renderer's key
	// (possibly the local install key) must never reach the hosted backend.
	if cp.adminKey != "" {
		req.Header.Set("X-Admin-Key", cp.adminKey)
	}
	req.Header.Set("X-OCP-Desktop-Proxy", "1")
}

func singleJoin(base, path string) string {
	if !strings.HasPrefix(base, "/") {
		base = "/" + base
	}
	if !strings.HasPrefix(path, "/") {
		path = "/" + path
	}
	return base + path
}

// isDocument reports whether the request is a navigation/document fetch, which
// must NOT be proxied — /admin/settings etc. are SPA document URLs, not APIs (#1).
func isDocument(r *http.Request) bool {
	if strings.Contains(strings.ToLower(r.Header.Get("Accept")), "text/html") {
		return true
	}
	dest := strings.ToLower(r.Header.Get("Sec-Fetch-Dest"))
	return dest == "document" || dest == "iframe"
}

// isAPI reports whether the path is a backend API route that should be proxied.
func isAPI(p string) bool {
	return strings.HasPrefix(p, "/api/") || p == "/api" ||
		strings.HasPrefix(p, "/admin/") ||
		strings.HasPrefix(p, "/uploads/") // hosted account images (#4)
}

// isSSE reports long-lived event streams so we can disable the local write
// deadline — otherwise the local http.Server closes them every 60s (#3).
func isSSE(p string) bool {
	return strings.HasSuffix(p, "/stream") || strings.HasPrefix(p, "/admin/events/stream")
}

// Wrap proxies only API calls; document navigations and static assets stay
// local. Proxied requests also get a body cap and security headers (#12).
func (cp *CloudProxy) Wrap(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if !isAPI(r.URL.Path) || isDocument(r) {
			next.ServeHTTP(w, r)
			return
		}
		// Body cap for proxied writes (mirrors local 6MB upload limit) (#12).
		if r.Body != nil && r.ContentLength > 6<<20 {
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(http.StatusRequestEntityTooLarge)
			_, _ = io.WriteString(w, `{"error":"payload too large"}`)
			return
		}
		// Disable the local write deadline for SSE streams (#3).
		if isSSE(r.URL.Path) {
			if err := http.NewResponseController(w).SetWriteDeadline(time.Time{}); err != nil {
				log.Printf("[cloud] could not clear write deadline: %v", err)
			}
		}
		// Security headers on proxied responses (#12).
		w.Header().Set("X-Content-Type-Options", "nosniff")
		w.Header().Set("Referrer-Policy", "strict-origin-when-cross-origin")
		cp.proxy.ServeHTTP(w, r)
	})
}
