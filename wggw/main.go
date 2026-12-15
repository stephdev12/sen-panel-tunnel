// sen-wggw - WireGuard over the payload/WebSocket path (SEN PANEL).
//
// HAProxy sends connections whose first request line asks for /wg here (same routing as
// /vless). The gateway answers "101 Switching Protocols" like senproxy does for SSH, so the
// carrier / CloudFront path is the same as for the SSH payload. After that the TCP stream
// carries WireGuard UDP datagrams, each one prefixed with its length (2 bytes, big endian),
// in both directions. Every connection gets its own UDP socket to the local WireGuard: when
// the phone reconnects the transport, WireGuard sees a new source port and roams; the
// WireGuard session, and the user's connections inside it, survive.
package main

import (
	"bufio"
	"encoding/binary"
	"flag"
	"io"
	"log"
	"net"
	"strings"
	"sync"
	"time"
)

var (
	listen  = flag.String("l", "127.0.0.1:2455", "listen address (HAProxy backend)")
	target  = flag.String("t", "127.0.0.1:51820", "local WireGuard UDP address")
	idle    = flag.Duration("idle", 5*time.Minute, "close a link idle in both directions for this long")
	version = flag.Bool("version", false, "print version")
)

const maxDatagram = 65535

func main() {
	flag.Parse()
	if *version {
		println("sen-wggw 1.0")
		return
	}
	ln, err := net.Listen("tcp", *listen)
	if err != nil {
		log.Fatal(err)
	}
	log.Printf("sen-wggw: %s -> %s", *listen, *target)
	for {
		c, err := ln.Accept()
		if err != nil {
			time.Sleep(100 * time.Millisecond)
			continue
		}
		go handle(c)
	}
}

// readRequest consumes the HTTP request(s) of the payload up to the end of its headers.
func readRequest(br *bufio.Reader) error {
	for {
		line, err := br.ReadString('\n')
		if err != nil {
			return err
		}
		if strings.TrimRight(line, "\r\n") == "" {
			return nil
		}
		if len(line) > 8192 {
			return io.ErrShortBuffer
		}
	}
}

func handle(c net.Conn) {
	defer c.Close()
	if tc, ok := c.(*net.TCPConn); ok {
		tc.SetNoDelay(true)
		tc.SetKeepAlive(true)
	}
	c.SetReadDeadline(time.Now().Add(15 * time.Second))
	br := bufio.NewReaderSize(c, 64*1024)
	if err := readRequest(br); err != nil {
		return
	}
	c.SetReadDeadline(time.Time{})
	if _, err := c.Write([]byte("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n")); err != nil {
		return
	}

	raddr, err := net.ResolveUDPAddr("udp", *target)
	if err != nil {
		return
	}
	u, err := net.DialUDP("udp", nil, raddr)
	if err != nil {
		return
	}
	defer u.Close()

	var (
		mu   sync.Mutex
		last = time.Now()
	)
	touch := func() { mu.Lock(); last = time.Now(); mu.Unlock() }
	done := make(chan struct{})
	var once sync.Once
	stop := func() { once.Do(func() { close(done); c.Close(); u.Close() }) }

	// phone -> WireGuard
	go func() {
		defer stop()
		hdr := make([]byte, 2)
		buf := make([]byte, maxDatagram)
		for {
			if _, err := io.ReadFull(br, hdr); err != nil {
				return
			}
			n := int(binary.BigEndian.Uint16(hdr))
			if n == 0 {
				continue
			}
			if _, err := io.ReadFull(br, buf[:n]); err != nil {
				return
			}
			touch()
			if _, err := u.Write(buf[:n]); err != nil {
				return
			}
		}
	}()

	// WireGuard -> phone
	go func() {
		defer stop()
		bw := bufio.NewWriterSize(c, 64*1024)
		buf := make([]byte, maxDatagram+2)
		for {
			n, err := u.Read(buf[2:])
			if err != nil {
				return
			}
			binary.BigEndian.PutUint16(buf, uint16(n))
			touch()
			if _, err := bw.Write(buf[:n+2]); err != nil {
				return
			}
			if err := bw.Flush(); err != nil {
				return
			}
		}
	}()

	// idle watchdog (WireGuard keepalive every 25 s keeps a live link busy)
	t := time.NewTicker(30 * time.Second)
	defer t.Stop()
	for {
		select {
		case <-done:
			return
		case <-t.C:
			mu.Lock()
			quiet := time.Since(last)
			mu.Unlock()
			if quiet > *idle {
				stop()
				return
			}
		}
	}
}
