#!/usr/bin/env bash
# =============================================================================
# sen-node.sh - Transforme un VPS neuf en serveur de tunnel relié au panel maître
#
# Commande fournie par le panel (Admin > Serveurs > Ajouter) :
# (agent en "401 Unauthorized" après un nouveau jeton : même commande + --relink)
#   curl -fsSL https://raw.githubusercontent.com/stephdev12/sen-panel-tunnel/main/sen-node.sh \
#     | sudo bash -s -- --master https://panel.exemple.com:2045 --token XXXX --ws-path /sen
#
# Installe les MÊMES protocoles que le menu terminal (menu > protocoles, sauf X-UI) :
#   badvpn-udpgw (7300), udp-custom, HAProxy Edge Stack 80/443 + Nginx interne 8880/8443
#   (certificat auto-signé, tout SNI), ZiVPN (5667), proxy SOCKS/WS (8888 / 444),
# puis : proxy natif senproxy + BBR (sen-turbo), V2Ray (Xray : /vless et /trojan),
# limiteur, et sen-agent qui synchronise les comptes avec le maître toutes les 30 s.
#
# Serveur qui a DÉJÀ son propre panel Surfeo : ajoute --convert. Ses données (revendeurs
# avec identifiants et mots de passe, clients, mots de passe SSH, consommation) sont
# envoyées au maître, son panel local est arrêté, ses protocoles restent en place.
# Ensuite il suffit de faire pointer une distribution CloudFront (origine HTTP, port 80)
# sur ce serveur.
# =============================================================================
set -uo pipefail

REPO_URL="https://github.com/stephdev12/sen-panel-tunnel.git"
INSTALL_DIR="/opt/nova-x-tunnel"
MASTER=""; TOKEN=""; WS_PATH="/sen"; INSECURE=0
SKIP_UDP=0
CONVERT=0
IMPORT_ONLY=0
RELINK=0
RELAY_ONLY=0

while [[ $# -gt 0 ]]; do
    case "$1" in
        --master) MASTER="${2%/}"; shift 2 ;;
        --token) TOKEN="$2"; shift 2 ;;
        --ws-path) WS_PATH="$2"; shift 2 ;;
        --insecure) INSECURE=1; shift ;;
        --skip-udp) SKIP_UDP=1; shift ;;
        --convert) CONVERT=1; shift ;;
        --import-only) IMPORT_ONLY=1; CONVERT=1; shift ;;
        --relink) RELINK=1; CONVERT=1; shift ;;
        --relay) RELAY_ONLY=1; shift ;;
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

# Old panel URL -> master. Nginx still forwards it to 127.0.0.1:<PORT>; without this the
# stopped panel gives "502 Bad Gateway" and the Surfeo app stops there instead of
# trying the master. sen-relay answers 308 to the master (same path, method and body).
setup_relay() {
    local port
    port=$(grep -E '^PORT=' "$INSTALL_DIR/web-panel/.env" 2>/dev/null | tail -1 | cut -d= -f2 | tr -d '"'"'"' ')
    [[ "$port" =~ ^[0-9]+$ ]] || port=3000
    local mhost mip
    mhost=$(echo "$MASTER" | sed -E 's#^[a-z]+://([^/:]+).*#\1#')
    mip=$(getent hosts "$mhost" | awk '{print $1; exit}')
    if [[ -n "$mip" ]] && hostname -I | tr ' ' '\n' | grep -qx "$mip"; then
        err "$mhost pointe vers CE serveur (DNS) : la redirection tournerait en boucle."
        err "Fais pointer $mhost vers le maître, ou relance avec --master https://IP-DU-MAITRE:2045"
        return 1
    fi
    install -m 755 "$INSTALL_DIR/agent/sen-relay.py" /usr/local/bin/sen-relay
    cat > /etc/novaxtunnel/relay.conf <<EOF
MASTER_URL="$MASTER"
PORT="$port"
EOF
    cat > /etc/systemd/system/sen-relay.service <<'EOF'
[Unit]
Description=Surfeo relay (ancien panel -> panel maître)
After=network-online.target

[Service]
ExecStart=/usr/bin/python3 /usr/local/bin/sen-relay
Restart=always
RestartSec=5

[Install]
WantedBy=multi-user.target
EOF
    systemctl daemon-reload
    systemctl enable sen-relay >/dev/null 2>&1
    systemctl restart sen-relay
    sleep 1
    local code
    code=$(curl -s -o /dev/null -m 5 -w '%{http_code}' "http://127.0.0.1:$port/api/app/v1/meta")
    if [[ "$code" == "308" ]]; then ok "Ancienne adresse du panel redirigée vers le maître (port $port)"
    else warn "sen-relay ne répond pas sur 127.0.0.1:$port (systemctl status sen-relay)"; fi
}

if (( RELAY_ONLY )); then
    # Master taken from --master, else from the agent configuration of this server
    if [[ -z "$MASTER" && -f /etc/novaxtunnel/agent.conf ]]; then
        MASTER=$(grep -E '^MASTER_URL=' /etc/novaxtunnel/agent.conf | cut -d= -f2- | tr -d '"')
    fi
    [[ -n "$MASTER" ]] || { err "Usage : sen-node.sh --relay [--master URL]"; exit 1; }
    [[ -d "$INSTALL_DIR/.git" ]] && git -C "$INSTALL_DIR" pull -q
    for svc in novaxpanel senpanel; do
        systemctl is-active --quiet $svc && { systemctl stop $svc; systemctl disable $svc >/dev/null 2>&1; ok "Ancien panel local ($svc) arrêté"; }
    done
    setup_relay
    exit 0
fi
[[ -n "$MASTER" && -n "$TOKEN" ]] || { err "Usage : sen-node.sh --master URL --token JETON [--ws-path /sen]"; exit 1; }
if [[ -f "$INSTALL_DIR/web-panel/.env" ]] && (( ! CONVERT )); then
    err "Ce serveur a déjà son propre panel Surfeo. Pour le rattacher au maître en reprenant"
    err "ses revendeurs et clients, relance la commande avec --convert."
    exit 1
fi
export DEBIAN_FRONTEND=noninteractive

# -----------------------------------------------------------------------------
if (( RELINK || IMPORT_ONLY )) && [[ -d "$INSTALL_DIR/.git" ]]; then
    ok "1/9 Paquets déjà présents"
else
    info "1/9 Paquets"
    apt-get update -y >/dev/null 2>&1
    apt-get install -y git curl ca-certificates haproxy python3 openssl iptables psmisc procps \
        cmake g++ make >/dev/null 2>&1 || { err "apt-get install a échoué"; exit 1; }
    ok "Paquets installés"
fi

info "2/9 Code Surfeo"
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

# Re-send the old panel's data only (e.g. Surfeo accounts after a first conversion)
send_import() {
    local PANEL_DIR="$INSTALL_DIR/web-panel" EXPORT="/root/surfeo-export-$(date +%Y%m%d-%H%M%S).json"
    if ! (cd "$PANEL_DIR" && node deploy/export-for-master.js > "$EXPORT"); then
        err "Export de l'ancien panel impossible."; return 1
    fi
    if curl "${CURL_OPTS[@]}" -X POST -H "Content-Type: application/json" --data-binary @"$EXPORT" "$MASTER/api/node/v1/import" -o /tmp/sen-import.json; then
        ok "Données importées dans le maître : $(cat /tmp/sen-import.json)"
        echo "     Sauvegarde de l'export : $EXPORT"
        return 0
    fi
    err "Import refusé par le maître. Détail : $(cat /tmp/sen-import.json 2>/dev/null)"
    return 1
}
# Agent: config (master URL + CURRENT token), service, first exchange.
setup_agent() {
    install -m 755 "$INSTALL_DIR/agent/sen-agent.py" /usr/local/bin/sen-agent
    cat > /etc/novaxtunnel/agent.conf <<EOF
MASTER_URL="$MASTER"
NODE_TOKEN="$TOKEN"
INSECURE="$INSECURE"
EOF
    chmod 600 /etc/novaxtunnel/agent.conf
    cat > /etc/systemd/system/sen-agent.service <<'EOF'
[Unit]
Description=Surfeo agent (synchronisation avec le panel maître)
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
    systemctl stop sen-agent 2>/dev/null   # jamais deux agents à la fois : ils partagent leurs compteurs
    if /usr/bin/python3 /usr/local/bin/sen-agent --once; then ok "Échange avec le maître réussi"; else warn "Premier échange en échec (journalctl -u sen-agent -n 20)"; fi
    systemctl enable --now sen-agent >/dev/null 2>&1
    systemctl restart sen-agent
}

if (( RELINK )); then
    info "Re-liaison : le nouveau jeton est enregistré dans l'agent"
    setup_agent
    ok "Agent relié au maître. Il apparaît en ligne dans Admin > Serveurs d'ici 30 s."
    exit 0
fi
if (( IMPORT_ONLY )); then
    info "Import seul des données de l'ancien panel"
    send_import; rc=$?
    # The token used here may be new: the agent must use it too, or it gets 401.
    setup_agent
    exit $rc
fi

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
# Surfeo node: tunnel accounts log in with a password and forward ports
PasswordAuthentication yes
KbdInteractiveAuthentication yes
UsePAM yes
AllowTcpForwarding yes
PermitTunnel yes
GatewayPorts no
UseDNS no
# Many clients connect at once (Surfeo opens several sessions per phone): the default
# MaxStartups 10:30:100 would randomly drop new handshakes at peak hours.
MaxStartups 500:30:1000
MaxSessions 200
EOF
grep -qE '^[[:space:]]*Include[[:space:]]+/etc/ssh/sshd_config\.d/' /etc/ssh/sshd_config \
    || sed -i '1i Include /etc/ssh/sshd_config.d/*.conf' /etc/ssh/sshd_config
if sshd -t 2>/dev/null; then
    systemctl reload ssh 2>/dev/null || systemctl reload sshd 2>/dev/null || true
    ok "sshd configuré"
else
    rm -f /etc/ssh/sshd_config.d/00-sen-node.conf; err "sshd -t a échoué : configuration SSH inchangée"
fi

# Terminal panel (menu) + limiter (connection limits, usage counters), keepalive, tuning
mkdir -p /etc/novaxtunnel/bandwidth
touch /etc/novaxtunnel/users.db; chmod 600 /etc/novaxtunnel/users.db
[[ -s /etc/novaxtunnel/wspath ]] || echo "$WS_PATH" > /etc/novaxtunnel/wspath
cp terminal-panel/menu.sh /usr/local/bin/menu && chmod +x /usr/local/bin/menu
getent group ffusers >/dev/null || groupadd ffusers
/usr/local/bin/menu --exec sync_runtime_components_if_needed </dev/null >/dev/null 2>&1 || true
systemctl is-active --quiet novaxtunnel-limiter && ok "Limiteur actif" || warn "Limiteur inactif (systemctl status novaxtunnel-limiter)"

# V2Ray routes are included by the menu's HAProxy/Nginx generators when this file exists
[[ -f /etc/novaxtunnel/xray.conf ]] || cat > /etc/novaxtunnel/xray.conf <<'EOF'
XRAY_VLESS_PATH="/vless"
XRAY_TROJAN_PATH="/trojan"
XRAY_VLESS_PORT="10001"
XRAY_TROJAN_PORT="10002"
XRAY_API_PORT="10085"
EOF

menu_install() { # $1 action, $2 label, $3 unit to check
    if [[ -n "${3:-}" ]] && systemctl list-unit-files 2>/dev/null | grep -q "^$3"; then
        ok "$2 déjà installé"; return
    fi
    SEN_AUTO=1 /usr/local/bin/menu --exec "$1" </dev/null >>/var/log/sen-node-install.log 2>&1
    if [[ -n "${3:-}" ]] && systemctl is-active --quiet "${3%.service}"; then ok "$2"; else warn "$2 : vérifier /var/log/sen-node-install.log"; fi
}

if (( CONVERT )); then
    info "6/9 Protocoles existants conservés (mode conversion)"
else
    info "6/9 Protocoles (identiques au menu, sauf X-UI)"
    menu_install install_pyproxy "Proxy SOCKS/WS (8888 / 444)" pyproxy-ws.service
    menu_install install_ssl_tunnel "HAProxy Edge Stack 80/443 + Nginx interne 8880/8443" haproxy.service
    menu_install install_badvpn "badvpn-udpgw (7300)" badvpn.service
    (( SKIP_UDP )) || menu_install install_udp_custom "UDP Custom" udp-custom.service
    menu_install install_zivpn "ZiVPN (5667)" zivpn.service
fi

info "7/9 Proxy natif senproxy + optimisations réseau (BBR, conntrack, RPS)"
bash "$INSTALL_DIR/sen-turbo.sh" >/dev/null 2>&1 || true
bash "$INSTALL_DIR/sen-turbo.sh" --finish >/dev/null 2>&1 || true
systemctl is-active --quiet senproxy-ws && ok "senproxy actif (2444 interne, 444 et 8888 publics)" || warn "senproxy inactif (bash sen-turbo.sh)"
echo "     Contrôle de congestion : $(sysctl -n net.ipv4.tcp_congestion_control)"
# badvpn-udpgw is single-threaded: spread it over several cores (port 7300 unchanged)
if [[ -f /etc/systemd/system/badvpn.service ]] && [[ ! -f /etc/novaxtunnel/udpgw.conf ]]; then
    if bash "$INSTALL_DIR/sen-udpgw.sh" install >>/var/log/sen-node-install.log 2>&1; then
        ok "badvpn réparti sur plusieurs cœurs (détail : sen-udpgw status)"
    else
        warn "Répartition badvpn non appliquée (voir /var/log/sen-node-install.log)"
    fi
fi

info "8/9 V2Ray (Xray)"
if [[ ! -x /usr/local/bin/xray ]]; then
    bash -c "$(curl -fsSL https://github.com/XTLS/Xray-install/raw/main/install-release.sh)" @ install >/dev/null 2>&1 \
        && ok "Xray installé" || warn "Installation d'Xray impossible (V2Ray indisponible sur ce serveur)"
fi
mkdir -p /etc/systemd/system/xray.service.d
printf '[Service]\nLimitNOFILE=1048576\n' > /etc/systemd/system/xray.service.d/limits.conf
systemctl daemon-reload; systemctl enable xray >/dev/null 2>&1 || true
# Routes /vless and /trojan in an existing HAProxy/Nginx (no-op if already there)
if ! grep -q 'sen-v2ray' /etc/haproxy/haproxy.cfg 2>/dev/null; then
    SEN_AUTO=1 XRAY_HOST="${XRAY_HOST:-$(hostname -I | awk '{print $1}')}" bash "$INSTALL_DIR/sen-v2ray.sh" </dev/null >/dev/null 2>&1 || true
fi
grep -q 'xray_vless' /etc/haproxy/haproxy.cfg 2>/dev/null && ok "Routes /vless et /trojan actives" || warn "Routes V2Ray absentes de HAProxy"

if (( CONVERT )); then
    info "Conversion : envoi des données de l'ancien panel au maître"
    send_import || { err "L'ancien panel reste actif."; exit 1; }
    for svc in novaxpanel senpanel; do
        systemctl is-active --quiet $svc && { systemctl stop $svc; systemctl disable $svc >/dev/null 2>&1; ok "Ancien panel local ($svc) arrêté"; }
    done
    setup_relay
fi

info "9/9 Agent de synchronisation avec le maître"
setup_agent

# Chaque nuit, le serveur prend la dernière version (rien ne bouge s'il n'y a pas de nouveauté)
echo "17 4 * * * root bash $INSTALL_DIR/surfeo-update.sh --nightly >/dev/null 2>&1" > /etc/cron.d/sen-node-update
printf '#!/bin/bash\nexec bash "%s/web-panel/deploy/surfeo-cli.sh" "$@"\n' "$INSTALL_DIR" > /usr/local/bin/surfeo
chmod 755 /usr/local/bin/surfeo

echo
echo "=================================================="
ok "Serveur prêt et relié au maître."
echo "  Chemin WebSocket (payload SSH) : $WS_PATH (tout chemin fonctionne aussi)"
echo "  V2Ray : /vless et /trojan"
echo "  Étape suivante : crée une distribution CloudFront avec pour origine"
echo "  l'IP/le domaine de ce serveur en HTTP, port 80."
echo "  Il apparaît en ligne dans Admin > Serveurs d'ici 30 s."
echo "=================================================="
