#!/usr/bin/env bash
# =============================================================================
# sen-diag.sh - Diagnostic de performance SEN PANEL TUNNEL (lecture seule)
#
# À lancer AU MOMENT où le débit baisse (beaucoup d'utilisateurs connectés) :
#   sudo bash /opt/nova-x-tunnel/sen-diag.sh
# Durée : ~40 s. Ne modifie rien. Ajouter --no-speedtest pour sauter le test de débit.
# --fix : applique les réglages sûrs (limites sshd, conntrack, file d'attente TCP)
#         puis relance le diagnostic.
# =============================================================================
export LC_ALL=C
SPEEDTEST=1; FIX=0
for a in "$@"; do
  case "$a" in --no-speedtest) SPEEDTEST=0 ;; --fix) FIX=1 ;; esac
done

# Safe fixes for slowdowns that do not show on the CPU (sshd dropping handshakes,
# full conntrack table, overflowing TCP accept queue). Idempotent.
if (( FIX )); then
  [[ $EUID -eq 0 ]] || { echo "--fix : lancer en root"; exit 1; }
  echo "== CORRECTIONS"
  mkdir -p /etc/ssh/sshd_config.d
  cat > /etc/ssh/sshd_config.d/01-sen-limits.conf <<'EOF'
# SEN PANEL: many clients connect at once (and Surfeo opens several sessions per phone).
# Default MaxStartups 10:30:100 randomly drops new SSH handshakes under load.
MaxStartups 500:30:1000
MaxSessions 200
LoginGraceTime 30
EOF
  grep -qE '^[[:space:]]*Include[[:space:]]+/etc/ssh/sshd_config\.d/' /etc/ssh/sshd_config \
    || sed -i '1i Include /etc/ssh/sshd_config.d/*.conf' /etc/ssh/sshd_config
  if sshd -t 2>/dev/null; then
    systemctl reload ssh 2>/dev/null || systemctl reload sshd 2>/dev/null
    echo "  sshd : MaxStartups 500:30:1000, MaxSessions 200 (sessions en cours conservées)"
  else
    rm -f /etc/ssh/sshd_config.d/01-sen-limits.conf; echo "  sshd : configuration refusée, rien changé"
  fi
  cat > /etc/sysctl.d/97-sen-capacity.conf <<'EOF'
# SEN PANEL: room for many simultaneous connections
net.netfilter.nf_conntrack_max = 524288
net.core.somaxconn = 4096
net.ipv4.tcp_max_syn_backlog = 8192
net.core.netdev_max_backlog = 16384
fs.file-max = 2097152
EOF
  modprobe nf_conntrack 2>/dev/null
  sysctl -q -p /etc/sysctl.d/97-sen-capacity.conf 2>/dev/null && echo "  noyau : conntrack 524288, files d'attente TCP agrandies"
  # BBR paces best with fq; the interface keeps the qdisc it got at boot (often fq_codel)
  FIF=$(ip -4 route ls 2>/dev/null | awk '/^default/ {for(i=1;i<=NF;i++) if($i=="dev") {print $(i+1); exit}}')
  if [[ -n "$FIF" ]] && ! tc qdisc show dev "$FIF" 2>/dev/null | head -1 | grep -q ' fq '; then
    tc qdisc replace dev "$FIF" root fq 2>/dev/null && echo "  interface $FIF : file d'attente fq (adaptée à BBR)"
    printf '[Unit]\nDescription=SEN PANEL: fq qdisc on %s (BBR pacing)\nAfter=network-online.target\n[Service]\nType=oneshot\nExecStart=/usr/sbin/tc qdisc replace dev %s root fq\n[Install]\nWantedBy=multi-user.target\n' "$FIF" "$FIF" > /etc/systemd/system/sen-qdisc.service
    systemctl daemon-reload; systemctl enable sen-qdisc >/dev/null 2>&1
  fi
  echo
fi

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
cores1=$(grep '^cpu[0-9]' /proc/stat)
nstat -n >/dev/null 2>&1
c1=($(read_cpu))
rx1=$(cat /sys/class/net/$IF/statistics/rx_bytes); tx1=$(cat /sys/class/net/$IF/statistics/tx_bytes)
rxd1=$(cat /sys/class/net/$IF/statistics/rx_dropped); txd1=$(cat /sys/class/net/$IF/statistics/tx_dropped)
sleep 10
c2=($(read_cpu))
cores2=$(grep '^cpu[0-9]' /proc/stat)
rx2=$(cat /sys/class/net/$IF/statistics/rx_bytes); tx2=$(cat /sys/class/net/$IF/statistics/tx_bytes)
rxd2=$(cat /sys/class/net/$IF/statistics/rx_dropped); txd2=$(cat /sys/class/net/$IF/statistics/tx_dropped)
tot=0; for i in 0 1 2 3 4 5 6 7; do d[$i]=$(( c2[i]-c1[i] )); tot=$(( tot + d[i] )); done
pct() { awk -v a="$1" -v t="$tot" 'BEGIN { printf "%.1f%%", (t>0 ? a*100/t : 0) }'; }
echo "CPU       : user $(pct ${d[0]}) | système $(pct ${d[2]}) | softirq $(pct ${d[6]}) | iowait $(pct ${d[4]}) | STEAL $(pct ${d[7]}) | libre $(pct ${d[3]})"
awk -v r=$((rx2-rx1)) -v t=$((tx2-tx1)) 'BEGIN { printf "Débit     : entrant %.1f Mbit/s | sortant %.1f Mbit/s\n", r*8/10/1e6, t*8/10/1e6 }'
echo "Drops NIC : rx +$((rxd2-rxd1)) | tx +$((txd2-txd1))"
CORE_MAX=$(paste <(echo "$cores1") <(echo "$cores2") | awk '{ n=NF/2; i0=$5+$6; i1=$(5+n)+$(6+n); t0=0; t1=0;
  for (i=2;i<=n;i++) { t0+=$i; t1+=$(i+n) } d=t1-t0; u=(d>0)?int(100*(d-(i1-i0))/d):0; if (u>m) m=u } END { print m+0 }')
echo "Cœur le plus chargé : ${CORE_MAX}%"
STEAL=$(awk -v a="${d[7]}" -v t="$tot" 'BEGIN { printf "%d", (t>0 ? a*100/t : 0) }')
MBPS=$(awk -v r=$((rx2-rx1)) -v t=$((tx2-tx1)) 'BEGIN { printf "%d", (r>t?r:t)*8/10/1e6 }')
NSTAT=$(nstat 2>/dev/null)
echo "$NSTAT" | awk '
  /TcpOutSegs/ {o=$2} /TcpRetransSegs/ {r=$2} /TcpExtListenDrops/ {ld=$2} /TcpExtTCPTimeouts/ {to=$2}
  END { printf "TCP       : %d segments envoyés, %d retransmis (%.2f%%), timeouts %d, listen drops %d\n", o, r, (o>0 ? r*100/o : 0), to, ld }'
RETRANS=$(echo "$NSTAT" | awk '/TcpOutSegs/ {o=$2} /TcpRetransSegs/ {r=$2} END { printf "%d", (o>0 ? r*1000/o : 0) }')   # per mille
LDROPS=$(echo "$NSTAT" | awk '/TcpExtListenDrops/ {print $2+0}'); LDROPS=${LDROPS:-0}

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

hr "SSHD (connexions refusées en silence ?)"
MS=$(sshd -T 2>/dev/null | awk '/^maxstartups / {print $2}'); MSESS=$(sshd -T 2>/dev/null | awk '/^maxsessions / {print $2}')
echo "MaxStartups : ${MS:-?} | MaxSessions : ${MSESS:-?}"
SSHD_DROPS=$(journalctl -u ssh -u sshd --since "-1h" --no-pager 2>/dev/null | grep -c "past MaxStartups")
echo "Connexions jetées par sshd (dernière heure) : $SSHD_DROPS"
CT_N=$(cat /proc/sys/net/netfilter/nf_conntrack_count 2>/dev/null || echo 0); CT_M=$(cat /proc/sys/net/netfilter/nf_conntrack_max 2>/dev/null || echo 1)
CT_PCT=$(( CT_N * 100 / (CT_M > 0 ? CT_M : 1) ))
CT_FULL=$(dmesg 2>/dev/null | grep -ciE 'nf_conntrack: table full')
UDPGW_N=$(pgrep -c badvpn-udpgw 2>/dev/null || echo 0)

hr "PROCESSUS LES PLUS GOURMANDS"
ps -eo pid,comm,%cpu,rss --sort=-%cpu | awk 'NR==1 || $2 != "ps"' | head -9
echo "sshd-session : $(ps -C sshd,sshd-session -o %cpu= 2>/dev/null | awk '{s+=$1} END {printf "%.0f%% CPU cumulé", s}')"

hr "VERDICT"
found=0
say() { found=1; echo "  ⚠ $*"; }
(( SSHD_DROPS > 0 )) && say "sshd a jeté $SSHD_DROPS connexion(s) en 1 h (MaxStartups ${MS:-?}) : clients coupés ou qui se reconnectent en boucle. Correction : sudo bash /opt/nova-x-tunnel/sen-diag.sh --fix"
[[ "${MS:-}" == "10:30:100" ]] && (( SSHD_DROPS == 0 )) && say "MaxStartups est à la valeur par défaut (10:30:100) : sshd jettera des connexions aux heures de pointe. Correction : sudo bash /opt/nova-x-tunnel/sen-diag.sh --fix"
(( CT_FULL > 0 || CT_PCT >= 80 )) && say "Table conntrack pleine ou presque ($CT_N/$CT_M) : le noyau jette des paquets. Correction : sudo bash /opt/nova-x-tunnel/sen-diag.sh --fix"
(( LDROPS > 0 )) && say "$LDROPS connexion(s) TCP refusées (file d'attente pleine). Correction : sudo bash /opt/nova-x-tunnel/sen-diag.sh --fix"
(( CORE_MAX >= 90 )) && say "Un cœur est à ${CORE_MAX}% alors que la moyenne est basse : processus mono-cœur saturé (badvpn : $UDPGW_N instance(s)). Correction : sen-udpgw.sh install"
(( STEAL >= 10 )) && say "Vol de CPU (steal) ${STEAL}% : la machine physique est surchargée par d'autres clients de l'hébergeur. Rien à régler ici : changer de VPS/région ou contacter l'hébergeur."
QD=$(tc qdisc show dev "$IF" 2>/dev/null | head -1 | awk '{print $2}')
[[ "$(sysctl -n net.ipv4.tcp_congestion_control)" == "bbr" && "$QD" != "fq" ]] && say "BBR tourne avec la file '$QD' au lieu de 'fq' : gain modeste à prendre. Correction : sudo bash /opt/nova-x-tunnel/sen-diag.sh --fix"
CHURN=$(journalctl -u novaxtunnel-limiter --since "-1h" --no-pager 2>/dev/null | grep -c "raison=limite-connexions")
TOPC=$(journalctl -u novaxtunnel-limiter --since "-1h" --no-pager 2>/dev/null | grep -oE "KILL [^ ]+ .*limite-connexions" | awk '{print $2}' | sort | uniq -c | sort -rn | head -3 | awk '{printf "%s (%d) ", $2, $1}')
(( CHURN >= 50 )) && say "$CHURN sessions coupées en 1 h pour dépassement du nombre de connexions, surtout : $TOPC. Ces comptes se reconnectent en boucle (partage ou multi-connexion) : augmenter leur limite ou les bloquer."
CC=$(sysctl -n net.ipv4.tcp_congestion_control 2>/dev/null)
VIRT=$(systemd-detect-virt 2>/dev/null)
if [[ "$CC" != "bbr" ]]; then
  if [[ "$VIRT" == "lxc" || "$VIRT" == "openvz" ]]; then
    say "Pas de BBR ($CC) : ce serveur est un conteneur $VIRT, son noyau est celui de l'hébergeur et BBR ne peut pas être activé. Avec des pertes, le débit de chaque client s'effondre. Solution : migrer ses comptes vers un VPS KVM (Admin > Serveurs > Migrer) et le retirer."
  else
    say "Pas de BBR ($CC). Correction : bash /opt/nova-x-tunnel/sen-turbo.sh"
  fi
fi
(( RETRANS >= 10 )) && say "Retransmissions TCP à $((RETRANS/10)).$((RETRANS%10))% (normal : moins de 0,5%) : pertes sur le réseau de l'hébergeur ou vers CloudFront.$([[ "$CC" != "bbr" ]] && echo " Sans BBR, ces pertes ralentissent fortement chaque client.")"
PAUSED=$(ls /etc/novaxtunnel/bandwidth/paused 2>/dev/null | wc -l)
(( PAUSED > 0 )) && echo "  ℹ $PAUSED compte(s) en pause 10 min pour reconnexions en boucle : $(ls /etc/novaxtunnel/bandwidth/paused 2>/dev/null | head -5 | xargs)"
if (( ! found )); then echo "  Rien d'anormal sur ce serveur pendant la mesure (${MBPS} Mbit/s). Si les clients rament quand même : test de capacité ci-dessous, ou piste réseau/CloudFront."; fi

if (( SPEEDTEST )); then
  hr "CAPACITÉ BRUTE DU VPS (Cloudflare, en plus du trafic actuel)"
  down=0
  for u in "https://speed.cloudflare.com/__down?bytes=100000000" "https://proof.ovh.net/files/100Mb.dat" "http://speedtest.tele2.net/100MB.zip"; do
    down=$(curl -s -o /dev/null -m 20 -A "Mozilla/5.0" -w '%{speed_download}' "$u" 2>/dev/null)
    awk -v b="$down" 'BEGIN { exit !(b > 1000000) }' && break
  done
  awk -v b="$down" 'BEGIN { printf "Téléchargement : %.0f Mbit/s\n", b*8/1e6 }'
  up=$(head -c 50000000 /dev/zero | curl -s -o /dev/null -m 20 -w '%{speed_upload}' --data-binary @- "https://speed.cloudflare.com/__up")
  awk -v b="$up" 'BEGIN { printf "Envoi          : %.0f Mbit/s\n", b*8/1e6 }'
  CAP=$(awk -v b="$down" 'BEGIN { printf "%d", b*8/1e6 }')
  UPC=$(awk -v b="$up" 'BEGIN { printf "%d", b*8/1e6 }')
  (( UPC < 20 )) && echo "  ⚠ Envoi mesuré très faible (${UPC} Mbit/s) : l'hébergeur bride la sortie de ce serveur ou le test a été refusé. À recontrôler ; si confirmé, c'est ce qui ralentit les téléchargements des clients."
  (( CAP > 0 && MBPS * 100 / CAP >= 70 )) && echo "  ⚠ Le trafic actuel (${MBPS} Mbit/s) approche la capacité du VPS (~${CAP} Mbit/s) : bande passante saturée, il faut un VPS avec un plus gros débit ou répartir les clients."
fi
echo
echo "Fin du diagnostic ($(date '+%F %T'))."
