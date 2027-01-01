#!/bin/bash
# Commande « surfeo » : entretien du serveur depuis le terminal.
# `surfeo` ouvre le menu, `surfeo <action>` va droit au but (voir `surfeo aide`).
set -uo pipefail

PROJECT_DIR="$(cd "$(dirname "$(readlink -f "${BASH_SOURCE[0]}")")/.." && pwd)"
ROOT_DIR="$(dirname "$PROJECT_DIR")"
ENV_FILE="$PROJECT_DIR/.env"
BACKUPS=/root/surfeo-backups

if [[ -t 1 ]]; then B=$'\e[1m'; D=$'\e[2m'; G=$'\e[32m'; Y=$'\e[33m'; R=$'\e[31m'; N=$'\e[0m'; else B=; D=; G=; Y=; R=; N=; fi
ok()    { echo "${G}✓${N} $*"; }
warn()  { echo "${Y}!${N} $*"; }
fail()  { echo "${R}✗ $*${N}" >&2; return 1; }
title() { echo; echo "${B}$*${N}"; }
ask()   { local v; read -r -p "$1 " v; echo "$v"; }
yes()   { local v; read -r -p "$1 (o/N) " v; [[ "$v" =~ ^[oOyY] ]]; }

[[ $EUID -eq 0 ]] || { fail "Lancez cette commande en root (ajoutez sudo)."; exit 1; }

SERVICE=""
for s in novaxpanel senpanel; do
  if systemctl is-active --quiet "$s" || systemctl is-enabled --quiet "$s" 2>/dev/null; then SERVICE=$s; break; fi
done

env_get() { grep "^$1=" "$ENV_FILE" 2>/dev/null | tail -n1 | cut -d= -f2-; }
env_set() {
  local tmp; tmp=$(mktemp "$ENV_FILE.XXXX") || return 1
  grep -v "^$1=" "$ENV_FILE" > "$tmp"; printf '%s=%s\n' "$1" "$2" >> "$tmp"
  chmod 600 "$tmp"; mv -f "$tmp" "$ENV_FILE"
}
panel_url() { local p; p=$(env_get PUBLIC_PORT); echo "https://$(env_get DOMAIN)$([[ -n "$p" && "$p" != 443 ]] && echo ":$p")"; }
state_of()  { systemctl is-active --quiet "$1" && echo "${G}en marche${N}" || echo "${R}arrêté${N}"; }
valid_port() { [[ "$1" =~ ^[0-9]+$ ]] && (( $1 >= 1 && $1 <= 65535 )); }
restart_panel() { systemctl restart "$SERVICE" && ok "Panel redémarré."; }

# Le site Nginx du panel porte un nom différent selon la date d'installation
nginx_site() {
  local f
  for f in /etc/nginx/sites-enabled/{novaxpanel,senpanel,surfeo,nova-panel} /etc/nginx/conf.d/{senpanel,novaxpanel,surfeo}.conf; do
    [[ -e "$f" ]] && { readlink -f "$f"; return; }
  done
  echo /etc/nginx/sites-available/surfeo
}
write_nginx() { # domaine, port public, port interne
  local site old; site=$(nginx_site); old=$(cat "$site" 2>/dev/null)
  sed -e "s|__DOMAIN__|$1|g" -e "s|__PUBLIC_PORT__|$2|g" -e "s|__APP_PORT__|$3|g" "$PROJECT_DIR/deploy/nginx-surfeo.conf.template" > "$site"
  [[ "$site" == */sites-available/* ]] && ln -sf "$site" "/etc/nginx/sites-enabled/$(basename "$site")"
  if nginx -t >/dev/null 2>&1; then systemctl reload nginx; return 0; fi
  nginx -t 2>&1 | tail -3
  [[ -n "$old" ]] && printf '%s\n' "$old" > "$site"
  fail "Nginx refuse ce réglage : l'ancien est conservé."
}
move_nginx() { # ancien port, nouveau port : le reste du site (certificat compris) ne bouge pas
  local site old; site=$(nginx_site); old=$(cat "$site" 2>/dev/null)
  [[ -n "$old" ]] || { fail "Site Nginx du panel introuvable."; return; }
  sed -i -E "s/^([[:space:]]*listen[[:space:]]+(\\[::\\]:)?)$1\\b/\\1$2/" "$site"
  if nginx -t >/dev/null 2>&1; then systemctl reload nginx; return 0; fi
  printf '%s\n' "$old" > "$site"; fail "Nginx refuse ce port : l'ancien est conservé."
}
remove_nginx() {
  local site; site=$(nginx_site)
  rm -f "$site" "/etc/nginx/sites-enabled/$(basename "$site")"
  systemctl reload nginx 2>/dev/null
  return 0
}

cmd_etat() {
  if [[ -z "$SERVICE" ]]; then
    title "Serveur esclave"
    echo "  Maître        $(grep -E '^MASTER_URL=' /etc/novaxtunnel/agent.conf 2>/dev/null | cut -d= -f2- | tr -d '"')"
  else
    title "Serveur maître"
    echo "  Adresse       $(panel_url)"
    echo "  Panel         $(state_of "$SERVICE")"
    [[ "$(env_get TLS_MODE)" == node ]] || echo "  Nginx         $(state_of nginx)"
  fi
  echo "  Agent         $(state_of sen-agent)"
  echo "  Version       $(git -c safe.directory='*' -C "$ROOT_DIR" log -1 --format='%cd' --date=format:'%d/%m/%Y' 2>/dev/null)"
}
cmd_journal()     { echo "${D}Ctrl + C pour quitter.${N}"; journalctl -u "${SERVICE:-sen-agent}" -f --no-pager -n 60; }
cmd_redemarrer()  { [[ -n "$SERVICE" ]] && restart_panel; systemctl restart sen-agent 2>/dev/null && ok "Agent redémarré."; return 0; }
cmd_mise_a_jour() { bash "$ROOT_DIR/surfeo-update.sh" "$@"; }

cmd_domaine() {
  local old new; old=$(env_get DOMAIN)
  title "Changer le nom de domaine"; echo "  Actuel : $old"
  new=$(ask "Nouveau domaine (vide pour annuler) :"); [[ -n "$new" ]] || return 0
  [[ "$new" =~ ^[A-Za-z0-9.-]+$ ]] || { fail "Ce nom de domaine n'est pas valide."; return; }
  # shellcheck source=./lib-tls.sh
  source "$PROJECT_DIR/deploy/lib-tls.sh"
  obtain_certificate_interactive "$new" || { fail "Pas de certificat : le domaine n'a pas été changé."; return; }
  if [[ "$(env_get TLS_MODE)" == node ]]; then
    env_set CERT_PATH "/etc/letsencrypt/live/$new/fullchain.pem"; env_set KEY_PATH "/etc/letsencrypt/live/$new/privkey.pem"
  else write_nginx "$new" "$(env_get PUBLIC_PORT)" "$(env_get PORT)" || return; fi
  env_set DOMAIN "$new"; restart_panel
  ok "Nouvelle adresse : $(panel_url)"
  warn "Les esclaves utilisent encore l'ancienne adresse : dans le panel, ouvrez chaque serveur et reprenez sa commande."
}

cmd_port() {
  local cur new; cur=$(env_get PUBLIC_PORT)
  title "Changer le port du panel"; echo "  Actuel : $cur"
  new=$(ask "Nouveau port (vide pour annuler) :"); [[ -n "$new" ]] || return 0
  valid_port "$new" || { fail "Port invalide."; return; }
  if [[ "$(env_get TLS_MODE)" == node ]]; then env_set PORT "$new"
  else
    [[ "$new" != "$(env_get PORT)" ]] || { fail "Ce port est déjà pris par le panel lui-même."; return; }
    move_nginx "$cur" "$new" || return
  fi
  env_set PUBLIC_PORT "$new"
  command -v ufw >/dev/null && ufw status 2>/dev/null | grep -q "Status: active" && ufw allow "$new/tcp" >/dev/null
  restart_panel; ok "Nouvelle adresse : $(panel_url)"
}

cmd_certificat() {
  local cur domain port; cur=$(env_get TLS_MODE); domain=$(env_get DOMAIN); port=$(env_get PUBLIC_PORT)
  title "Certificat du panel"
  echo "  1  Par Nginx$([[ "$cur" == node ]] || echo "  (actuel)")"
  echo "  2  Par le panel, avec Let's Encrypt"
  echo "  3  Par le panel, avec votre propre certificat (Cloudflare Origin par exemple)"
  case "$(ask "Choix (vide pour annuler) :")" in
    1)
      [[ "$cur" == node ]] || return 0
      command -v nginx >/dev/null || { apt-get update -y && apt-get install -y nginx; }
      env_set TLS_MODE nginx; env_set BEHIND_TLS_PROXY true; env_set PORT 3000
      restart_panel; write_nginx "$domain" "$port" 3000 ;;
    2)
      source "$PROJECT_DIR/deploy/lib-tls.sh"
      obtain_certificate_interactive "$domain" || { fail "Pas de certificat : rien n'a changé."; return; }
      remove_nginx; env_set TLS_MODE node; env_set BEHIND_TLS_PROXY false; env_set PORT "$port"
      env_set CERT_PATH "/etc/letsencrypt/live/$domain/fullchain.pem"; env_set KEY_PATH "/etc/letsencrypt/live/$domain/privkey.pem"
      restart_panel ;;
    3)
      local c k; c=$(ask "Chemin du certificat (.pem) :"); k=$(ask "Chemin de la clé privée :")
      [[ -f "$c" && -f "$k" ]] || { fail "Fichier introuvable."; return; }
      remove_nginx; env_set TLS_MODE node; env_set BEHIND_TLS_PROXY false; env_set PORT "$port"
      env_set CERT_PATH "$c"; env_set KEY_PATH "$k"; restart_panel ;;
  esac
}

cmd_chemin() {
  local cur new; cur=$(env_get WS_PATH); [[ -n "$cur" ]] || cur=$(tr -d '[:space:]' < /etc/novaxtunnel/wspath 2>/dev/null); cur=${cur:-/sen}
  title "Chemin WebSocket"; echo "  Actuel : $cur"
  new=$(ask "Nouveau chemin (vide pour annuler) :"); [[ -n "$new" ]] || return 0
  [[ "$new" == /* ]] || new="/$new"
  [[ "$new" =~ ^/[A-Za-z0-9._/-]*$ ]] || { fail "Lettres, chiffres, point et tiret seulement."; return; }
  env_set WS_PATH "$new"; mkdir -p /etc/novaxtunnel; echo "$new" > /etc/novaxtunnel/wspath
  restart_panel; ok "Chemin du serveur principal : $new"
  warn "Vérifiez aussi vos connexions dans le panel : celles qui utilisaient $cur doivent suivre."
}

pick_admin() {
  node "$PROJECT_DIR/deploy/admin-tool.js" list >&2
  ask "Nom du compte admin :"
}
cmd_admin_nom() {
  title "Renommer un compte admin"
  local a b; a=$(pick_admin); [[ -n "$a" ]] || return 0
  b=$(ask "Nouveau nom :"); [[ -n "$b" ]] || return 0
  (cd "$PROJECT_DIR" && node deploy/admin-tool.js set-username "$a" "$b")
}
cmd_admin_mdp() {
  title "Nouveau mot de passe admin"
  local a p; a=$(pick_admin); [[ -n "$a" ]] || return 0
  read -r -s -p "Mot de passe, 8 caractères au moins (vide : tiré au sort) : " p; echo
  if [[ -z "$p" ]]; then p=$(openssl rand -hex 8); echo "  Mot de passe : ${B}$p${N}"; fi
  (cd "$PROJECT_DIR" && NEW_PASSWORD="$p" node deploy/admin-tool.js set-password "$a")
}
cmd_secret() {
  yes "Tout le monde devra se reconnecter au panel. Continuer ?" || return 0
  env_set SESSION_SECRET "$(openssl rand -hex 32)"; restart_panel
}

cmd_sauvegarde() {
  local dir; dir="$BACKUPS/$(date +%Y%m%d-%H%M%S)"
  mkdir -p "$dir" && chmod 700 "$BACKUPS" "$dir" || { fail "Impossible d'écrire dans $BACKUPS."; return; }
  cp -p "$ENV_FILE" "$dir/"
  find "$PROJECT_DIR/db" -maxdepth 1 -type f ! -name '*.js' ! -name 'panel.sqlite3*' -exec cp -p {} "$dir/" \;
  if (cd "$PROJECT_DIR" && node -e "const D=require('better-sqlite3');const d=new D('db/panel.sqlite3',{readonly:true});d.backup(process.argv[1]).then(()=>d.close()).catch((e)=>{console.error(e.message);process.exit(1)})" "$dir/panel.sqlite3") && [[ -s "$dir/panel.sqlite3" ]]; then
    ok "Sauvegarde faite : $dir"
  else fail "La base n'a pas pu être copiée."; fi
}
cmd_restauration() {
  local list=() d i c
  while read -r d; do [[ -f "$d/panel.sqlite3" ]] && list+=("$d"); done < <(find "$BACKUPS" -mindepth 1 -maxdepth 1 -type d 2>/dev/null | sort -r)
  (( ${#list[@]} )) || { fail "Aucune sauvegarde dans $BACKUPS."; return; }
  title "Sauvegardes"
  for i in "${!list[@]}"; do d=$(basename "${list[$i]}"); echo "  $((i + 1))  ${d:6:2}/${d:4:2}/${d:0:4} à ${d:9:2}:${d:11:2}"; done
  c=$(ask "Laquelle (vide pour annuler) :"); [[ "$c" =~ ^[0-9]+$ ]] && (( c >= 1 && c <= ${#list[@]} )) || return 0
  d=${list[$((c - 1))]}
  yes "Les données actuelles seront remplacées par celles-ci. Une copie en est faite d'abord. Continuer ?" || return 0
  cmd_sauvegarde || return
  systemctl stop "$SERVICE"
  rm -f "$PROJECT_DIR"/db/panel.sqlite3-wal "$PROJECT_DIR"/db/panel.sqlite3-shm
  find "$d" -maxdepth 1 -type f ! -name .env -exec cp -p {} "$PROJECT_DIR/db/" \;
  [[ -f "$d/.env" ]] && cp -p "$d/.env" "$ENV_FILE"
  systemctl start "$SERVICE" && ok "Données restaurées."
}

cmd_desinstaller() {
  title "Désinstaller le panel"
  echo "  Le service, son site Nginx et la commande « surfeo » sont retirés."
  echo "  Le menu du terminal et les comptes SSH ne changent pas."
  [[ "$(ask "Tapez « oui » pour confirmer :")" == oui ]] || { warn "Annulé."; return 0; }
  local domain; domain=$(env_get DOMAIN)
  systemctl stop "$SERVICE"; systemctl disable "$SERVICE" 2>/dev/null
  rm -f "/etc/systemd/system/$SERVICE.service"; systemctl daemon-reload
  [[ "$(env_get TLS_MODE)" == node ]] || remove_nginx
  rm -f /etc/letsencrypt/renewal-hooks/pre/novaxpanel-stop-haproxy.sh /etc/letsencrypt/renewal-hooks/post/novaxpanel-{start-haproxy,restart-panel}.sh
  yes "Supprimer aussi le certificat de $domain ?" && certbot delete --cert-name "$domain" --non-interactive 2>/dev/null
  if yes "Supprimer aussi les données (revendeurs, clients, réglages) ?"; then
    rm -rf "$PROJECT_DIR/node_modules" "$ENV_FILE" "$PROJECT_DIR"/db/panel.sqlite3*
    ok "Données supprimées."
  else echo "  Données gardées dans $PROJECT_DIR."; fi
  rm -f /usr/local/bin/surfeo /usr/local/bin/novaxpanel
  ok "Panel désinstallé."; exit 0
}

aide() {
  echo "Usage : surfeo [action]"
  echo "  etat  journal  redemarrer  mise-a-jour"
  [[ -n "$SERVICE" ]] && echo "  domaine  port  certificat  chemin  admin-nom  admin-mdp  secret  sauvegarde  restauration  desinstaller"
  return 0
}

run() {
  local action="$1"; shift
  case "$action" in
    etat|status) cmd_etat; return ;;
    journal|logs) cmd_journal; return ;;
    redemarrer|restart) cmd_redemarrer; return ;;
    mise-a-jour|maj|update) cmd_mise_a_jour "$@"; return ;;
    aide|help|-h|--help) aide; return ;;
  esac
  [[ -n "$SERVICE" && -f "$ENV_FILE" ]] || { fail "Cette action se fait sur le serveur maître."; return; }
  case "$action" in
    domaine|domain) cmd_domaine ;;
    port) cmd_port ;;
    certificat|tls-mode) cmd_certificat ;;
    chemin|wspath|ws-path) cmd_chemin ;;
    admin-nom|admin-user) cmd_admin_nom ;;
    admin-mdp|admin-pass) cmd_admin_mdp ;;
    secret) cmd_secret ;;
    sauvegarde|backup) cmd_sauvegarde ;;
    restauration|restore) cmd_restauration ;;
    desinstaller|uninstall) cmd_desinstaller ;;
    *) fail "Action inconnue : $action"; aide; return 1 ;;
  esac
}

menu() {
  local items=(etat "État" mise-a-jour "Mettre à jour" redemarrer "Redémarrer" journal "Voir le journal") c i
  [[ -n "$SERVICE" ]] && items+=(sauvegarde "Sauvegarder" restauration "Restaurer une sauvegarde" admin-mdp "Mot de passe admin" admin-nom "Nom du compte admin" domaine "Nom de domaine" port "Port" certificat "Certificat" chemin "Chemin WebSocket" secret "Déconnecter tout le monde" desinstaller "Désinstaller")
  while true; do
    clear; echo "${B}Surfeo${N} ${D}panel de gestion${N}"; echo
    for ((i = 0; i < ${#items[@]}; i += 2)); do printf '  %2d  %s\n' $((i / 2 + 1)) "${items[i + 1]}"; done
    printf '  %2d  %s\n\n' 0 "Quitter"
    read -r -p "Choix : " c || exit 0
    [[ "$c" == 0 ]] && exit 0
    if [[ "$c" =~ ^[0-9]+$ ]] && (( c >= 1 && c <= ${#items[@]} / 2 )); then run "${items[(c - 1) * 2]}"; else warn "Choisissez un numéro de la liste."; fi
    echo; read -r -p "Entrée pour revenir au menu " _ || exit 0
  done
}

if [[ $# -gt 0 ]]; then run "$@"; else menu; fi
