#!/usr/bin/env bash
# =============================================================================
# sen-master-move.sh - Changer de serveur maître SEN PANEL (même domaine)
#
# Emporte TOUT le maître vers un nouveau VPS : base du panel (revendeurs, clients, comptes
# Surfeo, clés, demandes, conso), secrets (.env, clé de signature de l'appli, clés des
# notifications, code personnel), certificats Let's Encrypt, réglages du tunnel
# (/etc/novaxtunnel : users.db, conso, V2Ray, chemin WS), relais /sN/ et les utilisateurs
# SSH du serveur (mots de passe et dates d'expiration conservés).
#
# Les autres serveurs (nœuds), l'appli Surfeo et les revendeurs ne voient AUCUN changement :
# on garde le même domaine, il suffit de le faire pointer vers la nouvelle IP.
#
#   ANCIEN serveur :  sudo bash sen-master-move.sh export           # essai (panel non arrêté)
#                     sudo bash sen-master-move.sh export --final   # bascule (panel arrêté)
#   NOUVEAU serveur : sudo bash sen-master-move.sh import /root/sen-master-XXXX.tar.gz
#                     (1er passage : restaure les certificats et demande d'installer le panel ;
#                      2e passage, après l'installation : restaure tout le reste)
# =============================================================================
set -euo pipefail

INSTALL_DIR=/opt/nova-x-tunnel
PANEL=$INSTALL_DIR/web-panel
REPO_URL=https://raw.githubusercontent.com/stephdev12/sen-panel-tunnel/main
GROUP=ffusers

C_G=$'\e[32m'; C_Y=$'\e[33m'; C_R=$'\e[31m'; C_B=$'\e[36m'; C_0=$'\e[0m'
info() { echo "${C_B}[..]${C_0} $*"; }
ok()   { echo "${C_G}[OK]${C_0} $*"; }
warn() { echo "${C_Y}[!!]${C_0} $*"; }
err()  { echo "${C_R}[ERREUR]${C_0} $*" >&2; }

[[ $EUID -eq 0 ]] || { err "À lancer en root : sudo bash $0 $*"; exit 1; }

# Jamais de question d'apt / needrestart (Ubuntu 22.04+) : sans terminal, elles bloquent tout
export DEBIAN_FRONTEND=noninteractive NEEDRESTART_MODE=a NEEDRESTART_SUSPEND=1
if [[ -d /etc/needrestart ]]; then
  mkdir -p /etc/needrestart/conf.d
  echo '$nrconf{restart} = "a";' > /etc/needrestart/conf.d/99-sen-auto.conf
fi

panel_service() {
  for s in senpanel novaxpanel; do
    systemctl list-unit-files "$s.service" 2>/dev/null | grep -q "^$s.service" && { echo "$s"; return; }
  done
  echo novaxpanel
}

domain_of_panel() { grep -E '^DOMAIN=' "$PANEL/.env" 2>/dev/null | head -1 | cut -d= -f2- | tr -d '"' | sed 's#^https\?://##; s#/.*##'; }

# =============================================================================
do_export() {
  local final=0; [[ "${1:-}" == "--final" ]] && final=1
  [[ -f $PANEL/db/panel.sqlite3 ]] || { err "Panel introuvable ($PANEL/db/panel.sqlite3) : est-ce bien le serveur maître ?"; exit 1; }
  local stamp work out svc
  stamp=$(date +%Y%m%d-%H%M)
  work=$(mktemp -d /root/sen-master-work.XXXX)
  out=/root/sen-master-$stamp.tar.gz
  svc=$(panel_service)

  if (( final )); then
    warn "Mode --final : le panel est ARRÊTÉ pour figer les données (les VPN continuent de marcher)."
    systemctl stop "$svc" || true
    systemctl stop sen-agent 2>/dev/null || true
  fi

  info "1/5 Base du panel (copie cohérente)"
  mkdir -p "$work/panel/db"
  # tous les fichiers de données de db/ (clés, VAPID…), sauf le code et la base vivante
  find "$PANEL/db" -maxdepth 1 -type f ! -name '*.js' ! -name 'panel.sqlite3*' -exec cp -a {} "$work/panel/db/" \;
  if (cd "$PANEL" && node -e "
      const D = require('better-sqlite3'); const db = new D('db/panel.sqlite3', { readonly: true });
      db.backup(process.argv[1]).then(() => { db.close(); }).catch((e) => { console.error(e.message); process.exit(1); });" \
      "$work/panel/db/panel.sqlite3"); then
    ok "Base sauvegardée ($(du -h "$work/panel/db/panel.sqlite3" | cut -f1))"
  else
    warn "Sauvegarde à chaud impossible : copie brute"
    cp -a "$PANEL/db/panel.sqlite3" "$work/panel/db/"
  fi
  cp -a "$PANEL/.env" "$work/panel/.env"

  info "2/5 Réglages du tunnel, certificats, relais"
  mkdir -p "$work/etc"
  [[ -d /etc/novaxtunnel ]]   && cp -a /etc/novaxtunnel "$work/etc/"
  [[ -d /etc/letsencrypt ]]   && cp -a /etc/letsencrypt "$work/etc/"
  [[ -d /etc/sen-relay ]]     && cp -a /etc/sen-relay "$work/etc/"

  info "3/5 Utilisateurs SSH du serveur (groupe $GROUP)"
  : > "$work/ssh-users.txt"
  local members n=0 u line
  members=$(getent group "$GROUP" | cut -d: -f4 | tr ',' ' ')
  for u in $members; do
    line=$(getent shadow "$u" || true)
    [[ -n "$line" ]] || continue
    # nom:hash:expiration(jours depuis 1970, vide = jamais)
    echo "$u:$(echo "$line" | cut -d: -f2):$(echo "$line" | cut -d: -f8)" >> "$work/ssh-users.txt"
    n=$((n + 1))
  done
  chmod 600 "$work/ssh-users.txt"
  ok "$n utilisateur(s) SSH"

  info "4/5 Informations"
  {
    echo "DATE=$(date -Is)"
    echo "OLD_HOST=$(hostname)"
    echo "OLD_IP=$(curl -s -m 5 https://api.ipify.org || hostname -I | awk '{print $1}')"
    echo "DOMAIN=$(domain_of_panel)"
    echo "PANEL_SERVICE=$svc"
    echo "FINAL=$final"
  } > "$work/meta.env"

  info "5/5 Archive"
  tar -C "$work" -czf "$out" .
  chmod 600 "$out"
  rm -rf "$work"
  ok "Archive : $out ($(du -h "$out" | cut -f1))"
  echo
  echo "Elle contient des SECRETS (mots de passe, clés) : ne la partagez pas."
  echo "Copiez-la sur le nouveau serveur :"
  echo "   scp $out root@NOUVELLE_IP:/root/"
  if (( final )); then
    echo
    warn "Le panel de CE serveur reste arrêté. Pour l'annuler : systemctl start $svc sen-agent"
  else
    echo
    echo "C'était un essai (panel toujours en marche). Pour la vraie bascule : $0 export --final"
  fi
}

# =============================================================================
do_import() {
  local arc="${1:-}"
  [[ -f "$arc" ]] || { err "Archive introuvable. Usage : $0 import /root/sen-master-XXXX.tar.gz"; exit 1; }
  local work; work=$(mktemp -d /root/sen-master-import.XXXX)
  tar -C "$work" -xzf "$arc"
  # shellcheck disable=SC1091
  . "$work/meta.env"
  local domain="$DOMAIN"

  # ---- 1er passage : certificats, puis installation normale du panel (qui les réutilise)
  if [[ ! -f $PANEL/.env ]]; then
    info "Passage 1/2 : certificats Let's Encrypt de $domain"
    if [[ -d $work/etc/letsencrypt ]]; then
      mkdir -p /etc/letsencrypt && cp -a "$work/etc/letsencrypt/." /etc/letsencrypt/
      ok "Certificats restaurés (l'installation n'aura pas besoin du DNS)"
    fi
    rm -rf "$work"
    echo
    echo "Installez maintenant le panel normalement, avec LE MÊME domaine ($domain) :"
    echo "   curl -fsSL $REPO_URL/bootstrap.sh | sudo bash"
    echo "(identifiant / mot de passe admin : n'importe lesquels, ils seront remplacés par les anciens)"
    echo "Puis relancez :  sudo bash $0 import $arc"
    exit 0
  fi

  info "Passage 2/2 : restauration complète depuis $OLD_HOST ($OLD_IP), export du $DATE"
  [[ "${FINAL:-0}" == "1" ]] || warn "Archive d'ESSAI (export sans --final) : les données reçues depuis seront perdues à la bascule."
  local now_domain; now_domain=$(domain_of_panel)
  if [[ -n "$now_domain" && "$now_domain" != "$domain" ]]; then
    warn "Domaine installé ici : $now_domain, domaine de l'ancien maître : $domain (celui de l'archive sera utilisé)."
  fi

  local svc; svc=$(panel_service)
  systemctl stop "$svc" 2>/dev/null || true
  systemctl stop sen-agent 2>/dev/null || true

  local keep; keep=/root/sen-master-before-import-$(date +%Y%m%d-%H%M)
  mkdir -p "$keep"
  cp -a "$PANEL/.env" "$keep/" 2>/dev/null || true
  cp -a "$PANEL/db" "$keep/" 2>/dev/null || true
  [[ -d /etc/novaxtunnel ]] && cp -a /etc/novaxtunnel "$keep/" || true
  ok "Installation neuve sauvegardée dans $keep"

  info "1/6 Panel : base, .env, clés"
  rm -f "$PANEL"/db/panel.sqlite3-wal "$PANEL"/db/panel.sqlite3-shm
  cp -a "$work/panel/db/." "$PANEL/db/"
  cp -a "$work/panel/.env" "$PANEL/.env"
  chmod 600 "$PANEL/.env"
  ok "Revendeurs, clients, comptes Surfeo et secrets restaurés"

  info "2/6 Réglages du tunnel et certificats"
  if [[ -d $work/etc/novaxtunnel ]]; then
    mkdir -p /etc/novaxtunnel
    cp -a "$work/etc/novaxtunnel/." /etc/novaxtunnel/
    # agent.conf : ni celui de l'ancien serveur ni celui de l'installation neuve (jeton d'une
    # autre base -> 401). Le panel le réécrit au démarrage avec un jeton de la base restaurée.
    rm -f /etc/novaxtunnel/agent.conf
  fi
  [[ -d $work/etc/letsencrypt ]] && cp -a "$work/etc/letsencrypt/." /etc/letsencrypt/
  [[ -d $work/etc/sen-relay ]]   && { mkdir -p /etc/sen-relay; cp -a "$work/etc/sen-relay/." /etc/sen-relay/; }
  ok "users.db, conso, V2Ray, chemin WS, certificats"

  info "3/6 Utilisateurs SSH"
  getent group "$GROUP" >/dev/null || groupadd "$GROUP"
  local n=0 skip=0 u hash exp
  while IFS=: read -r u hash exp; do
    [[ -n "$u" ]] || continue
    if id "$u" >/dev/null 2>&1; then skip=$((skip + 1)); else
      useradd -m -s /usr/sbin/nologin --badname "$u" 2>/dev/null || useradd -m -s /usr/sbin/nologin "$u"
      n=$((n + 1))
    fi
    usermod -p "$hash" "$u"
    usermod -aG "$GROUP" "$u"
    if [[ -n "$exp" ]]; then chage -E "$exp" "$u"; else chage -E -1 "$u"; fi
  done < "$work/ssh-users.txt"
  ok "$n créé(s), $skip déjà présent(s) (mots de passe et expirations conservés)"

  info "4/6 V2Ray (Xray)"
  if [[ -f /etc/novaxtunnel/xray.conf && -f $INSTALL_DIR/sen-v2ray.sh ]]; then
    SEN_AUTO=1 timeout 900 bash "$INSTALL_DIR/sen-v2ray.sh" </dev/null >/root/sen-master-v2ray.log 2>&1 \
      && ok "Xray installé avec les mêmes réglages" || warn "sen-v2ray : voir /root/sen-master-v2ray.log"
  else
    warn "Pas de V2Ray sur l'ancien maître : étape sautée"
  fi

  info "5/6 Relais /sN/ (CloudFront)"
  if [[ -f /etc/sen-relay/routes.json && -f $INSTALL_DIR/sen-wsrelay.sh ]]; then
    timeout 600 bash "$INSTALL_DIR/sen-wsrelay.sh" </dev/null >/root/sen-master-wsrelay.log 2>&1 \
      && ok "Relais réinstallé (mêmes routes)" || warn "sen-wsrelay : voir /root/sen-master-wsrelay.log"
  else
    warn "Pas de relais sur l'ancien maître : étape sautée"
  fi

  info "6/6 Démarrage (panel + agent du serveur principal)"
  bash "$PANEL/update.sh" >/root/sen-master-update.log 2>&1 \
    && ok "Panel et agent démarrés" || { warn "update.sh : voir /root/sen-master-update.log"; systemctl start "$svc" || true; }
  rm -rf "$work"

  # L'IP du serveur principal enregistrée en base (affichage / fiches) : la nouvelle
  local ip; ip=$(curl -s -m 5 https://api.ipify.org || hostname -I | awk '{print $1}')
  (cd "$PANEL" && node -e "
    const db = require('better-sqlite3')('db/panel.sqlite3');
    const r = db.prepare('UPDATE nodes SET ip = ? WHERE is_local = 1').run(process.argv[1]);
    console.log(r.changes ? 'IP du serveur principal : ' + process.argv[1] : '');" "$ip") || true

  echo
  ok "Restauration terminée sur $(hostname) ($ip)."
  cat <<EOF

=== Il reste à faire ===
1. Testez AVANT de changer le DNS (depuis votre PC/téléphone, fichier hosts ou curl) :
     curl -sk --resolve $domain:2045:$ip https://$domain:2045/api/app/v1/servers
2. Chez votre registrar / Cloudflare, faites pointer vers $ip :
     $domain   (et dashori.surflab.space s'il pointait vers l'ancien maître)
   CloudFront suit automatiquement (son origine est le domaine).
3. Quand le DNS a basculé (quelques minutes à quelques heures) :
     systemctl is-active xray sen-agent $svc
     certbot renew --dry-run
   Les autres serveurs se reconnectent seuls au maître (même domaine).
4. Gardez l'ancien serveur 2-3 jours arrêté (pas supprimé) avant de le rendre.
EOF
}

case "${1:-}" in
  export) shift; do_export "${1:-}" ;;
  import) shift; do_import "${1:-}" ;;
  *) sed -n '2,20p' "$0"; exit 1 ;;
esac
