#!/usr/bin/env bash
# =============================================================================
# sen-wireguard.sh - WireGuard on a SEN PANEL server (step 1, isolated, reversible)
#
# WireGuard has no session to keep alive: when the phone sleeps or switches between
# 4G and Wi-Fi, traffic simply resumes and the user's connections survive. This script
# adds a WireGuard server NEXT TO the existing tunnels; it does not touch SSH, HAProxy,
# Xray, the limiter or the accounts.
#
#   sudo bash sen-wireguard.sh install [--port 51820]
#   sudo bash sen-wireguard.sh test-client [name]   client config + QR code for the
#                                                   official WireGuard app (stability test)
#   sudo bash sen-wireguard.sh link [name]         one-time download link of a client config
#                                                   (open it on the phone, then WireGuard >
#                                                   Import from file) - no QR code needed
#   sudo bash sen-wireguard.sh status
#   sudo bash sen-wireguard.sh remove               back exactly to the previous state
#
# Note: direct WireGuard (UDP) does NOT go through CloudFront, so the payload/free-data
# trick does not apply to it. That comes with the WebSocket wrapping, a later step.
# =============================================================================
set -uo pipefail

DIR=/etc/wireguard
CONF=$DIR/sen0.conf
STATE=$DIR/sen-state
SYSCTL=/etc/sysctl.d/96-sen-wireguard.conf
IFACE=sen0
NET_PREFIX=10.66            # clients 10.66.x.y, server 10.66.0.1
MTU=1280                    # safe on every mobile network
HAP_CFG=/etc/haproxy/haproxy.cfg
GW_BIN=/usr/local/bin/sen-wggw
GW_UNIT=/etc/systemd/system/sen-wggw.service
GW_PORT=2455
SRC_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" 2>/dev/null && pwd)"

C_G=$'\e[32m'; C_Y=$'\e[33m'; C_R=$'\e[31m'; C_0=$'\e[0m'
ok()   { echo "${C_G}[OK]${C_0} $*"; }
warn() { echo "${C_Y}[!!]${C_0} $*"; }
err()  { echo "${C_R}[XX]${C_0} $*"; }

[[ $EUID -eq 0 ]] || { err "Lance ce script en root."; exit 1; }
CMD="${1:-status}"; shift || true
PORT=51820
while [[ $# -gt 0 ]]; do
    case "$1" in
        --port) PORT="$2"; shift 2 ;;
        *) ARG="$1"; shift ;;
    esac
done

wan_if() { ip -4 route ls 2>/dev/null | awk '/^default/ {for(i=1;i<=NF;i++) if($i=="dev") {print $(i+1); exit}}'; }
public_ip() { curl -4 -s -m 6 https://api.ipify.org || hostname -I | awk '{print $1}'; }

cmd_install() {
    if [[ -f "$CONF" ]]; then
        ok "WireGuard déjà installé ($CONF)."
        . "$STATE"; systemctl is-active --quiet sen-wggw || setup_gateway
        cmd_status; return
    fi
    local virt; virt=$(systemd-detect-virt 2>/dev/null || echo none)
    if [[ "$virt" == "lxc" || "$virt" == "openvz" ]]; then
        err "Conteneur $virt : le module noyau WireGuard n'est pas disponible ici. Utilise un VPS KVM."; exit 1
    fi
    [[ "$PORT" =~ ^[0-9]+$ ]] || { err "--port invalide"; exit 1; }
    if ss -Hlun "sport = :$PORT" 2>/dev/null | grep -q .; then err "Le port UDP $PORT est déjà utilisé."; exit 1; fi

    export DEBIAN_FRONTEND=noninteractive
    command -v wg >/dev/null || apt-get install -y wireguard-tools >/dev/null 2>&1 || { err "Installation de wireguard-tools impossible"; exit 1; }
    modprobe wireguard 2>/dev/null || { err "Module noyau wireguard indisponible"; exit 1; }

    local wan; wan=$(wan_if); [[ -n "$wan" ]] || { err "Interface réseau introuvable"; exit 1; }
    mkdir -p "$DIR/sen-clients"; chmod 700 "$DIR"
    umask 077
    wg genkey | tee "$DIR/sen-server.key" | wg pubkey > "$DIR/sen-server.pub"

    cat > "$CONF" <<EOF
# SEN PANEL WireGuard (sen-wireguard.sh) - remove with: sen-wireguard.sh remove
[Interface]
Address = ${NET_PREFIX}.0.1/16
ListenPort = $PORT
MTU = $MTU
PrivateKey = $(cat "$DIR/sen-server.key")
PostUp = iptables -t nat -A POSTROUTING -s ${NET_PREFIX}.0.0/16 -o $wan -j MASQUERADE; iptables -A FORWARD -i $IFACE -j ACCEPT; iptables -A FORWARD -o $IFACE -m state --state RELATED,ESTABLISHED -j ACCEPT
PostDown = iptables -t nat -D POSTROUTING -s ${NET_PREFIX}.0.0/16 -o $wan -j MASQUERADE; iptables -D FORWARD -i $IFACE -j ACCEPT; iptables -D FORWARD -o $IFACE -m state --state RELATED,ESTABLISHED -j ACCEPT
EOF

    # what to undo on remove
    {
        echo "PORT=$PORT"
        echo "FORWARD_BEFORE=$(sysctl -n net.ipv4.ip_forward)"
        echo "UFW_RULE=0"
    } > "$STATE"

    echo "net.ipv4.ip_forward = 1" > "$SYSCTL"
    sysctl -q -p "$SYSCTL"
    if command -v ufw >/dev/null && ufw status 2>/dev/null | grep -q "Status: active"; then
        ufw allow "$PORT/udp" >/dev/null 2>&1 && sed -i 's/^UFW_RULE=0/UFW_RULE=1/' "$STATE"
    fi

    systemctl enable --now "wg-quick@$IFACE" >/dev/null 2>&1
    if systemctl is-active --quiet "wg-quick@$IFACE"; then
        ok "WireGuard actif sur UDP $PORT (interface $IFACE, réseau ${NET_PREFIX}.0.0/16)"
        setup_gateway
        echo "     Test de stabilité : sudo bash $0 test-client moi"
    else
        err "Démarrage impossible : retour en arrière."; cmd_remove; exit 1
    fi
}

# WireGuard over the payload path: HAProxy sends /wg to sen-wggw, which answers 101 like
# senproxy and relays length-prefixed WireGuard datagrams to the local WireGuard.
setup_gateway() {
    local arch src; arch=$(uname -m)
    case "$arch" in x86_64|amd64) src="$SRC_DIR/wggw/sen-wggw-linux-amd64" ;; aarch64|arm64) src="$SRC_DIR/wggw/sen-wggw-linux-arm64" ;; *) warn "Passerelle : architecture $arch non prise en charge"; return ;; esac
    [[ -f "$src" ]] || { warn "Passerelle introuvable ($src) : git pull ?"; return; }
    install -m 755 "$src" "$GW_BIN"
    cat > "$GW_UNIT" <<EOF
[Unit]
Description=SEN PANEL WireGuard over payload/WebSocket (/wg)
After=network-online.target wg-quick@$IFACE.service
[Service]
ExecStart=$GW_BIN -l 127.0.0.1:$GW_PORT -t 127.0.0.1:$PORT
Restart=always
RestartSec=3
LimitNOFILE=1048576
[Install]
WantedBy=multi-user.target
EOF
    systemctl daemon-reload; systemctl enable --now sen-wggw >/dev/null 2>&1
    systemctl is-active --quiet sen-wggw && ok "Passerelle /wg active (127.0.0.1:$GW_PORT)" || { warn "Passerelle inactive (journalctl -u sen-wggw)"; return; }

    if [[ -f "$HAP_CFG" ]] && ! grep -q '# sen-wg:' "$HAP_CFG"; then
        cp -a "$HAP_CFG" "$HAP_CFG.wgtmp"
        python3 - "$HAP_CFG.wgtmp" "$GW_PORT" <<'PYEOF'
import sys
p, port = sys.argv[1], sys.argv[2]
lines = open(p).read().split('\n')
rules = ['    # sen-wg: WireGuard over payload goes to sen-wggw',
         '    acl is_sen_wg payload(0,0) -m reg "^[A-Z]+ /wg[/? ]"',
         '    use_backend sen_wg if is_sen_wg']
out = []
for line in lines:
    if line.strip() in ('use_backend direct_sshp if is_payload', 'use_backend direct_ssht if is_payload', 'use_backend direct_ssh if is_ssh'):
        out.extend(rules)
    out.append(line)
out += ['', '# sen-wg: backend', 'backend sen_wg', '    mode tcp', '    timeout tunnel 1d', '    server sen_wg 127.0.0.1:' + port]
open(p, 'w').write('\n'.join(out) + '\n')
PYEOF
        if haproxy -c -f "$HAP_CFG.wgtmp" >/dev/null 2>&1; then
            mv -f "$HAP_CFG.wgtmp" "$HAP_CFG"; systemctl reload haproxy && ok "HAProxy : /wg -> passerelle (rechargé sans coupure)"
        else
            rm -f "$HAP_CFG.wgtmp"; warn "HAProxy refuse la route /wg : configuration inchangée"
        fi
    fi
}

remove_gateway() {
    systemctl disable --now sen-wggw >/dev/null 2>&1
    rm -f "$GW_UNIT" "$GW_BIN"; systemctl daemon-reload
    if [[ -f "$HAP_CFG" ]] && grep -q '# sen-wg:' "$HAP_CFG"; then
        cp -a "$HAP_CFG" "$HAP_CFG.wgtmp"
        python3 - "$HAP_CFG.wgtmp" <<'PYEOF'
import sys
p = sys.argv[1]
drop = {'# sen-wg: WireGuard over payload goes to sen-wggw', 'acl is_sen_wg payload(0,0) -m reg "^[A-Z]+ /wg[/? ]"',
        'use_backend sen_wg if is_sen_wg', '# sen-wg: backend', 'backend sen_wg', 'timeout tunnel 1d'}
lines = open(p).read().split('\n')
out, in_backend = [], False
for line in lines:
    s = line.strip()
    if s == 'backend sen_wg':
        in_backend = True
        continue
    if in_backend:
        if s.startswith('mode tcp') or s.startswith('timeout tunnel') or s.startswith('server sen_wg'):
            continue
        in_backend = False
    if s in drop:
        continue
    out.append(line)
open(p, 'w').write('\n'.join(out).rstrip('\n') + '\n')
PYEOF
        if haproxy -c -f "$HAP_CFG.wgtmp" >/dev/null 2>&1; then mv -f "$HAP_CFG.wgtmp" "$HAP_CFG"; systemctl reload haproxy
        else rm -f "$HAP_CFG.wgtmp"; warn "Retrait de /wg dans HAProxy à vérifier à la main"; fi
    fi
}

cmd_test_client() {
    [[ -f "$CONF" ]] || { err "Installe d'abord : sudo bash $0 install"; exit 1; }
    local name="${ARG:-test}"; name=${name//[^a-zA-Z0-9_-]/}
    local n; n=$(ls "$DIR/sen-clients" 2>/dev/null | wc -l)
    local ip="${NET_PREFIX}.$(( (n + 2) / 250 )).$(( (n + 2) % 250 + 2 ))"
    umask 077
    local priv pub; priv=$(wg genkey); pub=$(echo "$priv" | wg pubkey)
    wg set "$IFACE" peer "$pub" allowed-ips "$ip/32"
    wg-quick save "$IFACE" >/dev/null 2>&1
    . "$STATE"
    local f="$DIR/sen-clients/$name.conf"
    cat > "$f" <<EOF
[Interface]
PrivateKey = $priv
Address = $ip/32
DNS = 1.1.1.1, 8.8.8.8
MTU = $MTU

[Peer]
PublicKey = $(cat "$DIR/sen-server.pub")
Endpoint = $(public_ip):$PORT
AllowedIPs = 0.0.0.0/0
PersistentKeepalive = 25
EOF
    ok "Client « $name » ($ip) : $f"
    echo; cat "$f"; echo
    if command -v qrencode >/dev/null || apt-get install -y qrencode >/dev/null 2>&1; then
        qrencode -t ansiutf8 < "$f"
        echo "Scanne ce QR code avec l'app WireGuard (Android : + > Scanner un code QR)."
    else
        echo "Copie ce texte dans l'app WireGuard (+ > Importer depuis un fichier)."
    fi
}

# Serves one client config ONCE (random path, random port, 5 min max), for phones that
# cannot scan the QR code. Plain HTTP: the test key crosses the network once, then the
# server stops and the port is closed again.
cmd_link() {
    local name="${ARG:-moi}"; name=${name//[^a-zA-Z0-9_-]/}
    local f="$DIR/sen-clients/$name.conf"
    [[ -f "$f" ]] || { echo "Client « $name » absent : création..."; ARG="$name" cmd_test_client >/dev/null; }
    [[ -f "$f" ]] || { err "Impossible de créer le client"; exit 1; }
    local port=$(( 20000 + RANDOM % 40000 )) token; token=$(head -c 12 /dev/urandom | od -An -tx1 | tr -d ' \n')
    local ufw=0
    if command -v ufw >/dev/null && ufw status 2>/dev/null | grep -q "Status: active"; then ufw allow "$port/tcp" >/dev/null 2>&1 && ufw=1; fi
    echo
    ok "Ouvre ce lien sur ton téléphone (valable une fois, 5 minutes) :"
    echo "     http://$(public_ip):$port/$token/sen-$name.conf"
    echo "     Puis dans l'app WireGuard : + > Importer depuis un fichier > sen-$name.conf"
    echo
    timeout 300 python3 - "$f" "$port" "$token" "$name" <<'PY'
import http.server, sys
path, port, token, name = sys.argv[1], int(sys.argv[2]), sys.argv[3], sys.argv[4]
data = open(path, 'rb').read()
class H(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        if self.path != f'/{token}/sen-{name}.conf':
            self.send_response(404); self.end_headers(); return
        self.send_response(200)
        self.send_header('Content-Type', 'application/octet-stream')
        self.send_header('Content-Disposition', f'attachment; filename="sen-{name}.conf"')
        self.send_header('Content-Length', str(len(data)))
        self.end_headers(); self.wfile.write(data)
        H.done = True
    def log_message(self, *a): pass
H.done = False
srv = http.server.HTTPServer(('0.0.0.0', port), H)
while not H.done:
    srv.handle_request()
print('Fichier téléchargé : lien désactivé.')
PY
    [[ $ufw == 1 ]] && ufw delete allow "$port/tcp" >/dev/null 2>&1
    true
}

cmd_status() {
    if [[ ! -f "$CONF" ]]; then echo "WireGuard SEN : non installé."; return; fi
    systemctl is-active --quiet "wg-quick@$IFACE" && ok "wg-quick@$IFACE actif" || warn "wg-quick@$IFACE arrêté"
    systemctl is-active --quiet sen-wggw && ok "Passerelle /wg active" || warn "Passerelle /wg absente ou arrêtée"
    wg show "$IFACE" 2>/dev/null | sed 's/^/  /'
}

cmd_remove() {
    remove_gateway
    systemctl disable --now "wg-quick@$IFACE" >/dev/null 2>&1
    ip link del "$IFACE" 2>/dev/null
    if [[ -f "$STATE" ]]; then
        . "$STATE"
        [[ "${UFW_RULE:-0}" == 1 ]] && ufw delete allow "${PORT}/udp" >/dev/null 2>&1
        rm -f "$SYSCTL"
        [[ "${FORWARD_BEFORE:-0}" == 0 ]] && sysctl -q -w net.ipv4.ip_forward=0
    fi
    rm -rf "$CONF" "$STATE" "$DIR/sen-server.key" "$DIR/sen-server.pub" "$DIR/sen-clients"
    ok "WireGuard SEN retiré : le serveur est revenu à son état précédent (SSH et le reste n'ont jamais été touchés)."
}

case "$CMD" in
    install) cmd_install ;;
    test-client) cmd_test_client ;;
    link) cmd_link ;;
    status) cmd_status ;;
    remove) cmd_remove ;;
    *) err "Commande : install | test-client [nom] | link [nom] | status | remove"; exit 1 ;;
esac
