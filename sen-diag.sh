#!/usr/bin/env bash
# =============================================================================
# sen-diag.sh - Diagnostic de performance SEN PANEL TUNNEL (lecture seule)
#
# À lancer AU MOMENT où le débit baisse (beaucoup d'utilisateurs connectés) :
#   sudo bash /opt/nova-x-tunnel/sen-diag.sh
# Durée : ~40 s. Ne modifie rien. Ajouter --no-speedtest pour sauter le test de débit.
# =============================================================================
export LC_ALL=C
SPEEDTEST=1
[[ "${1:-}" == "--no-speedtest" ]] && SPEEDTEST=0

IF=$(ip -4 route ls 2>/dev/null | awk '/^default/ {for(i=1;i<=NF;i++) if($i=="dev") {print $(i+1); exit}}')
[[ -z "$IF" ]] && IF=eth0
hr() { printf '\n== %s\n' "$*"; }

hr "SYSTÈME"
echo "OS        : $(. /etc/os-release 2>/dev/null; echo "$PRETTY_NAME") | noyau $(uname -r)"
echo "CPU       : $(nproc) cœur(s) - $(awk -F: '/model name/ {print $2; exit}' /proc/cpuinfo | xargs)"
echo "RAM       : $(free -m | awk '/Mem:/ {printf "%d Mo utilisés / %d Mo (dispo %d Mo)", $3, $2, $7}')"
echo "Charge    : $(cut -d' ' -f1-3 /proc/loadavg)"
echo "Interface : $IF - vitesse NIC : $(ethtool "$IF" 2>/dev/null | awk -F': ' '/Speed/ {print $2}') - pilote : $(ethtool -i "$IF" 2>/dev/null | awk -F': ' '/driver/ {print $2}')"
echo "Files RX  : $(ls -d /sys/class/net/$IF/queues/rx-* 2>/dev/null | wc -l) | RPS : $(cat /sys/class/net/$IF/queues/rx-0/rps_cpus 2>/dev/null)"
echo "TCP       : cc=$(sysctl -n net.ipv4.tcp_congestion_control) qdisc=$(sysctl -n net.core.default_qdisc) | qdisc réelle : $(tc qdisc show dev "$IF" 2>/dev/null | head -1)"

hr "MESURE SUR 10 s (trafic, CPU, retransmissions)"
read_cpu() { awk '/^cpu / {print $2,$3,$4,$5,$6,$7,$8,$9}' /proc/stat; }
nstat -n >/dev/null 2>&1
c1=($(read_cpu))
rx1=$(cat /sys/class/net/$IF/statistics/rx_bytes); tx1=$(cat /sys/class/net/$IF/statistics/tx_bytes)
rxd1=$(cat /sys/class/net/$IF/statistics/rx_dropped); txd1=$(cat /sys/class/net/$IF/statistics/tx_dropped)
sleep 10
c2=($(read_cpu))
rx2=$(cat /sys/class/net/$IF/statistics/rx_bytes); tx2=$(cat /sys/class/net/$IF/statistics/tx_bytes)
rxd2=$(cat /sys/class/net/$IF/statistics/rx_dropped); txd2=$(cat /sys/class/net/$IF/statistics/tx_dropped)
tot=0; for i in 0 1 2 3 4 5 6 7; do d[$i]=$(( c2[i]-c1[i] )); tot=$(( tot + d[i] )); done
pct() { awk -v a="$1" -v t="$tot" 'BEGIN { printf "%.1f%%", (t>0 ? a*100/t : 0) }'; }
echo "CPU       : user $(pct ${d[0]}) | système $(pct ${d[2]}) | softirq $(pct ${d[6]}) | iowait $(pct ${d[4]}) | STEAL $(pct ${d[7]}) | libre $(pct ${d[3]})"
awk -v r=$((rx2-rx1)) -v t=$((tx2-tx1)) 'BEGIN { printf "Débit     : entrant %.1f Mbit/s | sortant %.1f Mbit/s\n", r*8/10/1e6, t*8/10/1e6 }'
echo "Drops NIC : rx +$((rxd2-rxd1)) | tx +$((txd2-txd1))"
nstat 2>/dev/null | awk '
  /TcpOutSegs/ {o=$2} /TcpRetransSegs/ {r=$2} /TcpExtListenDrops/ {ld=$2} /TcpExtTCPTimeouts/ {to=$2}
  END { printf "TCP       : %d segments envoyés, %d retransmis (%.2f%%), timeouts %d, listen drops %d\n", o, r, (o>0 ? r*100/o : 0), to, ld }'

hr "CONNEXIONS"
sessions=$(ps -C sshd,sshd-session -o user= 2>/dev/null | grep -cvE '^(root|sshd)$')
echo "Sessions SSH utilisateurs : $sessions"
echo "TCP établies (total)      : $(ss -Htn state established 2>/dev/null | wc -l)"
for p in 22 80 443 444 2444 8888 7300; do
  printf '  port %-5s : %s connexions\n' "$p" "$(ss -Htn state established "( sport = :$p )" 2>/dev/null | wc -l)"
done
echo "Conntrack : $(cat /proc/sys/net/netfilter/nf_conntrack_count 2>/dev/null)/$(cat /proc/sys/net/netfilter/nf_conntrack_max 2>/dev/null)"
dmesg 2>/dev/null | grep -iE 'conntrack.*(full|drop)|TCP: out of memory|too many orphaned' | tail -3

hr "SERVICES"
for s in senproxy-ws pyproxy-ws pyproxy-socks haproxy nginx badvpn udp-custom zivpn xray novaxtunnel-limiter novaxpanel; do
  st=$(systemctl is-active "$s" 2>/dev/null); [[ "$st" == "inactive" && ! -f /etc/systemd/system/$s.service && ! -f /lib/systemd/system/$s.service ]] && continue
  printf '  %-20s %s\n' "$s" "$st"
done
echo "Backends HAProxy (payload) :"; grep -A2 -E '^backend direct_ssh[pt]' /etc/haproxy/haproxy.cfg 2>/dev/null | grep server | sed 's/^/  /'
echo "pyproxy-ws ExecStart : $(systemctl cat pyproxy-ws 2>/dev/null | grep ^ExecStart | cut -c1-90)"
echo "badvpn ExecStart     : $(systemctl cat badvpn 2>/dev/null | grep ^ExecStart | grep -oE '\-\-max-[a-z-]+ [0-9]+' | xargs)"
echo "Règles iptables : $(iptables -S 2>/dev/null | wc -l) (dont string-match hors chaîne dédiée : $(iptables -S OUTPUT 2>/dev/null | grep -c -- '--string'))"
echo "Phase 2 turbo   : $([[ -f /etc/novaxtunnel/.sen_turbo_finished ]] && echo faite || echo 'pas encore')"

hr "COMPTEUR DE CONSOMMATION (limiter)"
if [[ -f /etc/novaxtunnel/bandwidth/.heartbeat ]]; then
  read -r hb_ts hb_users hb_sess hb_bytes hb_dur < /etc/novaxtunnel/bandwidth/.heartbeat
  echo "Dernier comptage : il y a $(( $(date +%s) - hb_ts )) s | $hb_users comptes en ligne, $hb_sess sessions, $(( hb_bytes / 1048576 )) Mo comptés, tour de ${hb_dur} s"
else
  echo "Pas de heartbeat (limiter ancien ou arrêté)"
fi
echo "Coupures / blocages des 2 dernières heures :"
journalctl -u novaxtunnel-limiter --since "-2h" --no-pager 2>/dev/null | grep -E " (LOCK|KILL) " | tail -15 | sed 's/^/  /'

hr "PROCESSUS LES PLUS GOURMANDS"
ps -eo pid,comm,%cpu,rss --sort=-%cpu | head -9
echo "sshd-session : $(ps -C sshd,sshd-session -o %cpu= 2>/dev/null | awk '{s+=$1} END {printf "%.0f%% CPU cumulé", s}')"

if (( SPEEDTEST )); then
  hr "CAPACITÉ BRUTE DU VPS (Cloudflare, en plus du trafic actuel)"
  down=$(curl -s -o /dev/null -m 20 -w '%{speed_download}' "https://speed.cloudflare.com/__down?bytes=100000000")
  awk -v b="$down" 'BEGIN { printf "Téléchargement : %.0f Mbit/s\n", b*8/1e6 }'
  up=$(head -c 50000000 /dev/zero | curl -s -o /dev/null -m 20 -w '%{speed_upload}' --data-binary @- "https://speed.cloudflare.com/__up")
  awk -v b="$up" 'BEGIN { printf "Envoi          : %.0f Mbit/s\n", b*8/1e6 }'
fi
echo
echo "Fin du diagnostic ($(date '+%F %T'))."
