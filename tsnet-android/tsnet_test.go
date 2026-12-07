package tsnetferry

import (
	"bufio"
	"context"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"testing"
	"time"
)

// Fixed mod time so http.ServeContent produces deterministic validators.
var testModTime = time.Unix(1765000000, 0)

// The proxy is tested with a dial function that reaches a local test server instead of
// the tailnet. That exercises everything except tsnet itself, which needs a real
// tailnet and cannot be unit-tested here.
func testProxy(t *testing.T, dial DialFunc) *httptest.Server {
	t.Helper()
	handler := &proxyHandler{
		dial:      dial,
		transport: &http.Transport{DialContext: dial},
	}
	proxy := httptest.NewServer(handler)
	t.Cleanup(proxy.Close)
	return proxy
}

func directDial(ctx context.Context, network, addr string) (net.Conn, error) {
	var d net.Dialer
	return d.DialContext(ctx, network, addr)
}

func TestAbsoluteURIRequestIsForwarded(t *testing.T) {
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if got := r.Header.Get("Authorization"); got != "Bearer token" {
			t.Errorf("Authorization header not forwarded, got %q", got)
		}
		w.Header().Set("X-Ferry-Test", "yes")
		w.WriteHeader(http.StatusOK)
		_, _ = io.WriteString(w, "hello from the tailnet")
	}))
	defer upstream.Close()

	proxy := testProxy(t, directDial)
	proxyURL, err := url.Parse(proxy.URL)
	if err != nil {
		t.Fatal(err)
	}

	client := &http.Client{Transport: &http.Transport{Proxy: http.ProxyURL(proxyURL)}}
	req, err := http.NewRequest(http.MethodGet, upstream.URL+"/health", nil)
	if err != nil {
		t.Fatal(err)
	}
	req.Header.Set("Authorization", "Bearer token")

	res, err := client.Do(req)
	if err != nil {
		t.Fatalf("proxied request failed: %v", err)
	}
	defer res.Body.Close()

	body, _ := io.ReadAll(res.Body)
	if string(body) != "hello from the tailnet" {
		t.Errorf("body = %q", body)
	}
	if res.Header.Get("X-Ferry-Test") != "yes" {
		t.Error("response headers were not forwarded")
	}
}

func TestRangeRequestsSurviveTheProxy(t *testing.T) {
	// Resumable downloads are the whole point of the file server, so Range and 206
	// must pass through untouched.
	payload := strings.Repeat("ferry", 400)
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		http.ServeContent(w, r, "episode.mkv", testModTime, strings.NewReader(payload))
	}))
	defer upstream.Close()

	proxy := testProxy(t, directDial)
	proxyURL, _ := url.Parse(proxy.URL)
	client := &http.Client{Transport: &http.Transport{Proxy: http.ProxyURL(proxyURL)}}

	req, _ := http.NewRequest(http.MethodGet, upstream.URL+"/files/x", nil)
	req.Header.Set("Range", "bytes=10-19")
	res, err := client.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer res.Body.Close()

	if res.StatusCode != http.StatusPartialContent {
		t.Fatalf("status = %d, want 206", res.StatusCode)
	}
	body, _ := io.ReadAll(res.Body)
	if string(body) != payload[10:20] {
		t.Errorf("range body = %q, want %q", body, payload[10:20])
	}
}

func TestConnectTunnelsBytesBothWays(t *testing.T) {
	// A minimal echo server stands in for an HTTPS endpoint on the tailnet.
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer listener.Close()
	go func() {
		conn, err := listener.Accept()
		if err != nil {
			return
		}
		defer conn.Close()
		_, _ = io.Copy(conn, conn)
	}()

	proxy := testProxy(t, directDial)

	conn, err := net.Dial("tcp", strings.TrimPrefix(proxy.URL, "http://"))
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()

	if _, err := io.WriteString(conn, "CONNECT "+listener.Addr().String()+" HTTP/1.1\r\nHost: "+listener.Addr().String()+"\r\n\r\n"); err != nil {
		t.Fatal(err)
	}
	// Read exactly the status line and the blank line that ends the headers; reading
	// one byte more would block forever, because the tunnel is now byte-for-byte.
	reader := bufio.NewReader(conn)
	status, err := reader.ReadString('\n')
	if err != nil {
		t.Fatal(err)
	}
	if !strings.HasPrefix(status, "HTTP/1.1 200 Connection Established") {
		t.Fatalf("CONNECT response = %q", status)
	}
	if blank, err := reader.ReadString('\n'); err != nil || strings.TrimSpace(blank) != "" {
		t.Fatalf("expected a blank line after the CONNECT status, got %q (%v)", blank, err)
	}

	if _, err := io.WriteString(conn, "ping"); err != nil {
		t.Fatal(err)
	}
	echo := make([]byte, 4)
	if _, err := io.ReadFull(reader, echo); err != nil {
		t.Fatal(err)
	}
	if string(echo) != "ping" {
		t.Errorf("tunnelled bytes = %q", echo)
	}
}

func TestDialFailureIsABadGateway(t *testing.T) {
	proxy := testProxy(t, func(ctx context.Context, network, addr string) (net.Conn, error) {
		return nil, context.DeadlineExceeded
	})
	proxyURL, _ := url.Parse(proxy.URL)
	client := &http.Client{Transport: &http.Transport{Proxy: http.ProxyURL(proxyURL)}}

	res, err := client.Get("http://server.tailnet.ts.net/health")
	if err != nil {
		t.Fatal(err)
	}
	defer res.Body.Close()
	if res.StatusCode != http.StatusBadGateway {
		t.Errorf("status = %d, want 502", res.StatusCode)
	}
}

func TestRelativeRequestExplainsItself(t *testing.T) {
	// Pointing a browser at the proxy port must not loop or hang.
	proxy := testProxy(t, directDial)
	res, err := http.Get(proxy.URL + "/")
	if err != nil {
		t.Fatal(err)
	}
	defer res.Body.Close()
	if res.StatusCode != http.StatusBadRequest {
		t.Errorf("status = %d, want 400", res.StatusCode)
	}
	body, _ := io.ReadAll(res.Body)
	if !strings.Contains(string(body), "HTTP proxy") {
		t.Errorf("body = %q", body)
	}
}

func TestHostPortWithDefault(t *testing.T) {
	cases := map[string]string{
		"server.ts.net:8443": "server.ts.net:8443",
		"server.ts.net":      "server.ts.net:443",
		"100.64.0.1":         "100.64.0.1:443",
		"[fd7a::1]:8443":     "[fd7a::1]:8443",
		"fd7a::1":            "[fd7a::1]:443",
		"":                   "",
	}
	for in, want := range cases {
		if got := hostPortWithDefault(in, "443"); got != want {
			t.Errorf("hostPortWithDefault(%q) = %q, want %q", in, got, want)
		}
	}
}

func TestStatusBeforeStart(t *testing.T) {
	if got := Status(); got != "stopped" {
		t.Errorf("Status() = %q before Start, want %q", got, "stopped")
	}
	if got := ProxyAddr(); got != "" {
		t.Errorf("ProxyAddr() = %q before Start, want empty", got)
	}
	if got := ProxyURL(); got != "" {
		t.Errorf("ProxyURL() = %q before Start, want empty", got)
	}
	Stop() // must be safe when nothing is running
}

func TestStartRejectsAnEmptyStateDir(t *testing.T) {
	if _, err := Start("", "ferry-phone", ""); err == nil {
		t.Error("Start with an empty stateDir should fail: tsnet needs somewhere to keep its keys")
	}
}

func TestLoginURLIsRecognised(t *testing.T) {
	// Status() must surface the interactive-login URL, which is picked out of tsnet's
	// log output.
	n := &node{state: "starting"}
	n.srv = nil
	line := "To authenticate, visit: https://login.tailscale.com/a/0123456789abcdef"
	match := loginURLPattern.FindString(line)
	if match != "https://login.tailscale.com/a/0123456789abcdef" {
		t.Fatalf("login URL not matched, got %q", match)
	}
	n.setLoginURL(match)
	if got := n.describe(); got != "needs-login: "+match {
		t.Errorf("describe() = %q", got)
	}
}

func TestStateTransitionsAreReported(t *testing.T) {
	n := &node{state: "starting"}
	if got := n.describe(); got != "starting" {
		t.Errorf("describe() = %q, want starting", got)
	}
	n.setState("running")
	if got := n.describe(); got != "running" {
		t.Errorf("describe() = %q, want running", got)
	}
	n.setErr(context.DeadlineExceeded)
	if got := n.describe(); !strings.HasPrefix(got, "error: ") {
		t.Errorf("describe() = %q, want an error: prefix", got)
	}
}
