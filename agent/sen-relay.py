#!/usr/bin/env python3
"""sen-relay - replaces the stopped local panel of a server converted into a node.

Nginx (or anything else) still forwards the old panel URL to 127.0.0.1:<PORT>. With the
panel stopped it answered "502 Bad Gateway", and the Surfeo app does not try another
server after a 5xx. This relay answers every request with a 308 redirect to the master
panel (same path and query); the app follows it with the same method and body, and the
master holds all the accounts, devices and keys of this server.

Config: /etc/novaxtunnel/relay.conf  MASTER_URL="https://panel:2045"  PORT="3000"
"""
import http.server
import socketserver

CONF = '/etc/novaxtunnel/relay.conf'


def read_vars(path):
    out = {}
    try:
        with open(path) as f:
            for line in f:
                line = line.strip()
                if '=' in line and not line.startswith('#'):
                    k, v = line.split('=', 1)
                    out[k.strip()] = v.strip().strip('"').strip("'")
    except OSError:
        pass
    return out


conf = read_vars(CONF)
MASTER = conf.get('MASTER_URL', '').rstrip('/')
PORT = int(conf.get('PORT') or 3000)


class Relay(http.server.BaseHTTPRequestHandler):
    server_version = 'sen-relay'

    def _go(self):
        self.send_response(308)
        self.send_header('Location', MASTER + self.path)
        self.send_header('Cache-Control', 'no-store')
        self.send_header('Content-Length', '0')
        self.end_headers()

    do_GET = do_POST = do_PUT = do_PATCH = do_DELETE = do_HEAD = do_OPTIONS = _go

    def log_message(self, *args):
        pass


class Server(socketserver.ThreadingMixIn, http.server.HTTPServer):
    daemon_threads = True
    allow_reuse_address = True


if __name__ == '__main__':
    if not MASTER:
        raise SystemExit(f'{CONF} : MASTER_URL manquant')
    Server(('127.0.0.1', PORT), Relay).serve_forever()
