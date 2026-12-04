#!/usr/bin/env bash
# =============================================================================
# sen-node.sh - Transforme un VPS neuf en serveur de tunnel relié au panel maître
#
# Commande fournie par le panel (Admin > Serveurs > Ajouter) :
#   curl -fsSL https://raw.githubusercontent.com/stephdev12/sen-panel-tunnel/main/sen-node.sh \
#     | sudo bash -s -- --master https://panel.exemple.com:2045 --token XXXX --ws-path /sen
#
# Installe : SSH (mot de passe), WebSocket/payload (HAProxy 80 + TLS 443 tout SNI ->
# senproxy natif), V2Ray (Xray VLESS + Trojan, chemins /vless et /trojan), badvpn-udpgw,
# UDP Custom, limiteur de connexions, optimisations réseau (BBR...), et sen-agent qui
# synchronise les comptes avec le maître toutes les 30 s.
# Ensuite il suffit de faire pointer une distribution CloudFront (origine HTTP, port 80)
# sur ce serveur.
# =============================================================================
set -uo pipefail

REPO_URL="https://github.com/stephdev12/sen-panel-tunnel.git"
INSTALL_DIR="/opt/nova-x-tunnel"
MASTER=""; TOKEN=""; WS_PATH="/sen"; INSECURE=0
SKIP_UDP=0

while [[ $# -gt 0 ]]; do
    case "$1" in
        --master) MASTER="${2%/}"; shift 2 ;;
        --token) TOKEN="$2"; shift 2 ;;
        --ws-path) WS_PATH="$2"; shift 2 ;;
        --insecure) INSECURE=1; shift ;;
        --skip-udp) SKIP_UDP=1; shift ;;
        *) echo "Option inconnue : $1"; exit 1 ;;
    esac
done
[[ "$WS_PATH" =~ ^/ ]] || WS_PATH="/$WS_PATH"

C_G=$'\e[32m'; C_Y=$'\e[33m'; C_R=$'\e[31m'; C_B=$'\e[36m'; C_0=$'\e[0m'
info() { echo "${C_B}[..]${C_0} $*"; }
ok()   { echo "${C_G}[OK]${C_0} $*"; }
warn() { echo "${C_Y}[!!]${C_0} $*"; }
err()  { echo "${C_R}[XX]${C_0} $*"; }

[[ $EUID -eq 0 ]] || { err "Lance ce script en root."; exit 1; }
[[ -n "$MASTER" && -n "$TOKEN" ]] || { err "Usage : sen-node.sh --master URL --token JETON [--ws-path /sen]"; exit 1; }
if [[ -f "$INSTALL_DIR/web-panel/.env" ]]; then
    err "Ce serveur héberge déjà le panel maître : il est déjà un serveur de tunnel (Serveur principal)."
    exit 1
fi
export DEBIAN_FRONTEND=noninteractive

# -----------------------------------------------------------------------------
info "1/9 Paquets"
apt-get update -y >/dev/null 2>&1
apt-get install -y git curl ca-certificates haproxy python3 openssl iptables psmisc procps \
    cmake g++ make >/dev/null 2>&1 || { err "apt-get install a échoué"; exit 1; }
ok "Paquets installés"

info "2/9 Code SEN PANEL"
if [[ -d "$INSTALL_DIR/.git" ]]; then git -C "$INSTALL_DIR" pull -q; else git clone -q "$REPO_URL" "$INSTALL_DIR"; fi
cd "$INSTALL_DIR" || exit 1
ok "Dépôt dans $INSTALL_DIR"

# -----------------------------------------------------------------------------
info "3/9 Vérification du maître"
CURL_OPTS=(-fsS -m 15 -H "Authorization: Bearer $TOKEN")
(( INSECURE )) && CURL_OPTS+=(-k)
if ! curl "${CURL_OPTS[@]}" "$MASTER/api/node/v1/state" -o /dev/null; then
    err "Le maître ($MASTER) refuse ce jeton ou est injoignable. Vérifie l'URL et le jeton (ajoute --insecure si son certificat n'est pas valide)."
    exit 1
fi
ok "Maître joignable, jeton accepté"

# -----------------------------------------------------------------------------
info "4/9 Pare-feu"
if command -v ufw >/dev/null && ufw status 2>/dev/null | grep -q "Status: active"; then
    for p in 22/tcp 80/tcp 443/tcp 7300/udp 1:65535/udp; do ufw allow "$p" >/dev/null 2>&1; done
    ok "ufw : 22, 80, 443 et UDP ouverts"
else
    ok "ufw inactif"
fi

# -----------------------------------------------------------------------------
info "5/9 SSH (connexion par mot de passe, redirection de ports)"
mkdir -p /etc/ssh/sshd_config.d
cat > /etc/ssh/sshd_config.d/00-sen-node.conf <<'EOF'
# SEN PANEL node: tunnel accounts log in with a password and forward ports
PasswordAuthentication yes
KbdInteractiveAuthentication yes
UsePAM yes
AllowTcpForwarding yes
PermitTunnel yes
GatewayPorts no
UseDNS no
EOF
grep -qE '^[[:space:]]*Include[[:space:]]+/etc/ssh/sshd_config\.d/' /etc/ssh/sshd_config \
    || sed -i '1i Include /etc/ssh/sshd_config.d/*.conf' /etc/ssh/sshd_config
if sshd -t 2>/dev/null; then
    systemctl reload ssh 2>/dev/null || systemctl reload sshd 2>/dev/null || true
    ok "sshd configuré"
else
    rm -f /etc/ssh/sshd_config.d/00-sen-node.conf; err "sshd -t a échoué : configuration SSH inchangée"
fi

# Terminal panel helpers: limiter (connection limits + usage counters), keepalive, tuning
mkdir -p /etc/novaxtunnel/bandwidth
touch /etc/novaxtunnel/users.db; chmod 600 /etc/novaxtunnel/users.db
echo "$WS_PATH" > /etc/novaxtunnel/wspath
cp terminal-panel/menu.sh /usr/local/bin/menu && chmod +x /usr/local/bin/menu
getent group ffusers >/dev/null || groupadd ffusers
/usr/local/bin/menu --exec sync_runtime_components_if_needed </dev/null >/dev/null 2>&1 || true
systemctl is-active --quiet novaxtunnel-limiter && ok "Limiteur actif" || warn "Limiteur inactif (systemctl status novaxtunnel-limiter)"

# -----------------------------------------------------------------------------
info "6/9 HAProxy (80 = payload/WebSocket/V2Ray, 443 = TLS tout SNI)"
mkdir -p /etc/haproxy /etc/novaxtunnel/ssl
PEM=/etc/novaxtunnel/ssl/node.pem
if [[ ! -s $PEM ]]; then
    openssl req -x509 -newkey rsa:2048 -nodes -days 3650 -subj "/CN=$(hostname)" \
        -keyout /tmp/node.key -out /tmp/node.crt >/dev/null 2>&1
    cat /tmp/node.crt /tmp/node.key > $PEM && rm -f /tmp/node.key /tmp/node.crt && chmod 600 $PEM
fi
[[ -f /etc/haproxy/haproxy.cfg ]] && cp -a /etc/haproxy/haproxy.cfg "/etc/haproxy/haproxy.cfg.bak-$(date +%s)"
cat > /etc/haproxy/haproxy.cfg <<EOF
# sen-node: generated by sen-node.sh
global
    log /dev/log local0
    maxconn 50000
    tune.ssl.default-dh-param 2048
    daemon

defaults
    log     global
    mode    tcp
    option  dontlognull
    option  clitcpka
    option  srvtcpka
    option  splice-auto
    maxconn 50000
    timeout connect 10s
    timeout client  24h
    timeout server  24h

frontend edge_80
    bind *:80
    tcp-request inspect-delay 5s
    acl is_ssh  payload(0,7) -m bin 5353482d322e30
    acl is_http payload(0,16) -m reg "^(GET|POST|OPTIONS|ACL|TRACE|CONNECT|PATCH|HEAD|PUT|DELETE|POLL|HTTP/)"
    acl is_xray_vless  payload(0,0) -m reg "^[A-Z]+ /vless[/? ]"
    acl is_xray_trojan payload(0,0) -m reg "^[A-Z]+ /trojan[/? ]"
    tcp-request content accept if is_http
    tcp-request content accept if is_ssh
    use_backend xray_vless  if is_xray_vless
    use_backend xray_trojan if is_xray_trojan
    use_backend ws if is_http
    default_backend ssh

frontend edge_443
    bind *:443 ssl crt $PEM
    tcp-request inspect-delay 5s
    acl is_ssh  payload(0,7) -m bin 5353482d322e30
    acl is_http payload(0,16) -m reg "^(GET|POST|OPTIONS|ACL|TRACE|CONNECT|PATCH|HEAD|PUT|DELETE|POLL|HTTP/)"
    acl is_xray_vless  payload(0,0) -m reg "^[A-Z]+ /vless[/? ]"
    acl is_xray_trojan payload(0,0) -m reg "^[A-Z]+ /trojan[/? ]"
    tcp-request content accept if is_http
    tcp-request content accept if is_ssh
    use_backend xray_vless  if is_xray_vless
    use_backend xray_trojan if is_xray_trojan
    use_backend ws if is_http
    default_backend ssh

backend ws
    server senproxy 127.0.0.1:2444

backend ssh
    server sshd 127.0.0.1:22

backend xray_vless
    server xray_vless 127.0.0.1:10001

backend xray_trojan
    server xray_trojan 127.0.0.1:10002
EOF
if haproxy -c -f /etc/haproxy/haproxy.cfg >/dev/null 2>&1; then
    systemctl enable haproxy >/dev/null 2>&1; systemctl restart haproxy
    ok "HAProxy actif (80 / 443)"
else
    err "Configuration HAProxy invalide :"; haproxy -c -f /etc/haproxy/haproxy.cfg 2>&1 | tail -5; exit 1
fi

# -----------------------------------------------------------------------------
info "7/9 Proxy natif senproxy + optimisations réseau (BBR, conntrack, RPS)"
bash "$INSTALL_DIR/sen-turbo.sh" >/dev/null 2>&1 || true
systemctl is-active --quiet senproxy-ws && ok "senproxy actif (127.0.0.1:2444, chemin libre, réponse 101)" || warn "senproxy inactif (bash sen-turbo.sh)"
echo "Contrôle de congestion : $(sysctl -n net.ipv4.tcp_congestion_control)"

# -----------------------------------------------------------------------------
info "8/9 V2Ray (Xray), udpgw, UDP Custom"
if [[ ! -x /usr/local/bin/xray ]]; then
    bash -c "$(curl -fsSL https://github.com/XTLS/Xray-install/raw/main/install-release.sh)" @ install >/dev/null 2>&1 \
        && ok "Xray installé" || warn "Installation d'Xray impossible (V2Ray indisponible sur ce serveur)"
fi
cat > /etc/novaxtunnel/xray.conf <<'EOF'
XRAY_VLESS_PATH="/vless"
XRAY_TROJAN_PATH="/trojan"
XRAY_VLESS_PORT="10001"
XRAY_TROJAN_PORT="10002"
XRAY_API_PORT="10085"
EOF
mkdir -p /etc/systemd/system/xray.service.d
printf '[Service]\nLimitNOFILE=1048576\n' > /etc/systemd/system/xray.service.d/limits.conf
systemctl daemon-reload; systemctl enable xray >/dev/null 2>&1 || true

if [[ ! -f /etc/systemd/system/badvpn.service ]]; then
    /usr/local/bin/menu --exec install_badvpn </dev/null >/dev/null 2>&1
fi
systemctl is-active --quiet badvpn && ok "badvpn-udpgw actif (7300)" || warn "badvpn inactif"
if (( ! SKIP_UDP )) && [[ ! -f /etc/systemd/system/udp-custom.service ]]; then
    /usr/local/bin/menu --exec install_udp_custom </dev/null >/dev/null 2>&1
fi
systemctl is-active --quiet udp-custom && ok "UDP Custom actif" || warn "UDP Custom inactif"

# -----------------------------------------------------------------------------
info "9/9 Agent de synchronisation avec le maître"
install -m 755 "$INSTALL_DIR/agent/sen-agent.py" /usr/local/bin/sen-agent
cat > /etc/novaxtunnel/agent.conf <<EOF
MASTER_URL="$MASTER"
NODE_TOKEN="$TOKEN"
INSECURE="$INSECURE"
EOF
chmod 600 /etc/novaxtunnel/agent.conf
cat > /etc/systemd/system/sen-agent.service <<'EOF'
[Unit]
Description=SEN PANEL agent (synchronisation avec le panel maître)
After=network-online.target
StartLimitIntervalSec=0

[Service]
ExecStart=/usr/bin/python3 /usr/local/bin/sen-agent
Restart=always
RestartSec=10

[Install]
WantedBy=multi-user.target
EOF
systemctl daemon-reload
/usr/bin/python3 /usr/local/bin/sen-agent --once && ok "Premier échange avec le maître réussi"
systemctl enable --now sen-agent >/dev/null 2>&1
systemctl restart sen-agent

# Every night the agent is refreshed from the repository.
cat > /etc/cron.d/sen-node-update <<EOF
17 4 * * * root cd $INSTALL_DIR && git pull -q && install -m 755 agent/sen-agent.py /usr/local/bin/sen-agent && systemctl restart sen-agent
EOF

echo
echo "=================================================="
ok "Serveur prêt et relié au maître."
echo "  Chemin WebSocket (payload SSH) : $WS_PATH (tout chemin fonctionne aussi)"
echo "  V2Ray : /vless et /trojan"
echo "  Étape suivante : crée une distribution CloudFront avec pour origine"
echo "  l'IP/le domaine de ce serveur en HTTP, port 80."
echo "  Il apparaît en ligne dans Admin > Serveurs d'ici 30 s."
echo "=================================================="
