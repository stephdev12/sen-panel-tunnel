// senproxy - SEN PANEL TUNNEL native WebSocket / HTTP-payload tunnel proxy.
//
// Drop-in replacement for novaxtunnel_pyproxy.py (same command-line flags), built for
// throughput and concurrency:
//   - one goroutine pair per connection, spread over ALL CPU cores (Python used one core);
//   - TCP<->TCP relaying through io.Copy, which Linux turns into splice(2): the payload
//     never gets copied into user space (zero-copy);
//   - SO_REUSEPORT listener, large accept backlog, TCP keepalive tuned for mobile links;
//   - X-Real-Host restricted to this machine by default, so the port cannot be abused as
//     an open relay to the internet (use --allow-any-host to restore the old behavior).
package main

import (
	"bytes"
	"context"
	"flag"
	"fmt"
	"io"
	"log"
	"net"
	"os"
	"os/signal"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"time"
)

const version = "senproxy 1.0.0"

var (
	bindAddr     string
	listenPort   int
	respCode     string
	respMsg      string
	defaultHost  string
	allowAnyHost bool
	showVersion  bool

	response []byte
	active   int64
	total    uint64
)

func init() {
	flag.StringVar(&bindAddr, "b", "0.0.0.0", "bind address")
	flag.StringVar(&bindAddr, "bind", "0.0.0.0", "bind address")
	flag.IntVar(&listenPort, "p", 0, "listen port")
	flag.IntVar(&listenPort, "port", 0, "listen port")
	flag.StringVar(&respCode, "response-code", "101", "HTTP status code sent to the client")
	flag.StringVar(&respMsg, "response-msg", "@SENPANEL", "HTTP status message sent to the client")
	flag.StringVar(&defaultHost, "default-host", "127.0.0.1:22", "target when no X-Real-Host header is sent")
	flag.BoolVar(&allowAnyHost, "allow-any-host", false, "allow X-Real-Host to point outside this server (open relay, not recommended)")
	flag.BoolVar(&showVersion, "version", false, "print version and exit")
}

// findHeader mirrors the Python proxy: case-sensitive "Name: value" lookup.
func findHeader(head []byte, name string) string {
	idx := bytes.Index(head, []byte(name+": "))
	if idx == -1 {
		return ""
	}
	rest := head[idx+len(name)+2:]
	end := bytes.Index(rest, []byte("\r\n"))
	if end == -1 {
		return ""
	}
	return strings.TrimSpace(string(rest[:end]))
}

// ---- local-target check (prevents open relay) ----

var (
	localMu      sync.RWMutex
	localIPs     map[string]bool
	localRefresh time.Time
	resolveCache sync.Map // host -> resolveEntry
)

type resolveEntry struct {
	local   bool
	expires time.Time
}

func refreshLocalIPs() map[string]bool {
	localMu.RLock()
	if localIPs != nil && time.Since(localRefresh) < time.Minute {
		m := localIPs
		localMu.RUnlock()
		return m
	}
	localMu.RUnlock()
	m := map[string]bool{"127.0.0.1": true, "::1": true, "0.0.0.0": true}
	if addrs, err := net.InterfaceAddrs(); err == nil {
		for _, a := range addrs {
			if ipn, ok := a.(*net.IPNet); ok {
				m[ipn.IP.String()] = true
			}
		}
	}
	localMu.Lock()
	localIPs, localRefresh = m, time.Now()
	localMu.Unlock()
	return m
}

func isLocalHost(host string) bool {
	host = strings.Trim(host, "[]")
	if host == "" || strings.EqualFold(host, "localhost") {
		return true
	}
	locals := refreshLocalIPs()
	if ip := net.ParseIP(host); ip != nil {
		return ip.IsLoopback() || locals[ip.String()]
	}
	if v, ok := resolveCache.Load(host); ok {
		e := v.(resolveEntry)
		if time.Now().Before(e.expires) {
			return e.local
		}
	}
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	ips, err := net.DefaultResolver.LookupIPAddr(ctx, host)
	local := false
	if err == nil {
		for _, ip := range ips {
			if ip.IP.IsLoopback() || locals[ip.IP.String()] {
				local = true
				break
			}
		}
	}
	resolveCache.Store(host, resolveEntry{local: local, expires: time.Now().Add(5 * time.Minute)})
	return local
}

// ---- socket tuning ----

func tuneTCP(c net.Conn) {
	tc, ok := c.(*net.TCPConn)
	if !ok {
		return
	}
	_ = tc.SetNoDelay(true)
	_ = tc.SetKeepAliveConfig(net.KeepAliveConfig{
		Enable:   true,
		Idle:     60 * time.Second,
		Interval: 15 * time.Second,
		Count:    4,
	})
}

func reusePort(network, address string, c syscall.RawConn) error {
	var serr error
	err := c.Control(func(fd uintptr) {
		serr = syscall.SetsockoptInt(int(fd), syscall.SOL_SOCKET, 0xf /* SO_REUSEPORT */, 1)
	})
	if err != nil {
		return err
	}
	return serr
}

// ---- relay ----

func relay(a, b *net.TCPConn) {
	var wg sync.WaitGroup
	wg.Add(2)
	var once sync.Once
	finish := func() {
		// When one direction ends, give the other a short grace period to flush.
		once.Do(func() {
			deadline := time.Now().Add(30 * time.Second)
			_ = a.SetDeadline(deadline)
			_ = b.SetDeadline(deadline)
		})
	}
	go func() {
		defer wg.Done()
		_, _ = io.Copy(b, a) // splice(2) on Linux
		_ = b.CloseWrite()
		finish()
	}()
	go func() {
		defer wg.Done()
		_, _ = io.Copy(a, b)
		_ = a.CloseWrite()
		finish()
	}()
	wg.Wait()
}

func handle(client net.Conn) {
	atomic.AddInt64(&active, 1)
	atomic.AddUint64(&total, 1)
	defer atomic.AddInt64(&active, -1)
	defer client.Close()
	tuneTCP(client)

	buf := make([]byte, 65536)
	_ = client.SetReadDeadline(time.Now().Add(15 * time.Second))
	n, err := client.Read(buf)
	if err != nil || n == 0 {
		return
	}
	head := buf[:n]

	hostPort := findHeader(head, "X-Real-Host")
	if hostPort == "" {
		hostPort = defaultHost
	}
	if findHeader(head, "X-Split") != "" {
		_ = client.SetReadDeadline(time.Now().Add(10 * time.Second))
		if _, err := client.Read(buf); err != nil {
			return
		}
	}
	_ = client.SetReadDeadline(time.Time{})

	if hostPort == "" {
		_, _ = client.Write([]byte("HTTP/1.1 400 NoXRealHost!\r\n\r\n"))
		return
	}

	host, port := hostPort, "443"
	if i := strings.LastIndex(hostPort, ":"); i != -1 {
		host, port = hostPort[:i], hostPort[i+1:]
		if _, err := strconv.Atoi(port); err != nil {
			return
		}
	}
	if !allowAnyHost && !isLocalHost(host) {
		// Never relay to third-party hosts: fall back to the local SSH server instead.
		h, p, err := net.SplitHostPort(defaultHost)
		if err != nil {
			return
		}
		host, port = h, p
	}

	target, err := net.DialTimeout("tcp", net.JoinHostPort(strings.Trim(host, "[]"), port), 10*time.Second)
	if err != nil {
		return
	}
	defer target.Close()
	tuneTCP(target)

	if _, err := client.Write(response); err != nil {
		return
	}

	ct, ok1 := client.(*net.TCPConn)
	tt, ok2 := target.(*net.TCPConn)
	if ok1 && ok2 {
		relay(ct, tt)
		return
	}
	go func() { _, _ = io.Copy(target, client); target.Close() }()
	_, _ = io.Copy(client, target)
}

func main() {
	flag.Parse()
	if showVersion {
		fmt.Println(version)
		return
	}
	if listenPort <= 0 || listenPort > 65535 {
		fmt.Fprintln(os.Stderr, "missing or invalid -p/--port")
		os.Exit(2)
	}
	response = []byte(fmt.Sprintf("HTTP/1.1 %s %s\r\n\r\n", respCode, respMsg))

	lc := net.ListenConfig{Control: reusePort, KeepAlive: -1}
	ln, err := lc.Listen(context.Background(), "tcp", net.JoinHostPort(bindAddr, strconv.Itoa(listenPort)))
	if err != nil {
		log.Fatalf("listen: %v", err)
	}
	log.Printf("%s listening on %s:%d (response %s)", version, bindAddr, listenPort, respCode)

	// SIGUSR1 prints live statistics to the journal.
	sig := make(chan os.Signal, 1)
	signal.Notify(sig, syscall.SIGUSR1)
	go func() {
		for range sig {
			log.Printf("active=%d total=%d", atomic.LoadInt64(&active), atomic.LoadUint64(&total))
		}
	}()

	var backoff time.Duration
	for {
		c, err := ln.Accept()
		if err != nil {
			if backoff == 0 {
				backoff = 5 * time.Millisecond
			} else if backoff < time.Second {
				backoff *= 2
			}
			time.Sleep(backoff)
			continue
		}
		backoff = 0
		go handle(c)
	}
}
