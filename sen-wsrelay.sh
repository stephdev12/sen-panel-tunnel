#!/usr/bin/env bash
# =============================================================================
# sen-wsrelay.sh - Relais VLESS-WebSocket sur le serveur MAÎTRE, derrière CloudFront.
#
# Remplace le relais Google Cloud Run : CloudFront (origine = ton domaine, HTTP port 80)
#   -> HAProxy du maître :
#        /vless        -> Xray local (déjà en place, inchangé : le maître est lui-même la cible)
#        /sN/...       -> ce relais (127.0.0.1:10090) -> serveur N (wss://.../vless)
#
#   sudo bash sen-wsrelay.sh                 # installation / mise à jour
#   sudo bash sen-wsrelay.sh --status        # état + tests
#   sudo bash sen-wsrelay.sh --edit-routes   # ouvre le fichier des routes puis relance
#   sudo bash sen-wsrelay.sh --remove        # désinstalle (retire aussi la règle HAProxy)
#
# Variables : RELAY_DOMAIN (défaut dashori.surflab.space), RELAY_PORT (défaut 10090)
# Routes : /etc/sen-relay/routes.json (gardé entre deux mises à jour).
# =============================================================================
set -uo pipefail

INSTALL_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SRC="$INSTALL_DIR/cloudrun-relay"
APP_DIR=/opt/sen-wsrelay
CONF_DIR=/etc/sen-relay
ROUTES_FILE=$CONF_DIR/routes.json
SERVICE=sen-wsrelay
RELAY_PORT="${RELAY_PORT:-10090}"
RELAY_DOMAIN="${RELAY_DOMAIN:-dashori.surflab.space}"
HAP_CFG=/etc/haproxy/haproxy.cfg
NGX_CFG=/etc/nginx/sites-available/default
XRAY_VLESS_PORT=$(grep -oE 'XRAY_VLESS_PORT="?[0-9]+' /etc/novaxtunnel/xray.conf 2>/dev/null | grep -oE '[0-9]+$' || true)
XRAY_VLESS_PORT=${XRAY_VLESS_PORT:-10001}

C_G=$'\e[32m'; C_Y=$'\e[33m'; C_R=$'\e[31m'; C_B=$'\e[36m'; C_0=$'\e[0m'
info() { echo "${C_B}[..]${C_0} $*"; }
ok()   { echo "${C_G}[OK]${C_0} $*"; }
warn() { echo "${C_Y}[!!]${C_0} $*"; }
err()  { echo "${C_R}[XX]${C_0} $*"; }

[[ $EUID -eq 0 ]] || { err "Lance ce script en root : sudo bash $0"; exit 1; }

ws_test() { # $1 = chemin ; teste la poignée de main WebSocket à travers HAProxy (port 80)
    timeout 12 curl -s -o /dev/null -w '%{http_code}' -m 10 --http1.1 \
        -H "Host: $RELAY_DOMAIN" -H "Upgrade: websocket" -H "Connection: Upgrade" \
        -H "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==" -H "Sec-WebSocket-Version: 13" \
        "http://127.0.0.1$1" 2>/dev/null || echo "000"
}

status() {
    echo "Service     : $(systemctl is-active $SERVICE 2>/dev/null)"
    echo "Santé       : $(curl -s -m 3 http://127.0.0.1:$RELAY_PORT/healthz 2>/dev/null || echo 'pas de réponse')"
    echo "Domaine     : $RELAY_DOMAIN  (DNS : $(getent hosts "$RELAY_DOMAIN" 2>/dev/null | awk '{print $1}' | head -1 || echo '?'))"
    echo "IP publique : $(curl -s -m 4 https://api.ipify.org 2>/dev/null || echo '?')"
    echo "Routes ($ROUTES_FILE) :"
    python3 -c "import json;[print('   %-12s -> %s' % (k, v.get('target'))) for k, v in json.load(open('$ROUTES_FILE')).items()]" 2>/dev/null
    echo "Tests WebSocket via HAProxy (101 = OK) :"
    for p in $(python3 -c "import json;print(' '.join(json.load(open('$ROUTES_FILE')).keys()))" 2>/dev/null); do
        printf '   %-12s %s\n' "$p" "$(ws_test "$p")"
    done
}

case "${1:-}" in
    --status) status; exit 0 ;;
    --edit-routes) "${EDITOR:-nano}" "$ROUTES_FILE"; systemctl restart $SERVICE; sleep 1; status; exit 0 ;;
    --remove)
        systemctl disable --now $SERVICE >/dev/null 2>&1; rm -f /etc/systemd/system/$SERVICE.service; systemctl daemon-reload
        if [[ -f $HAP_CFG ]] && grep -q 'sen-wsrelay' "$HAP_CFG"; then
            cp -a "$HAP_CFG" "$HAP_CFG.wsrelay-bak"
            python3 - "$HAP_CFG" <<'PYEOF'
import sys, re
p = sys.argv[1]; t = open(p).read().split('\n'); out = []; skip = False
for l in t:
    if 'sen-wsrelay' in l or l.strip().startswith('acl is_wsrelay') or l.strip() == 'use_backend sen_wsrelay if is_wsrelay':
        continue
    if l.strip() == 'backend sen_wsrelay': skip = True; continue
    if skip and (l.startswith('    ') or not l.strip()):
        if not l.strip(): skip = False
        continue
    skip = False; out.append(l)
open(p, 'w').write('\n'.join(out))
PYEOF
            haproxy -c -f "$HAP_CFG" >/dev/null 2>&1 && systemctl reload haproxy && ok "Règle HAProxy retirée" \
                || { cp -a "$HAP_CFG.wsrelay-bak" "$HAP_CFG"; err "HAProxy invalide après retrait : config restaurée"; }
        fi
        ok "Relais désinstallé (routes gardées dans $ROUTES_FILE)"; exit 0 ;;
esac

# -----------------------------------------------------------------------------
info "1/5 Node.js"
NODE_BIN=$(command -v node || true)
NODE_MAJOR=$([[ -n "$NODE_BIN" ]] && "$NODE_BIN" -p 'process.versions.node.split(".")[0]' 2>/dev/null || echo 0)
if (( NODE_MAJOR < 18 )); then
    info "Node.js >= 18 requis (trouvé : ${NODE_MAJOR}), installation de Node 22..."
    curl -fsSL https://deb.nodesource.com/setup_22.x | bash - >/dev/null 2>&1 && apt-get install -y nodejs >/dev/null 2>&1 \
        || { err "Installation de Node.js impossible"; exit 1; }
    NODE_BIN=$(command -v node)
fi
ok "Node $("$NODE_BIN" -v)"

# -----------------------------------------------------------------------------
info "2/5 Fichiers du relais"
[[ -f "$SRC/server.js" ]] || { err "$SRC/server.js introuvable (git pull ?)"; exit 1; }
mkdir -p "$APP_DIR" "$CONF_DIR"
install -m 644 "$SRC/server.js" "$SRC/package.json" "$APP_DIR/"
if [[ ! -f $ROUTES_FILE ]]; then
    # Le maître (dash.surflab.space) n'est PAS dans la liste : /vless va directement à son Xray local.
    cat > "$ROUTES_FILE" <<EOF
{
  "/vless":    { "target": "ws://127.0.0.1:$XRAY_VLESS_PORT/vless" },
  "/s1/vless": { "target": "wss://lab.surflab.space/vless" },
  "/s2/vless": { "target": "wss://sen.surflab.space/vless" },
  "/s3/vless": { "target": "wss://panel.nexcliq.online/vless" },
  "/s4/vless": { "target": "wss://panel.senstudio.space/vless" },
  "/s5/vless": { "target": "wss://pan.migueldomaine.fun/vless" }
}
EOF
    ok "Routes créées : $ROUTES_FILE (modifiable : sudo bash $0 --edit-routes)"
else
    ok "Routes existantes conservées : $ROUTES_FILE"
fi
python3 -c "import json;json.load(open('$ROUTES_FILE'))" 2>/dev/null || { err "$ROUTES_FILE n'est pas un JSON valide"; exit 1; }

# -----------------------------------------------------------------------------
info "3/5 Service systemd ($SERVICE, 127.0.0.1:$RELAY_PORT)"
WORKERS=$(nproc 2>/dev/null || echo 1); (( WORKERS > 4 )) && WORKERS=4
cat > /etc/systemd/system/$SERVICE.service <<EOF
[Unit]
Description=SEN relais VLESS-WebSocket (CloudFront -> serveurs Xray)
After=network-online.target
Wants=network-online.target

[Service]
Environment=NODE_ENV=production
Environment=HOST=127.0.0.1
Environment=PORT=$RELAY_PORT
Environment=WORKERS=$WORKERS
Environment=ROUTES_FILE=$ROUTES_FILE
ExecStart=$NODE_BIN $APP_DIR/server.js
Restart=always
RestartSec=3
LimitNOFILE=1048576
User=nobody
Group=nogroup

[Install]
WantedBy=multi-user.target
EOF
getent group nogroup >/dev/null || sed -i 's/^Group=nogroup/Group=nobody/' /etc/systemd/system/$SERVICE.service
systemctl daemon-reload
systemctl enable $SERVICE >/dev/null 2>&1
systemctl restart $SERVICE && sleep 2
if curl -s -m 3 "http://127.0.0.1:$RELAY_PORT/healthz" | grep -q '^ok'; then
    ok "Relais actif ($WORKERS processus)"
else
    err "Le relais ne répond pas"; journalctl -u $SERVICE -n 20 --no-pager; exit 1
fi

# -----------------------------------------------------------------------------
info "4/5 HAProxy : /sN/... -> relais (/vless reste sur Xray local)"
if [[ -f $HAP_CFG ]]; then
    if grep -q 'backend sen_wsrelay' "$HAP_CFG"; then
        ok "HAProxy déjà configuré"
    else
        cp -a "$HAP_CFG" "$HAP_CFG.wsrelay-tmp"
        added=$(python3 - "$HAP_CFG.wsrelay-tmp" "$RELAY_PORT" <<'PYEOF'
import sys
p, port = sys.argv[1], sys.argv[2]
text = open(p).read()
rules = ['    # sen-wsrelay: /s1/vless, /s2/vless... -> relais VLESS vers les autres serveurs',
         '    acl is_wsrelay payload(0,0) -m reg "^[A-Z]+ /s[0-9]+/"',
         '    use_backend sen_wsrelay if is_wsrelay']
anchors = ('use_backend direct_sshp if is_payload', 'use_backend direct_ssht if is_payload', 'use_backend direct_ssh if is_ssh')
out, n = [], 0
for line in text.split('\n'):
    if line.strip() in anchors:
        out.extend(rules); n += 1
    out.append(line)
if not n:
    print(0); sys.exit(0)
out = '\n'.join(out).rstrip('\n').split('\n')
out += ['', '# sen-wsrelay backend', 'backend sen_wsrelay', '    mode tcp', '    server wsrelay 127.0.0.1:%s' % port]
open(p, 'w').write('\n'.join(out) + '\n')
print(n)
PYEOF
)
        if [[ "${added:-0}" == "0" ]]; then
            rm -f "$HAP_CFG.wsrelay-tmp"
            err "Point d'insertion introuvable dans $HAP_CFG (frontend payload attendu). Rien n'a été modifié."
        elif haproxy -c -f "$HAP_CFG.wsrelay-tmp" >/dev/null 2>&1; then
            cp -a "$HAP_CFG" "$HAP_CFG.before-wsrelay"
            mv -f "$HAP_CFG.wsrelay-tmp" "$HAP_CFG"
            systemctl reload haproxy && ok "HAProxy : règle ajoutée dans $added frontend(s), rechargé sans coupure (sauvegarde : $HAP_CFG.before-wsrelay)"
        else
            rm -f "$HAP_CFG.wsrelay-tmp"
            err "Config HAProxy invalide après ajout : inchangée."; haproxy -c -f "$HAP_CFG" 2>&1 | tail -3
        fi
    fi
elif [[ -f $NGX_CFG ]]; then
    if grep -q 'sen-wsrelay' "$NGX_CFG"; then
        ok "Nginx déjà configuré"
    else
        cp -a "$NGX_CFG" "$NGX_CFG.before-wsrelay"
        python3 - "$NGX_CFG" "$RELAY_PORT" <<'PYEOF'
import sys
p, port = sys.argv[1], sys.argv[2]
s = open(p).read()
block = ('    # sen-wsrelay\n    location ~ ^/s[0-9]+/ {\n        proxy_pass http://127.0.0.1:%s;\n'
         '        proxy_http_version 1.1;\n        proxy_set_header Upgrade $http_upgrade;\n'
         '        proxy_set_header Connection "upgrade";\n        proxy_set_header Host $host;\n'
         '        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;\n'
         '        proxy_read_timeout 1d;\n        proxy_buffering off;\n    }\n') % port
i = s.find('    location / {')
if i >= 0:
    open(p, 'w').write(s[:i] + block + '\n' + s[i:])
PYEOF
        nginx -t >/dev/null 2>&1 && systemctl reload nginx && ok "Nginx : /sN/ -> relais" \
            || { cp -a "$NGX_CFG.before-wsrelay" "$NGX_CFG"; err "nginx -t a échoué : config restaurée"; }
    fi
else
    warn "Ni HAProxy ni Nginx : le relais n'est joignable qu'en local (127.0.0.1:$RELAY_PORT)"
fi

# -----------------------------------------------------------------------------
info "5/5 Vérification"
echo
status
echo
IP=$(curl -s -m 4 https://api.ipify.org 2>/dev/null || echo "<IP du VPS>")
cat <<EOF
${C_G}Relais prêt.${C_0} Reste à faire (une seule fois) :

 1) DNS : enregistrement A  $RELAY_DOMAIN -> $IP   (sans proxy Cloudflare)

 2) CloudFront (console AWS) :
    - Origine : $RELAY_DOMAIN, protocole HTTP uniquement, port 80
    - Comportements : chemins  /vless*  et  /s*  vers cette origine
        (ou le comportement par défaut *)
        Protocole lecteur : HTTP et HTTPS · Méthodes : GET, HEAD
        Cache : CachingDisabled · Requête origine : AllViewerExceptHostHeader

 3) Profil V2Ray dans le panel :
    adresse = ton domaine CloudFront (dXXXX.cloudfront.net) ou ton bug host,
    Host = dXXXX.cloudfront.net, SNI = dXXXX.cloudfront.net, TLS, port 443,
    chemin = /vless (maître) ou /s1/vless … /s5/vless (autres serveurs)
EOF
