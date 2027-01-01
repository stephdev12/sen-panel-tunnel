#!/usr/bin/env bash
# =============================================================================
# surfeo-update.sh - Met à jour un serveur Surfeo. La même commande partout :
# le script reconnaît tout seul le maître (celui du panel) et les esclaves.
#
#   curl -fsSL https://raw.githubusercontent.com/stephdev12/sen-panel-tunnel/main/surfeo-update.sh | sudo bash
#
# Maître  : sauvegarde des données, nouveau code, redémarrage du panel, puis vérification.
#           Si le panel ne répond plus, l'ancienne version est remise en place.
# Esclave : nouveau code, menu, proxy et agent.
#
# Options : --branch NOM   installe une autre branche que « main »
#           --nightly      ne fait rien s'il n'y a pas de nouveauté (tâche de nuit)
# =============================================================================
set -uo pipefail

LOG=/var/log/surfeo-update.log
BACKUPS=/root/surfeo-backups
CONF_DIR=/etc/novaxtunnel          # chemins gardés : les serveurs installés les utilisent
RAW=https://raw.githubusercontent.com/stephdev12/sen-panel-tunnel

if [[ -t 1 ]]; then C_G=$'\e[32m'; C_Y=$'\e[33m'; C_R=$'\e[31m'; C_0=$'\e[0m'; else C_G=; C_Y=; C_R=; C_0=; fi
say()  { echo "  $*"; }
ok()   { echo "${C_G}✓${C_0} $*"; }
warn() { echo "${C_Y}!${C_0} $*"; }
die()  { echo "${C_R}✗ $*${C_0}" >&2; exit 1; }
quiet() { echo "--- $*" >> "$LOG"; "$@" >> "$LOG" 2>&1 </dev/null; }
git_() { git -c safe.directory='*' -C "$ROOT" "$@"; }

panel_service() {
  local s
  for s in novaxpanel senpanel; do
    if systemctl is-active --quiet "$s" || systemctl is-enabled --quiet "$s" 2>/dev/null; then echo "$s"; return; fi
  done
}

find_root() {
  local s d
  for s in novaxpanel senpanel; do
    d=$(systemctl show "$s" -p WorkingDirectory --value 2>/dev/null)
    [[ -n "$d" && -d "${d%/web-panel}/.git" ]] && { echo "${d%/web-panel}"; return; }
  done
  for d in /opt/nova-x-tunnel /opt/novaxtunnel /opt/senpanel /var/www/novaxtunnel; do
    [[ -d "$d/.git" ]] && { readlink -f "$d"; return; }
  done
}

env_get() { grep -E "^$1=" "$PANEL/.env" 2>/dev/null | tail -1 | cut -d= -f2- | tr -d "\"' "; }

# ----------------------------------------------------------------- maître
backup_master() {
  BACKUP="$BACKUPS/$(date +%Y%m%d-%H%M%S)"
  mkdir -p "$BACKUP" && chmod 700 "$BACKUPS" "$BACKUP" || die "Impossible d'écrire dans $BACKUPS."
  cp -p "$PANEL/.env" "$BACKUP/" 2>/dev/null
  find "$PANEL/db" -maxdepth 1 -type f ! -name '*.js' ! -name 'panel.sqlite3*' -exec cp -p {} "$BACKUP/" \; 2>/dev/null
  if [[ -f "$PANEL/db/panel.sqlite3" ]]; then
    # Copie cohérente : la base continue de servir, et ses dernières écritures sont dans le fichier -wal
    if ! (cd "$PANEL" && quiet node -e "const D=require('better-sqlite3');const d=new D('db/panel.sqlite3',{readonly:true});d.backup(process.argv[1]).then(()=>d.close()).catch((e)=>{console.error(e.message);process.exit(1)})" "$BACKUP/panel.sqlite3"); then
      cp -p "$PANEL"/db/panel.sqlite3* "$BACKUP/" || die "La sauvegarde de la base a échoué : rien n'a été modifié."
    fi
    [[ -s "$BACKUP/panel.sqlite3" ]] || die "La sauvegarde de la base est vide : rien n'a été modifié."
  fi
  # On garde les dix dernières
  find "$BACKUPS" -mindepth 1 -maxdepth 1 -type d -name '20*' | sort | head -n -10 | while read -r d; do rm -rf "$d"; done
  ok "Données sauvegardées dans $BACKUP"
}

panel_answers() {
  local port proto=http code i
  port=$(env_get PORT); port=${port:-3000}
  [[ "$(env_get TLS_MODE)" == node ]] && proto=https
  for i in $(seq 1 30); do
    code=$(curl -ks -o /dev/null -m 3 -w '%{http_code}' "$proto://127.0.0.1:$port/login" 2>/dev/null)
    [[ "$code" =~ ^(200|30[1278])$ ]] && return 0
    sleep 1
  done
  return 1
}

modules_ready() { quiet npm ls --omit=dev && quiet node -e "new (require('better-sqlite3'))(':memory:')"; }
install_modules() { # rien à télécharger quand tout est déjà là : la mise à jour ne dépend alors pas de npm
  (cd "$PANEL" && { modules_ready || { quiet npm install --omit=dev --no-audit --no-fund; modules_ready; } \
    || { quiet npm rebuild better-sqlite3; modules_ready; }; })
}

roll_back() {
  warn "Retour à la version précédente..."
  journalctl -u "$SERVICE" -n 20 --no-pager >> "$LOG" 2>&1
  [[ -n "$PREV" ]] && git_ reset -q --hard "$PREV"
  if [[ ! -f "$PANEL/deploy/surfeo-cli.sh" ]]; then   # la version d'avant a l'ancienne commande
    rm -f /usr/local/bin/surfeo
    sed -e "s|__PROJECT_DIR__|$PANEL|g" "$PANEL/deploy/novaxpanel-cli.sh" > /usr/local/bin/novaxpanel
  fi
  install_modules; systemctl restart "$SERVICE"
  if panel_answers; then die "$1 L'ancienne version tourne toujours, rien n'est perdu. Détails : $LOG"
  else die "$1 Le panel ne répond pas. Données sauvegardées dans $BACKUP. Détails : $LOG"; fi
}

protect_files() {
  chmod 600 "$PANEL/.env" 2>/dev/null
  find "$PANEL/db" -maxdepth 1 -type f ! -name '*.js' -exec chmod 600 {} + 2>/dev/null
  # Le mot de passe de départ n'a plus à rester en clair : le compte admin est dans la base
  [[ -f "$PANEL/db/panel.sqlite3" ]] && sed -i '/^DEFAULT_ADMIN_PASS=/d' "$PANEL/.env"
  local k; for k in /etc/ssl/senpanel/key.pem /etc/ssl/surfeo/key.pem; do [[ -f "$k" ]] && chmod 600 "$k"; done
  return 0
}

apply_master() {
  install_modules || roll_back "Les modules n'ont pas pu être installés."
  protect_files
  apply_common
  systemctl restart "$SERVICE"
  panel_answers || roll_back "Le nouveau panel n'a pas démarré."
  ok "Panel à jour et en marche"
  local i; for i in $(seq 1 15); do [[ -f $CONF_DIR/agent.conf ]] && break; sleep 1; done
  [[ -f $CONF_DIR/agent.conf ]] && apply_agent
  echo
  ok "Le maître est à jour."
  local dom port; dom=$(env_get DOMAIN); port=$(env_get PUBLIC_PORT)
  [[ -n "$dom" ]] && say "Panel : https://$dom$([[ -n "$port" && "$port" != 443 ]] && echo ":$port")"
  say "Reconnectez-vous une fois au panel. Passez ensuite la même commande sur chaque esclave."
}

# ----------------------------------------------------------------- partout
# Anciens noms dans les services déjà installés (message vu par l'appli du client)
rename_units() {
  local u f changed=()
  for u in pyproxy-ws pyproxy-socks senproxy-ws; do
    f=/etc/systemd/system/$u.service
    [[ -f "$f" ]] || continue
    if grep -qiE -- '--response-msg[ =]@?(labokingfreesurf|senpanel|novaxtunnel)' "$f"; then
      sed -i -E 's/(--response-msg[ =])@?labokingfreesurf/\1Panel-de-gestion/I; s/(--response-msg[ =])@?(senpanel|novaxtunnel)/\1Surfeo/I' "$f"
      changed+=("$u")
    fi
  done
  for f in /etc/systemd/system/{pyproxy-ws,pyproxy-socks,senproxy-ws,sen-agent,sen-relay,sen-netboost,novaxpanel,senpanel,novaxtunnel-limiter,udp-custom}.service; do
    [[ -f "$f" ]] && sed -i -E '/^Description=/s/SEN PANEL( TUNNEL)?|SEN Panel Tunnel|NOVA X ?TUNNEL/Surfeo/' "$f"
  done
  systemctl daemon-reload
  for u in ${changed[@]+"${changed[@]}"}; do systemctl is-active --quiet "$u" && systemctl restart "$u"; done
  return 0
}

apply_common() {
  rename_units
  if [[ -x /usr/local/bin/menu ]]; then
    install -m 755 "$ROOT/terminal-panel/menu.sh" /usr/local/bin/menu
    quiet /usr/local/bin/menu --exec sync_runtime_components_if_needed || true
  fi
  [[ -f /etc/update-motd.d/99-nostra-banner || -f /etc/update-motd.d/99-surfeo ]] && quiet bash "$ROOT/terminal-panel/banner.sh"
  if [[ -x /usr/local/bin/senproxy || -f /etc/haproxy/haproxy.cfg ]]; then
    if quiet bash "$ROOT/sen-turbo.sh"; then ok "Proxy à jour"; else warn "Proxy non mis à jour (détails : bash $ROOT/sen-turbo.sh --status)"; fi
  fi
  # Commande « surfeo » (et son ancien nom, pour les habitudes)
  local n
  for n in surfeo novaxpanel; do
    printf '#!/bin/bash\nexec bash "%s/web-panel/deploy/surfeo-cli.sh" "$@"\n' "$ROOT" > "/usr/local/bin/$n"
    chmod 755 "/usr/local/bin/$n"
  done
  ok "Menu et commande « surfeo » à jour"
}

apply_agent() {
  install -m 755 "$ROOT/agent/sen-agent.py" /usr/local/bin/sen-agent
  cat > /etc/systemd/system/sen-agent.service <<'UNIT'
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
UNIT
  systemctl daemon-reload
  systemctl stop sen-agent 2>/dev/null     # jamais deux agents à la fois : ils partagent leurs compteurs
  if quiet /usr/bin/python3 /usr/local/bin/sen-agent --once; then ok "Serveur relié au maître"
  else
    warn "Le maître n'a pas répondu. L'agent réessaiera tout seul toutes les 30 secondes."
    tail -n 2 "$LOG" | sed 's/^/    /'
  fi
  quiet systemctl enable sen-agent
  systemctl start sen-agent
}

apply_node() {
  apply_common
  if [[ -f /etc/systemd/system/sen-relay.service ]] && ! cmp -s "$ROOT/agent/sen-relay.py" /usr/local/bin/sen-relay; then
    install -m 755 "$ROOT/agent/sen-relay.py" /usr/local/bin/sen-relay && systemctl restart sen-relay
  fi
  [[ -f $CONF_DIR/agent.conf ]] && apply_agent
  if [[ -f /etc/cron.d/sen-node-update ]]; then
    echo "17 4 * * * root bash $ROOT/surfeo-update.sh --nightly >/dev/null 2>&1" > /etc/cron.d/sen-node-update
  fi
  echo
  ok "Cet esclave est à jour."
}

main() {
  local branch=main nightly=0 args=("$@") i
  while [[ $# -gt 0 ]]; do
    case "$1" in
      --branch) branch="${2:-}"; [[ -n "$branch" ]] || die "Indiquez un nom après --branch."; shift 2 ;;
      --nightly) nightly=1; shift ;;
      -h|--help) echo "Usage : surfeo-update.sh [--branch NOM] [--nightly]"; exit 0 ;;
      *) die "Option inconnue : $1" ;;
    esac
  done
  [[ $EUID -eq 0 ]] || die "Lancez la commande en root (ajoutez sudo)."
  command -v git >/dev/null || die "git est absent : apt-get install -y git"
  touch "$LOG" && chmod 600 "$LOG"

  ROOT=$(find_root)
  [[ -n "$ROOT" ]] || die "Surfeo n'est pas installé sur ce serveur. Pour l'installer : curl -fsSL $RAW/main/bootstrap.sh | sudo bash"
  PANEL="$ROOT/web-panel"
  SERVICE=$(panel_service)
  PREV="${SURFEO_PREV:-}"; BACKUP="${SURFEO_BACKUP:-}"

  if [[ -z "${SURFEO_APPLY:-}" ]]; then
    exec 9>/run/surfeo-update.lock
    flock -n 9 || die "Une mise à jour est déjà en cours."
    echo "=== $(date '+%Y-%m-%d %H:%M:%S') mise à jour ($branch)" >> "$LOG"
    PREV=$(git_ rev-parse HEAD) || die "Dossier $ROOT illisible."
    for i in 1 2 3; do quiet git_ fetch -q origin "$branch" && break; [[ $i == 3 ]] && die "Impossible de télécharger la mise à jour (branche $branch). Vérifiez la connexion Internet, puis recommencez."; sleep 3; done
    # La nuit : seulement s'il y a du nouveau, et jamais pour revenir à une version plus ancienne
    (( nightly )) && git_ merge-base --is-ancestor FETCH_HEAD HEAD && exit 0
    if [[ -n "$SERVICE" ]]; then echo "Mise à jour du maître"; backup_master; else echo "Mise à jour de l'esclave"; fi
    git_ diff --quiet HEAD 2>/dev/null || { mkdir -p "$BACKUPS"; chmod 700 "$BACKUPS"; git_ diff HEAD > "$BACKUPS/modifications-$(date +%Y%m%d-%H%M%S).patch"; warn "Fichiers modifiés à la main : copie gardée dans $BACKUPS"; }
    git_ reset -q --hard FETCH_HEAD || die "Le nouveau code n'a pas pu être installé."
    ok "Nouveau code installé"
    # La suite est faite par le script de la NOUVELLE version
    [[ -f "$ROOT/surfeo-update.sh" ]] || die "La branche $branch ne contient pas encore cette version de Surfeo."
    export SURFEO_APPLY=1 SURFEO_PREV="$PREV" SURFEO_BACKUP="$BACKUP"
    exec bash "$ROOT/surfeo-update.sh" ${args[@]+"${args[@]}"} </dev/null
  fi
  if [[ -n "$SERVICE" ]]; then apply_master; else apply_node; fi
}

main "$@"
