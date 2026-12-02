#!/usr/bin/env bash
# =============================================================================
# sen-turbo.sh - Accélération du trafic SEN PANEL TUNNEL (sans couper les clients)
#
# Phase 1 (immédiate, AUCUNE déconnexion) :
#   1. senproxy  : proxy natif Go multi-cœur + zero-copy (splice) sur 127.0.0.1:2444
#   2. HAProxy   : bascule les backends payload/WS vers senproxy + splice-auto,
#                  via "reload" (les connexions existantes restent sur l'ancien process)
#   3. Anti-torrent : règles déplacées dans une chaîne dédiée, loopback exclu et
#                  inspection limitée aux premiers 256 Ko de chaque connexion
#   4. Noyau     : conntrack (timeouts, table de hachage), RPS/RFS multi-cœur
#
# Phase 2 (--finish, ou automatiquement à 04:00 la nuit suivante) :
#   5. pyproxy-ws / pyproxy-socks (ports publics 444/8888) passent aussi sur senproxy
#   6. badvpn-udpgw : 8 -> 256 flux UDP par client (DNS, QUIC, appels, jeux)
#   Ces redémarrages coupent seulement les connexions encore sur l'ancien proxy Python ;
#   les clients se reconnectent automatiquement en quelques secondes.
#
# Usage :
#   sudo bash sen-turbo.sh            # phase 1 + planifie la phase 2 à 04:00
#   sudo bash sen-turbo.sh --finish   # exécute la phase 2 maintenant
#   sudo bash sen-turbo.sh --status   # état et statistiques
#   sudo bash sen-turbo.sh --rollback # revient au proxy Python
# =============================================================================
set -uo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
BIN="/usr/local/bin/senproxy"
SVC_WS="/etc/systemd/system/senproxy-ws.service"
INTERNAL_PORT="${SENPROXY_INTERNAL_PORT:-2444}"
HAP_CFG="/etc/haproxy/haproxy.cfg"
STATE_DIR="/etc/novaxtunnel"
BACKUP_DIR="/root/sen-turbo-backup-$(date +%Y%m%d-%H%M%S)"
FINISH_TIMER="/etc/systemd/system/sen-turbo-finish.timer"
FINISH_SVC="/etc/systemd/system/sen-turbo-finish.service"

C_G=$'\e[32m'; C_Y=$'\e[33m'; C_R=$'\e[31m'; C_B=$'\e[36m'; C_0=$'\e[0m'
info() { echo "${C_B}[..]${C_0} $*"; }
ok()   { echo "${C_G}[OK]${C_0} $*"; }
warn() { echo "${C_Y}[!!]${C_0} $*"; }
err()  { echo "${C_R}[XX]${C_0} $*"; }

[[ $EUID -eq 0 ]] || { err "Lance ce script en root : sudo bash $0"; exit 1; }
mkdir -p "$STATE_DIR"

backup() { mkdir -p "$BACKUP_DIR"; [[ -f "$1" ]] && cp -a "$1" "$BACKUP_DIR/$(basename "$1")"; }

# Message de réponse utilisé actuellement (ex: @Labokingfreesurf), pour rester identique.
current_resp_msg() {
    local m
    m=$(systemctl cat pyproxy-ws 2>/dev/null | sed -n 's/.*--response-msg[ =]\([^ ]*\).*/\1/p' | head -1)
    echo "${m:-@SENPANEL}"
}

install_binary() {
    local arch src
    arch=$(uname -m)
    case "$arch" in
        x86_64|amd64)  src="$SCRIPT_DIR/proxy/senproxy-linux-amd64" ;;
        aarch64|arm64) src="$SCRIPT_DIR/proxy/senproxy-linux-arm64" ;;
        *) err "Architecture non supportée : $arch"; return 1 ;;
    esac
    [[ -f "$src" ]] || { err "Binaire introuvable : $src (git pull ?)"; return 1; }
    BIN_CHANGED=0
    if ! cmp -s "$src" "$BIN"; then
        install -m 755 "$src" "$BIN.new" && mv -f "$BIN.new" "$BIN"
        BIN_CHANGED=1
    fi
    "$BIN" --version >/dev/null 2>&1 || { err "senproxy ne s'exécute pas sur ce serveur"; return 1; }
    ok "Binaire installé : $("$BIN" --version)"
}

ws_test() { # $1 = port -> 0 si "101" reçu
    local resp
    resp=$(timeout 5 curl -si -m 3 --http1.1 -H "Upgrade: websocket" -H "Connection: Upgrade" \
        "http://127.0.0.1:$1/" 2>/dev/null | head -1)
    [[ "$resp" == *" 101 "* ]]
}

# -----------------------------------------------------------------------------
phase1() {
    echo "Sauvegardes : $BACKUP_DIR"
    info "1/4 Proxy natif senproxy (127.0.0.1:${INTERNAL_PORT})"
    install_binary || return 1
    local msg; msg=$(current_resp_msg)
    local old_unit=""; [[ -f "$SVC_WS" ]] && old_unit=$(cat "$SVC_WS")
    cat > "$SVC_WS" <<EOF
[Unit]
Description=SEN PANEL senproxy (WebSocket/payload, natif multi-coeur)
After=network.target

[Service]
Type=simple
ExecStart=$BIN -b 127.0.0.1 -p ${INTERNAL_PORT} --response-code 101 --response-msg ${msg} --default-host 127.0.0.1:22
Restart=always
RestartSec=1
LimitNOFILE=1048576
StandardOutput=null

[Install]
WantedBy=multi-user.target
EOF
    systemctl daemon-reload
    systemctl enable senproxy-ws &>/dev/null
    # Ne redémarre que si quelque chose a changé (sinon les clients en cours restent connectés)
    if (( BIN_CHANGED )) || [[ "$old_unit" != "$(cat "$SVC_WS")" ]] || ! systemctl is-active --quiet senproxy-ws; then
        systemctl restart senproxy-ws
        sleep 1
    else
        ok "senproxy déjà à jour et actif : pas de redémarrage"
    fi
    if ! ws_test "$INTERNAL_PORT"; then
        err "senproxy ne répond pas 101 : aucune bascule effectuée."
        journalctl -u senproxy-ws -n 10 --no-pager
        return 1
    fi
    ok "senproxy répond 101"

    info "2/4 HAProxy -> senproxy (reload sans coupure)"
    if [[ -f "$HAP_CFG" ]]; then
        backup "$HAP_CFG"
        cp -a "$HAP_CFG" "$HAP_CFG.sen-tmp"
        # Backends payload/WS : 444 (proxy Python) -> senproxy (une passe par backend)
        local be
        for be in direct_sshp direct_ssht; do
            sed -i -E "/^backend ${be}\b/,/^backend /s#127\.0\.0\.1:(444|8888)\b#127.0.0.1:${INTERNAL_PORT}#" "$HAP_CFG.sen-tmp"
        done
        if haproxy -c -f "$HAP_CFG.sen-tmp" &>/dev/null; then
            # Zero-copy noyau dans HAProxy (seulement si la version l'accepte)
            if ! grep -qE '^[[:space:]]*option[[:space:]]+splice-auto' "$HAP_CFG.sen-tmp"; then
                cp -a "$HAP_CFG.sen-tmp" "$HAP_CFG.sen-tmp2"
                sed -i '/^defaults/a \    option  splice-auto' "$HAP_CFG.sen-tmp2"
                haproxy -c -f "$HAP_CFG.sen-tmp2" &>/dev/null && mv -f "$HAP_CFG.sen-tmp2" "$HAP_CFG.sen-tmp"
                rm -f "$HAP_CFG.sen-tmp2"
            fi
            mv -f "$HAP_CFG.sen-tmp" "$HAP_CFG"
            systemctl reload haproxy && ok "HAProxy rechargé (connexions existantes conservées)" \
                || warn "reload HAProxy échoué (systemctl status haproxy)"
        else
            rm -f "$HAP_CFG.sen-tmp"
            err "Configuration HAProxy invalide après modification : inchangée."
        fi
    else
        warn "HAProxy absent : seule la phase 2 (port public) profitera de senproxy."
    fi

    info "3/4 Anti-torrent optimisé"
    if torrent_rules_legacy_present; then
        torrent_apply_chain && ok "Règles anti-torrent migrées (loopback exclu, 256 Ko inspectés/connexion)"
    elif iptables -S SEN_TORRENT &>/dev/null; then
        ok "Anti-torrent déjà optimisé"
    else
        ok "Anti-torrent désactivé : rien à faire"
    fi

    info "4/4 Noyau : conntrack + répartition des paquets sur tous les cœurs"
    kernel_tuning
    schedule_finish
    ensure_limiter
}

# Usage/quota counters stop if the limiter dies: always make sure it runs.
ensure_limiter() {
    local unit=/etc/systemd/system/novaxtunnel-limiter.service
    [[ -f "$unit" ]] || return 0
    if ! grep -q '^StartLimitIntervalSec=0' "$unit"; then
        sed -i '/^After=network.target$/a StartLimitIntervalSec=0' "$unit"
        systemctl daemon-reload
    fi
    if ! systemctl is-active --quiet novaxtunnel-limiter; then
        systemctl reset-failed novaxtunnel-limiter &>/dev/null
        systemctl start novaxtunnel-limiter && ok "Compteur de consommation (limiter) relancé"
    fi
}

# -----------------------------------------------------------------------------
TORRENT_KEYS=("BitTorrent" "BitTorrent protocol" "peer_id=" ".torrent" "announce.php?passkey=" "torrent" "info_hash" "get_peers" "find_node")

torrent_rules_legacy_present() {
    iptables -S OUTPUT 2>/dev/null | grep -q -- '--string "BitTorrent"'
}

torrent_apply_chain() {
    sysctl -qw net.netfilter.nf_conntrack_acct=1 2>/dev/null || true
    iptables -N SEN_TORRENT 2>/dev/null || iptables -F SEN_TORRENT
    local k
    for k in "${TORRENT_KEYS[@]}"; do
        iptables -A SEN_TORRENT -m string --string "$k" --algo bm -j DROP
    done
    local match=()
    # connbytes : n'inspecter que le début de chaque connexion (là où sont les poignées de main torrent)
    if iptables -I SEN_TORRENT 1 -m connbytes --connbytes 0:262144 --connbytes-dir both --connbytes-mode bytes -j RETURN &>/dev/null; then
        iptables -D SEN_TORRENT 1
        match=(-m connbytes --connbytes 0:262144 --connbytes-dir both --connbytes-mode bytes)
    fi
    iptables -C OUTPUT ! -o lo "${match[@]}" -j SEN_TORRENT &>/dev/null || iptables -I OUTPUT 1 ! -o lo "${match[@]}" -j SEN_TORRENT
    iptables -C FORWARD "${match[@]}" -j SEN_TORRENT &>/dev/null || iptables -I FORWARD 1 "${match[@]}" -j SEN_TORRENT
    # Suppression des anciennes règles (scan de chaque paquet, loopback compris)
    for k in "${TORRENT_KEYS[@]}"; do
        while iptables -D OUTPUT -m string --string "$k" --algo bm -j DROP 2>/dev/null; do :; done
        while iptables -D FORWARD -m string --string "$k" --algo bm -j DROP 2>/dev/null; do :; done
    done
    command -v netfilter-persistent &>/dev/null && netfilter-persistent save &>/dev/null
    return 0
}

kernel_tuning() {
    cat > /etc/sysctl.d/97-sen-turbo.conf <<'EOF'
# SEN PANEL turbo - conntrack adapté à des centaines de tunnels SSH
net.netfilter.nf_conntrack_acct=1
net.netfilter.nf_conntrack_tcp_timeout_established=7200
net.netfilter.nf_conntrack_tcp_timeout_time_wait=30
net.netfilter.nf_conntrack_tcp_timeout_close_wait=30
net.netfilter.nf_conntrack_tcp_timeout_fin_wait=30
net.netfilter.nf_conntrack_udp_timeout=30
net.netfilter.nf_conntrack_udp_timeout_stream=120
net.core.rps_sock_flow_entries=32768
net.ipv4.tcp_moderate_rcvbuf=1
net.core.optmem_max=65536
EOF
    sysctl -q -p /etc/sysctl.d/97-sen-turbo.conf 2>/dev/null || sysctl --system &>/dev/null || true

    cat > /usr/local/bin/sen-netboost <<'EOF'
#!/bin/bash
# Répartit le traitement réseau (softirq) sur tous les cœurs (RPS/RFS) et agrandit la
# table de hachage conntrack. Sans effet négatif sur une machine mono-cœur.
ncpu=$(nproc)
if [[ -w /sys/module/nf_conntrack/parameters/hashsize ]]; then
    echo 65536 > /sys/module/nf_conntrack/parameters/hashsize 2>/dev/null
fi
(( ncpu > 1 )) || exit 0
mask=$(printf '%x' $(( (1 << ncpu) - 1 )))
for dev in /sys/class/net/*; do
    name=${dev##*/}
    [[ "$name" == lo ]] && continue
    nq=$(ls -d "$dev"/queues/rx-* 2>/dev/null | wc -l)
    (( nq > 0 )) || continue
    flows=$(( 32768 / nq ))
    for q in "$dev"/queues/rx-*; do
        echo "$mask"  > "$q/rps_cpus" 2>/dev/null
        echo "$flows" > "$q/rps_flow_cnt" 2>/dev/null
    done
done
exit 0
EOF
    chmod 755 /usr/local/bin/sen-netboost
    cat > /etc/systemd/system/sen-netboost.service <<'EOF'
[Unit]
Description=SEN PANEL network boost (RPS/RFS, conntrack hash)
After=network-online.target

[Service]
Type=oneshot
ExecStart=/usr/local/bin/sen-netboost
RemainAfterExit=yes

[Install]
WantedBy=multi-user.target
EOF
    systemctl daemon-reload
    systemctl enable sen-netboost &>/dev/null
    systemctl restart sen-netboost && ok "RPS/RFS actif sur $(nproc) cœur(s), conntrack ajusté"
}

schedule_finish() {
    if [[ -f "$STATE_DIR/.sen_turbo_finished" ]]; then
        ok "Phase 2 déjà effectuée"
        return 0
    fi
    cat > "$FINISH_SVC" <<EOF
[Unit]
Description=SEN PANEL turbo - phase 2 (heures creuses)

[Service]
Type=oneshot
ExecStart=/bin/bash $SCRIPT_DIR/sen-turbo.sh --finish
EOF
    cat > "$FINISH_TIMER" <<'EOF'
[Unit]
Description=SEN PANEL turbo - phase 2 à 04:00

[Timer]
OnCalendar=*-*-* 04:00:00
Persistent=false

[Install]
WantedBy=timers.target
EOF
    systemctl daemon-reload
    systemctl enable --now sen-turbo-finish.timer &>/dev/null
    ok "Phase 2 planifiée à 04:00 (ou maintenant : sudo bash $0 --finish)"
}

# -----------------------------------------------------------------------------
swap_unit_to_senproxy() { # $1 = unit name
    local unit="/etc/systemd/system/$1.service"
    [[ -f "$unit" ]] || return 0
    grep -q "$BIN" "$unit" && { ok "$1 utilise déjà senproxy"; return 0; }
    backup "$unit"
    sed -i -E "s#^ExecStart=.*python3? +[^ ]*novaxtunnel_pyproxy\.py#ExecStart=$BIN#" "$unit"
    grep -q '^LimitNOFILE=' "$unit" || sed -i '/^\[Service\]/a LimitNOFILE=1048576' "$unit"
    grep -q "$BIN" "$unit" || { warn "$1 : ExecStart non reconnu, inchangé"; return 0; }
    systemctl daemon-reload
    systemctl restart "$1"
    sleep 1
    if systemctl is-active --quiet "$1"; then
        ok "$1 -> senproxy"
    else
        err "$1 ne démarre pas avec senproxy : restauration"
        cp -a "$BACKUP_DIR/$1.service" "$unit"; systemctl daemon-reload; systemctl restart "$1"
    fi
}

phase2() {
    [[ -x "$BIN" ]] || install_binary || return 1
    info "5/6 Ports publics du proxy (pyproxy-ws / pyproxy-socks) -> senproxy"
    swap_unit_to_senproxy pyproxy-ws
    swap_unit_to_senproxy pyproxy-socks

    info "6/6 badvpn-udpgw : plus de flux UDP par client"
    local bv=/etc/systemd/system/badvpn.service
    if [[ -f "$bv" ]] && grep -q -- '--max-connections-for-client 8\b' "$bv"; then
        backup "$bv"
        sed -i -e 's/--max-clients 1000\b/--max-clients 4000/' \
               -e 's/--max-connections-for-client 8\b/--max-connections-for-client 256/' "$bv"
        grep -q '^LimitNOFILE=' "$bv" || sed -i '/^\[Service\]/a LimitNOFILE=1048576' "$bv"
        systemctl daemon-reload && systemctl restart badvpn
        ok "badvpn : 4000 clients, 256 flux UDP/client"
    else
        ok "badvpn déjà ajusté ou absent"
    fi
    systemctl disable sen-turbo-finish.timer &>/dev/null
    rm -f "$FINISH_TIMER" "$FINISH_SVC"; systemctl daemon-reload
    touch "$STATE_DIR/.sen_turbo_finished"
    ok "Phase 2 terminée"
}

status() {
    echo "senproxy      : $([[ -x $BIN ]] && $BIN --version || echo absent)"
    for s in senproxy-ws pyproxy-ws pyproxy-socks haproxy badvpn sen-netboost novaxtunnel-limiter; do
        printf '  %-14s %s\n' "$s" "$(systemctl is-active $s 2>/dev/null)"
    done
    echo "Backends HAProxy :"; grep -A2 -E '^backend direct_ssh[pt]' "$HAP_CFG" 2>/dev/null | grep server
    echo "Connexions établies vers senproxy : $(ss -Htn state established "( sport = :${INTERNAL_PORT} )" 2>/dev/null | wc -l)"
    echo "Connexions encore sur le proxy Python (444) : $(ss -Htnp state established '( sport = :444 )' 2>/dev/null | grep -c python)"
    echo "Anti-torrent  : $(iptables -S SEN_TORRENT &>/dev/null && echo 'chaîne optimisée' || (torrent_rules_legacy_present && echo 'ANCIEN (lent)' || echo 'désactivé'))"
    echo "Conntrack     : $(cat /proc/sys/net/netfilter/nf_conntrack_count 2>/dev/null)/$(cat /proc/sys/net/netfilter/nf_conntrack_max 2>/dev/null)"
    echo "CPU           : $(nproc) cœur(s), charge $(cut -d' ' -f1-3 /proc/loadavg)"
}

rollback() {
    if [[ -f "$HAP_CFG" ]]; then
        backup "$HAP_CFG"
        for be in direct_sshp direct_ssht; do
            sed -i -E "/^backend ${be}\b/,/^backend /s#127\.0\.0\.1:${INTERNAL_PORT}\b#127.0.0.1:444#" "$HAP_CFG"
        done
        haproxy -c -f "$HAP_CFG" &>/dev/null && systemctl reload haproxy
    fi
    for s in pyproxy-ws pyproxy-socks; do
        local u="/etc/systemd/system/$s.service"
        [[ -f "$u" ]] && grep -q "$BIN" "$u" && \
            sed -i "s#^ExecStart=$BIN#ExecStart=/usr/bin/python3 $STATE_DIR/pyproxy/novaxtunnel_pyproxy.py#" "$u"
    done
    systemctl daemon-reload
    systemctl restart pyproxy-ws pyproxy-socks 2>/dev/null
    systemctl disable --now senproxy-ws sen-turbo-finish.timer &>/dev/null
    ok "Retour au proxy Python effectué"
}

case "${1:-}" in
    --finish)   phase2 ;;
    --status)   status ;;
    --rollback) rollback ;;
    --torrent-enable) torrent_apply_chain ;;
    *)          phase1 && echo && status ;;
esac
