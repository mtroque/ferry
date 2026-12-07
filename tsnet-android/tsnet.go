// Package tsnetferry embeds a Tailscale node inside the ferry Android app and exposes
// it as a local HTTP proxy.
//
// The phone has no Tailscale app installed. This package is what makes the APK itself a
// tailnet member, so the app can reach the always-on server and the PC's file server
// without anything being exposed publicly.
//
// The API is deliberately tiny and uses only strings and errors, because that is what
// `gomobile bind` can export to Kotlin without hand-written wrappers:
//
//	Start(stateDir, hostname, authKey string) (proxyAddr string, err error)
//	Status() string
//	Stop()
//
// An HTTP proxy is used rather than SOCKS5 because OkHttp speaks HTTP proxying natively
// (CONNECT plus absolute-URI requests), so the Kotlin side needs no extra library.
package tsnetferry

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"os"
	"regexp"
	"strings"
	"sync"
	"time"

	"tailscale.com/tsnet"
)

// loginURLPattern matches the interactive-login URL tsnet logs when it has no auth key.
var loginURLPattern = regexp.MustCompile(`https://login\.tailscale\.com/[A-Za-z0-9/_-]+`)

type node struct {
	srv       *tsnet.Server
	listener  net.Listener
	httpSrv   *http.Server
	proxyAddr string

	mu       sync.Mutex
	state    string // "starting", "needs-login", "running", "stopped", "error"
	loginURL string
	lastErr  string
}

var (
	mu      sync.Mutex
	current *node
)

func (n *node) setState(state string) {
	n.mu.Lock()
	defer n.mu.Unlock()
	n.state = state
}

func (n *node) setLoginURL(u string) {
	n.mu.Lock()
	defer n.mu.Unlock()
	n.loginURL = u
	if n.state == "starting" {
		n.state = "needs-login"
	}
}

func (n *node) setErr(err error) {
	n.mu.Lock()
	defer n.mu.Unlock()
	n.state = "error"
	n.lastErr = err.Error()
}

// describe renders the status string the Kotlin side shows and parses.
//
// Format: "<state>" or "<state>: <detail>". The app only needs to distinguish
// "running" from "needs-login: <url>", so keeping it a single string keeps the gomobile
// surface to strings and errors.
func (n *node) describe() string {
	n.mu.Lock()
	defer n.mu.Unlock()
	switch n.state {
	case "needs-login":
		if n.loginURL != "" {
			return "needs-login: " + n.loginURL
		}
		return "needs-login"
	case "error":
		return "error: " + n.lastErr
	default:
		return n.state
	}
}

// Start brings up the embedded tailnet node and a local HTTP proxy in front of it.
//
// stateDir must be writable and app-private (pass Context.getFilesDir() + "/tsnet").
// hostname is the name the node takes on the tailnet. authKey may be empty, in which
// case Start still returns immediately and Status() reports "needs-login: <url>" once
// tsnet has one — the app opens that URL in a browser.
//
// Start returns the proxy address ("127.0.0.1:PORT"). The proxy accepts connections
// straight away; dials through it block until the node is authenticated and up, which
// is what the app's reachability checks already handle.
func Start(stateDir, hostname, authKey string) (string, error) {
	mu.Lock()
	defer mu.Unlock()

	if current != nil {
		return current.proxyAddr, nil
	}
	if stateDir == "" {
		return "", errors.New("tsnetferry: stateDir must not be empty")
	}
	if hostname == "" {
		hostname = "ferry-phone"
	}
	if err := os.MkdirAll(stateDir, 0o700); err != nil {
		return "", fmt.Errorf("tsnetferry: creating state dir: %w", err)
	}

	n := &node{state: "starting"}
	n.srv = &tsnet.Server{
		Dir:      stateDir,
		Hostname: hostname,
		AuthKey:  authKey,
		// Ephemeral is deliberately false: the node keeps its identity across app
		// restarts, so ACL rules and the tailnet device list stay stable.
		Ephemeral: false,
	}
	// tsnet reports the interactive-login URL through its logger, so that is where we
	// pick it up rather than driving the IPN bus by hand.
	n.srv.Logf = func(format string, args ...any) {
		msg := fmt.Sprintf(format, args...)
		if u := loginURLPattern.FindString(msg); u != "" {
			n.setLoginURL(u)
		}
	}

	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		n.srv.Close()
		return "", fmt.Errorf("tsnetferry: listening for the local proxy: %w", err)
	}
	n.listener = ln
	n.proxyAddr = ln.Addr().String()

	transport := &http.Transport{
		DialContext:           n.srv.Dial,
		ForceAttemptHTTP2:     false,
		MaxIdleConnsPerHost:   4,
		IdleConnTimeout:       90 * time.Second,
		ResponseHeaderTimeout: 60 * time.Second,
	}
	n.httpSrv = &http.Server{
		Handler: &proxyHandler{dial: n.srv.Dial, transport: transport},
		// A season is tens of gigabytes: no write timeout, or long downloads die.
		ReadHeaderTimeout: 30 * time.Second,
	}

	go func() {
		if err := n.httpSrv.Serve(ln); err != nil && !errors.Is(err, http.ErrServerClosed) {
			n.setErr(fmt.Errorf("proxy stopped: %w", err))
		}
	}()

	go func() {
		// Up blocks until the node is authenticated and has an address.
		if _, err := n.srv.Up(context.Background()); err != nil {
			n.setErr(fmt.Errorf("tailnet did not come up: %w", err))
			return
		}
		n.setState("running")
	}()

	current = n
	return n.proxyAddr, nil
}

// Status reports the node's state: "starting", "needs-login: <url>", "running",
// "error: <detail>", or "stopped" when Start has not been called.
func Status() string {
	mu.Lock()
	n := current
	mu.Unlock()
	if n == nil {
		return "stopped"
	}
	return n.describe()
}

// ProxyAddr returns the local proxy address, or "" when the node is not running.
func ProxyAddr() string {
	mu.Lock()
	defer mu.Unlock()
	if current == nil {
		return ""
	}
	return current.proxyAddr
}

// Stop shuts the proxy and the tailnet node down. Safe to call when already stopped.
func Stop() {
	mu.Lock()
	n := current
	current = nil
	mu.Unlock()
	if n == nil {
		return
	}
	n.setState("stopped")
	if n.httpSrv != nil {
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		_ = n.httpSrv.Shutdown(ctx)
	}
	if n.srv != nil {
		_ = n.srv.Close()
	}
}

// DialFunc dials a host through the tailnet.
type DialFunc func(ctx context.Context, network, addr string) (net.Conn, error)

// proxyHandler serves both proxy styles OkHttp uses: CONNECT for https, and absolute
// URI requests for plain http.
type proxyHandler struct {
	dial      DialFunc
	transport http.RoundTripper
}

func (h *proxyHandler) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	if r.Method == http.MethodConnect {
		h.handleConnect(w, r)
		return
	}
	h.handleAbsolute(w, r)
}

func (h *proxyHandler) handleConnect(w http.ResponseWriter, r *http.Request) {
	target := hostPortWithDefault(r.Host, "443")
	upstream, err := h.dial(r.Context(), "tcp", target)
	if err != nil {
		http.Error(w, "tsnet dial failed: "+err.Error(), http.StatusBadGateway)
		return
	}
	defer upstream.Close()

	hijacker, ok := w.(http.Hijacker)
	if !ok {
		http.Error(w, "proxy cannot hijack this connection", http.StatusInternalServerError)
		return
	}
	client, buffered, err := hijacker.Hijack()
	if err != nil {
		http.Error(w, "hijack failed: "+err.Error(), http.StatusInternalServerError)
		return
	}
	defer client.Close()

	if _, err := client.Write([]byte("HTTP/1.1 200 Connection Established\r\n\r\n")); err != nil {
		return
	}
	// Anything the client already pipelined into the buffer must go first.
	if buffered != nil && buffered.Reader.Buffered() > 0 {
		if _, err := io.CopyN(upstream, buffered, int64(buffered.Reader.Buffered())); err != nil {
			return
		}
	}

	done := make(chan struct{}, 2)
	go func() { _, _ = io.Copy(upstream, client); done <- struct{}{} }()
	go func() { _, _ = io.Copy(client, upstream); done <- struct{}{} }()
	<-done
}

func (h *proxyHandler) handleAbsolute(w http.ResponseWriter, r *http.Request) {
	if !r.URL.IsAbs() {
		// A relative request means something pointed a browser at the proxy port
		// itself. Say so rather than looping.
		http.Error(w, "this port is ferry's tsnet HTTP proxy; send absolute-URI or CONNECT requests", http.StatusBadRequest)
		return
	}

	outbound := r.Clone(r.Context())
	outbound.RequestURI = ""
	outbound.Host = r.URL.Host
	stripHopByHop(outbound.Header)

	res, err := h.transport.RoundTrip(outbound)
	if err != nil {
		http.Error(w, "tsnet request failed: "+err.Error(), http.StatusBadGateway)
		return
	}
	defer res.Body.Close()

	header := w.Header()
	for key, values := range res.Header {
		for _, value := range values {
			header.Add(key, value)
		}
	}
	stripHopByHop(header)
	w.WriteHeader(res.StatusCode)
	_, _ = io.Copy(w, res.Body)
}

// hopByHopHeaders must not be forwarded by a proxy (RFC 9110 7.6.1).
var hopByHopHeaders = []string{
	"Connection", "Proxy-Connection", "Keep-Alive", "Proxy-Authenticate",
	"Proxy-Authorization", "Te", "Trailer", "Transfer-Encoding", "Upgrade",
}

func stripHopByHop(h http.Header) {
	for _, name := range hopByHopHeaders {
		h.Del(name)
	}
}

// hostPortWithDefault adds a port when the CONNECT target omitted one.
func hostPortWithDefault(hostport, defaultPort string) string {
	if hostport == "" {
		return ""
	}
	if _, _, err := net.SplitHostPort(hostport); err == nil {
		return hostport
	}
	// A bare IPv6 literal still needs brackets before a port can be appended.
	if strings.Count(hostport, ":") > 1 && !strings.HasPrefix(hostport, "[") {
		return "[" + hostport + "]:" + defaultPort
	}
	return net.JoinHostPort(hostport, defaultPort)
}

// ProxyURL is a convenience for the Kotlin side: "http://127.0.0.1:PORT".
func ProxyURL() string {
	addr := ProxyAddr()
	if addr == "" {
		return ""
	}
	u := url.URL{Scheme: "http", Host: addr}
	return u.String()
}
