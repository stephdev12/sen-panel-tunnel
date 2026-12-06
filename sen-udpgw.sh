#!/usr/bin/env bash
# =============================================================================
# sen-udpgw.sh - spreads badvpn-udpgw (all the clients' UDP: DNS, calls, games)
# over several CPU cores.
#
# badvpn-udpgw is single-threaded: one process can only use ONE core. When that core
# reaches 100 %, DNS slows down for everybody while the other cores stay idle.
#
# What this script does (clients and their configs do NOT change: still port 7300):
#   - badvpn.service stays instance n°1 on port 7300 (the menu / sen-turbo keep working)
#   - instances n°2..N run on ports 7301..7300+N-1 (sen-udpgw@<port>.service)
#   - every instance is pinned to its own core and gets its own connection limit
#   - iptables (nat table) shares NEW connections to port 7300 evenly between all the
#     instances. Without the rules everything simply lands on 7300, as before.
#
# Usage (root):
#   sen-udpgw.sh install [--instances N|auto] [--max N] [--per-client N] [--no-pin]
#       --instances  number of badvpn processes (auto = half of the cores, 1 to 12)
#       --max        max simultaneous client connections PER INSTANCE (default 1000)
#                    e.g. a core that handles ~100 users: --max 100
#       --per-client max UDP flows per client connection (default 256)
#       --no-pin     do not pin instances to cores
#   sen-udpgw.sh status          per instance: port, core, connections / max, CPU
#   sen-udpgw.sh remove          back to a single badvpn on 7300
#   sen-udpgw.sh apply-rules     (used by sen-udpgw-lb.service at boot)
#
# All servers, one line:
#   curl -fsSL https://raw.githubusercontent.com/stephdev12/sen-panel-tunnel/main/sen-udpgw.sh \
#     | sudo bash -s -- install --max 100
# =============================================================================
set -uo pipefail

CONF=/etc/novaxtunnel/udpgw.conf
SELF=/usr/local/bin/sen-udpgw
RAW_URL="https://raw.githubusercontent.com/stephdev12/sen-panel-tunnel/main/sen-udpgw.sh"
BADVPN_UNIT=/etc/systemd/system/badvpn.service
BADVPN_DROPIN_DIR=/etc/systemd/system/badvpn.service.d
BADVPN_DROPIN=$BADVPN_DROPIN_DIR/sen-udpgw.conf
TEMPLATE=/etc/systemd/system/sen-udpgw@.service
LB_UNIT=/etc/systemd/system/sen-udpgw-lb.service
CHAIN=SEN_UDPGW
FRONT_PORT=7300

C_G=$'\e[32m'; C_Y=$'\e[33m'; C_R=$'\e[31m'; C_B=$'\e[36m'; C_0=$'\e[0m'
info() { echo "${C_B}[..]${C_0} $*"; }
ok()   { echo "${C_G}[OK]${C_0} $*"; }
warn() { echo "${C_Y}[!!]${C_0} $*"; }
err()  { echo "${C_R}[XX]${C_0} $*"; }

[[ $EUID -eq 0 ]] || { err "Lance ce script en root."; exit 1; }

CMD="${1:-status}"; shift || true
INSTANCES="auto"; MAX=1000; PER_CLIENT=256; PIN=1
while [[ $# -gt 0 ]]; do
    case "$1" in
        --instances) INSTANCES="$2"; shift 2 ;;
        --max) MAX="$2"; shift 2 ;;
        --per-client) PER_CLIENT="$2"; shift 2 ;;
        --no-pin) PIN=0; shift ;;
        *) err "Option inconnue : $1"; exit 1 ;;
    esac
done

load_conf() { [[ -f "$CONF" ]] && . "$CONF"; }

find_bin() {
    local b="" t
    if [[ -f "$BADVPN_UNIT" ]]; then
        # the word of ExecStart that is the badvpn-udpgw binary (ExecStart may start with screen, bash -c...)
        for t in $(grep -m1 '^ExecStart=' "$BADVPN_UNIT" | sed -E 's/^ExecStart=[-@+!]*//' | tr -d "\"'"); do
            [[ "$t" == *badvpn-udpgw && -x "$t" ]] && { b="$t"; break; }
        done
    fi
    [[ -x "$b" ]] || b=$(command -v badvpn-udpgw 2>/dev/null || true)
    [[ -x "$b" ]] || b=/usr/local/bin/badvpn-udpgw
    [[ -x "$b" ]] || b=$(find /usr/local /usr/bin /root -name badvpn-udpgw -type f -perm -u+x 2>/dev/null | head -1)
    [[ -n "$b" && -x "$b" ]] && echo "$b"
}

# Port n°k (1-based): 7300, 7301, ...
port_of() { echo $(( FRONT_PORT + $1 - 1 )); }

# CPUs this server may use (a container can be limited to e.g. 8-11): "0-3,6" -> 0 1 2 3 6
allowed_cpus() {
    local list part a b i
    list=$(awk '/^Cpus_allowed_list:/ {print $2}' /proc/self/status 2>/dev/null)
    [[ -n "$list" ]] || list="0-$(( $(nproc) - 1 ))"
    for part in ${list//,/ }; do
        if [[ "$part" == *-* ]]; then a=${part%-*}; b=${part#*-}; for (( i = a; i <= b; i++ )); do echo -n "$i "; done
        else echo -n "$part "; fi
    done
}
# Core for instance k: from the last allowed core downwards (the first ones keep the network interrupts)
core_of() {
    local cpus=($(allowed_cpus)); local c=${#cpus[@]}
    echo "${cpus[$(( c - 1 - ($1 - 1) % c ))]}"
}

port_used_by_other() { # $1 port -> 0 if something that is NOT badvpn listens there
    local line
    line=$(ss -Hltnp "sport = :$1" 2>/dev/null | head -1)
    [[ -n "$line" && "$line" != *badvpn* ]]
}

# ---------------------------------------------------------------- iptables rules
remove_rules() {
    for ch in OUTPUT PREROUTING; do
        while iptables -t nat -C $ch -p tcp --dport $FRONT_PORT -m addrtype --dst-type LOCAL -j $CHAIN 2>/dev/null; do
            iptables -t nat -D $ch -p tcp --dport $FRONT_PORT -m addrtype --dst-type LOCAL -j $CHAIN
        done
    done
    iptables -t nat -F $CHAIN 2>/dev/null
    iptables -t nat -X $CHAIN 2>/dev/null
    true
}

apply_rules() {
    load_conf
    local n=${UDPGW_INSTANCES:-1}
    remove_rules
    (( n > 1 )) || return 0
    iptables -t nat -N $CHAIN
    # Instance k (2..N) takes 1/N of the new connections; what is left goes on to 7300
    # (instance 1). Only the first packet of a connection reaches the nat table.
    local k
    for (( k = 2; k <= n; k++ )); do
        iptables -t nat -A $CHAIN -p tcp --dport $FRONT_PORT -m conntrack --ctstate NEW \
            -m statistic --mode nth --every $(( n - k + 2 )) --packet 0 \
            -j REDIRECT --to-ports "$(port_of $k)"
    done
    iptables -t nat -I OUTPUT -p tcp --dport $FRONT_PORT -m addrtype --dst-type LOCAL -j $CHAIN
    iptables -t nat -I PREROUTING -p tcp --dport $FRONT_PORT -m addrtype --dst-type LOCAL -j $CHAIN
}

# ---------------------------------------------------------------- install
cmd_install() {
    local bin; bin=$(find_bin)
    [[ -n "$bin" ]] || { err "badvpn-udpgw introuvable. Installe-le d'abord (menu > protocoles > badvpn)."; exit 1; }
    [[ -f "$BADVPN_UNIT" ]] || { err "$BADVPN_UNIT absent. Installe badvpn depuis le menu d'abord."; exit 1; }
    command -v iptables >/dev/null || { err "iptables absent (apt-get install -y iptables)"; exit 1; }

    local cores; cores=$(nproc)
    local n
    if [[ "$INSTANCES" == "auto" ]]; then
        n=$(( (cores + 1) / 2 ))
        (( n < 1 )) && n=1
        (( n > 12 )) && n=12
    else
        n="$INSTANCES"
    fi
    [[ "$n" =~ ^[0-9]+$ ]] && (( n >= 1 && n <= 32 )) || { err "--instances : nombre entre 1 et 32"; exit 1; }
    [[ "$MAX" =~ ^[0-9]+$ ]] && (( MAX >= 10 )) || { err "--max : nombre >= 10"; exit 1; }
    [[ "$PER_CLIENT" =~ ^[0-9]+$ ]] && (( PER_CLIENT >= 8 )) || { err "--per-client : nombre >= 8"; exit 1; }
    (( n >= cores && cores > 1 )) && warn "$n instances pour $cores cœurs : garde au moins 1 cœur libre pour sshd et le réseau."
    (( cores <= 2 )) && warn "Seulement $cores cœur(s) : la répartition apportera peu."

    local k p
    for (( k = 2; k <= n; k++ )); do
        p=$(port_of $k)
        if port_used_by_other "$p"; then err "Le port $p est déjà utilisé par autre chose : $(ss -Hltnp "sport = :$p" | head -1)"; exit 1; fi
    done

    info "Serveur : $cores cœurs · $n instance(s) badvpn · $MAX connexions max par instance (total $(( n * MAX )))"

    mkdir -p /etc/novaxtunnel
    cat > "$CONF" <<EOF
# sen-udpgw: written by sen-udpgw.sh install
UDPGW_BIN="$bin"
UDPGW_INSTANCES="$n"
UDPGW_MAX="$MAX"
UDPGW_PER_CLIENT="$PER_CLIENT"
UDPGW_PIN="$PIN"
EOF

    # Instance 1 = badvpn.service (port 7300): limits and core through a drop-in, so the
    # menu / sen-turbo that edit or restart badvpn.service keep working.
    mkdir -p "$BADVPN_DROPIN_DIR"
    {
        echo "# sen-udpgw: instance 1 (port $FRONT_PORT)"
        echo "[Service]"
        echo "ExecStart="
        echo "ExecStart=$bin --listen-addr 0.0.0.0:$FRONT_PORT --max-clients $MAX --max-connections-for-client $PER_CLIENT"
        echo "LimitNOFILE=1048576"
        (( PIN )) && echo "CPUAffinity=$(core_of 1)"
    } > "$BADVPN_DROPIN"

    # Instances 2..N
    cat > "$TEMPLATE" <<'EOF'
[Unit]
Description=SEN badvpn-udpgw extra instance (port %i)
After=network.target badvpn.service
PartOf=sen-udpgw-lb.service

[Service]
EnvironmentFile=/etc/novaxtunnel/udpgw.conf
ExecStart=/bin/sh -c 'exec "$UDPGW_BIN" --listen-addr 0.0.0.0:%i --max-clients "$UDPGW_MAX" --max-connections-for-client "$UDPGW_PER_CLIENT"'
User=root
Restart=always
RestartSec=3
LimitNOFILE=1048576
StandardOutput=null
StandardError=null

[Install]
WantedBy=multi-user.target
EOF

    # Old extra instances (previous run with more instances) are stopped
    local u
    for u in $(systemctl list-units --all --plain --no-legend 'sen-udpgw@*.service' | awk '{print $1}'); do
        p=${u#sen-udpgw@}; p=${p%.service}
        if (( p > $(port_of "$n") )); then
            systemctl disable --now "$u" >/dev/null 2>&1
            rm -rf "/etc/systemd/system/$u.d"
        fi
    done

    for (( k = 2; k <= n; k++ )); do
        p=$(port_of $k)
        rm -rf "/etc/systemd/system/sen-udpgw@$p.service.d"
        if (( PIN )); then
            mkdir -p "/etc/systemd/system/sen-udpgw@$p.service.d"
            printf '[Service]\nCPUAffinity=%s\n' "$(core_of $k)" > "/etc/systemd/system/sen-udpgw@$p.service.d/cpu.conf"
        fi
    done

    # Rules re-applied at every boot
    cat > "$LB_UNIT" <<EOF
[Unit]
Description=SEN udpgw: share port $FRONT_PORT between the badvpn instances
After=network-online.target badvpn.service
Wants=network-online.target

[Service]
Type=oneshot
RemainAfterExit=yes
ExecStart=$SELF apply-rules
ExecStop=$SELF remove-rules

[Install]
WantedBy=multi-user.target
EOF

    install_self

    systemctl daemon-reload
    systemctl restart badvpn.service
    for (( k = 2; k <= n; k++ )); do
        systemctl enable "sen-udpgw@$(port_of $k).service" >/dev/null 2>&1
        systemctl restart "sen-udpgw@$(port_of $k).service"
    done
    sleep 1
    local bad=0
    systemctl is-active --quiet badvpn.service || { err "badvpn.service (7300) ne démarre pas"; bad=1; }
    for (( k = 2; k <= n; k++ )); do
        systemctl is-active --quiet "sen-udpgw@$(port_of $k).service" || { err "instance $(port_of $k) ne démarre pas"; bad=1; }
    done
    if (( bad )) && (( PIN )); then
        warn "Échec avec cœurs fixés : nouvel essai sans fixer les cœurs."
        rm -rf /etc/systemd/system/sen-udpgw@*.service.d
        sed -i '/^CPUAffinity=/d' "$BADVPN_DROPIN"
        sed -i 's/^UDPGW_PIN=.*/UDPGW_PIN="0"/' "$CONF"
        systemctl daemon-reload
        systemctl restart badvpn.service
        for (( k = 2; k <= n; k++ )); do systemctl restart "sen-udpgw@$(port_of $k).service"; done
        sleep 1; bad=0
        systemctl is-active --quiet badvpn.service || bad=1
        for (( k = 2; k <= n; k++ )); do systemctl is-active --quiet "sen-udpgw@$(port_of $k).service" || bad=1; done
        (( bad )) || warn "Instances lancées sans cœur fixé (le système les répartit lui-même)."
    fi
    if (( bad )); then
        err "Cause (journal de badvpn) :"
        journalctl -u badvpn.service -n 6 --no-pager 2>/dev/null | sed 's/^/     /'
        err "Binaire utilisé : $bin"
        err "Annulation : retour à un seul badvpn."
        cmd_remove quiet; exit 1
    fi

    systemctl enable sen-udpgw-lb.service >/dev/null 2>&1
    systemctl restart sen-udpgw-lb.service
    if (( n > 1 )) && ! iptables -t nat -S $CHAIN >/dev/null 2>&1; then
        err "Règles iptables non appliquées (journalctl -u sen-udpgw-lb). badvpn reste seul sur 7300."
        exit 1
    fi
    ok "$n instance(s) actives. Les nouvelles connexions UDP sont réparties ; celles déjà ouvertes restent où elles sont."
    echo
    cmd_status
}

install_self() {
    if [[ -f "${BASH_SOURCE[0]:-}" && "${BASH_SOURCE[0]}" != "$SELF" ]]; then
        install -m 755 "${BASH_SOURCE[0]}" "$SELF"
    elif [[ ! -x "$SELF" ]] || [[ "${BASH_SOURCE[0]:-}" != "$SELF" ]]; then
        curl -fsSL "$RAW_URL" -o "$SELF.tmp" && install -m 755 "$SELF.tmp" "$SELF"; rm -f "$SELF.tmp"
    fi
    [[ -x "$SELF" ]] || { err "Impossible d'installer $SELF"; exit 1; }
}

# ---------------------------------------------------------------- remove
cmd_remove() {
    local quiet="${1:-}"
    systemctl disable --now sen-udpgw-lb.service >/dev/null 2>&1
    remove_rules
    local u
    for u in $(systemctl list-units --all --plain --no-legend 'sen-udpgw@*.service' | awk '{print $1}'); do
        systemctl disable --now "$u" >/dev/null 2>&1
        rm -rf "/etc/systemd/system/$u.d"
    done
    rm -f "$TEMPLATE" "$LB_UNIT" "$BADVPN_DROPIN"
    rmdir "$BADVPN_DROPIN_DIR" 2>/dev/null
    rm -f "$CONF"
    systemctl daemon-reload
    systemctl restart badvpn.service
    [[ -n "$quiet" ]] || ok "Retour à un seul badvpn sur $FRONT_PORT (réglages d'origine)."
}

# ---------------------------------------------------------------- status
pid_of_port() { ss -Hltnp "sport = :$1" 2>/dev/null | grep -o 'pid=[0-9]*' | head -1 | cut -d= -f2; }
ticks_of() { awk '{print $14 + $15}' "/proc/$1/stat" 2>/dev/null || echo 0; }

cmd_status() {
    load_conf
    local n=${UDPGW_INSTANCES:-1} max=${UDPGW_MAX:-?}
    local hz; hz=$(getconf CLK_TCK 2>/dev/null || echo 100)
    local k p pid
    declare -A t0=()
    local ports=()
    for (( k = 1; k <= n; k++ )); do ports+=("$(port_of $k)"); done
    for p in "${ports[@]}"; do pid=$(pid_of_port "$p"); [[ -n "$pid" ]] && t0[$p]=$(ticks_of "$pid"); done
    # per-core usage over the same second
    local c0; c0=$(grep '^cpu[0-9]' /proc/stat)
    sleep 1
    local c1; c1=$(grep '^cpu[0-9]' /proc/stat)

    printf '%-6s %-6s %-6s %-16s %-6s\n' "Port" "Cœur" "PID" "Connexions/max" "CPU"
    local total=0
    for p in "${ports[@]}"; do
        pid=$(pid_of_port "$p")
        local conns cpu core="-"
        conns=$(ss -Htn state established "( sport = :$p )" 2>/dev/null | wc -l)
        total=$(( total + conns ))
        if [[ -n "$pid" ]]; then
            local t1; t1=$(ticks_of "$pid")
            cpu=$(( (t1 - ${t0[$p]:-$t1}) * 100 / hz ))
            core=$(taskset -pc "$pid" 2>/dev/null | awk -F': ' '{print $2}')
        else
            cpu="ARRÊTÉ"; pid="-"
        fi
        local flag=""
        [[ "$max" =~ ^[0-9]+$ ]] && (( conns * 100 >= max * 90 )) && flag=" ${C_Y}<- presque plein${C_0}"
        [[ "$cpu" =~ ^[0-9]+$ ]] && (( cpu >= 90 )) && flag="$flag ${C_R}<- cœur saturé${C_0}"
        printf '%-6s %-6s %-6s %-16s %-6s%s\n' "$p" "$core" "$pid" "$conns/$max" "${cpu}%" "$flag"
    done
    echo "Total : $total connexion(s) UDP · $n instance(s)"
    iptables -t nat -S $CHAIN >/dev/null 2>&1 && echo "Répartition iptables : active" || { (( n > 1 )) && echo "${C_R}Répartition iptables : ABSENTE (systemctl restart sen-udpgw-lb)${C_0}"; }

    echo; echo "Cœurs (1 s) :"
    paste <(echo "$c0") <(echo "$c1") | awk '{
        n = (NF/2); idle0 = $5 + $6; idle1 = $(5+n) + $(6+n); tot0 = 0; tot1 = 0;
        for (i = 2; i <= n; i++) { tot0 += $i; tot1 += $(i+n) }
        d = tot1 - tot0; u = (d > 0) ? int(100 * (d - (idle1 - idle0)) / d) : 0;
        printf "  %-6s %3d%%%s\n", $1, u, (u >= 90 ? "  <- saturé" : "") }'
}

case "$CMD" in
    install) cmd_install ;;
    remove) cmd_remove ;;
    status) cmd_status ;;
    apply-rules) apply_rules ;;
    remove-rules) remove_rules ;;
    *) err "Commande inconnue : $CMD (install | status | remove)"; exit 1 ;;
esac
