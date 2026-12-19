#!/usr/bin/env bash
# =============================================================================
# sen-v2ray.sh - Ajoute V2Ray (Xray-core : VLESS, Trojan, VMess, Shadowsocks en WebSocket)
#
# Le SSH actuel n'est PAS modifié : HAProxy envoie seulement les chemins /vless, /trojan,
# /vmess et /ss vers Xray, tout le reste continue vers senproxy (payload SSH).
# Relancer le script sur un serveur déjà équipé ajoute seulement les routes manquantes.
#
#   sudo bash sen-v2ray.sh            # installation / reconfiguration (questions)
#   sudo bash sen-v2ray.sh --status   # état
#
# Variables possibles (mode non interactif) :
#   XRAY_HOST     domaine CloudFront ou ton domaine (Host / SNI), ex : d123.cloudfront.net
#   XRAY_ADDRESS  adresse à laquelle le client se connecte (bug host), défaut = XRAY_HOST
#   XRAY_SNI      SNI TLS, défaut = XRAY_HOST
#   XRAY_PORT     443 (TLS) ou 80, défaut 443
#   XRAY_TLS      1 ou 0, défaut 1
# =============================================================================
set -uo pipefail

INSTALL_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PANEL_DIR="$INSTALL_DIR/web-panel"
SETTINGS=/etc/novaxtunnel/xray.conf
XRAY_BIN=/usr/local/bin/xray
XRAY_CFG=/usr/local/etc/xray/config.json
HAP_CFG=/etc/haproxy/haproxy.cfg
NGX_CFG=/etc/nginx/sites-available/default
VLESS_PORT=10001
TROJAN_PORT=10002
VMESS_PORT=10003
SS_PORT=10004
API_PORT=10085
BACKUP_DIR="/root/sen-v2ray-backup-$(date +%Y%m%d-%H%M%S)"

C_G=$'\e[32m'; C_Y=$'\e[33m'; C_R=$'\e[31m'; C_B=$'\e[36m'; C_0=$'\e[0m'
info() { echo "${C_B}[..]${C_0} $*"; }
ok()   { echo "${C_G}[OK]${C_0} $*"; }
warn() { echo "${C_Y}[!!]${C_0} $*"; }
err()  { echo "${C_R}[XX]${C_0} $*"; }

[[ $EUID -eq 0 ]] || { err "Lance ce script en root : sudo bash $0"; exit 1; }
mkdir -p /etc/novaxtunnel "$BACKUP_DIR"
backup() { [[ -f "$1" ]] && cp -a "$1" "$BACKUP_DIR/$(basename "$1")"; }

status() {
    echo "Xray        : $([[ -x $XRAY_BIN ]] && $XRAY_BIN version 2>/dev/null | head -1 || echo absent)"
    echo "Service     : $(systemctl is-active xray 2>/dev/null)"
    [[ -f $SETTINGS ]] && sed 's/^/  /' "$SETTINGS"
    echo "Clients V2Ray configurés : $(grep -o '"email"' "$XRAY_CFG" 2>/dev/null | wc -l | awk '{print $1/2}')"
    echo "Connexions établies : vless $(ss -Htn state established "( sport = :$VLESS_PORT )" | wc -l), trojan $(ss -Htn state established "( sport = :$TROJAN_PORT )" | wc -l), vmess $(ss -Htn state established "( sport = :$VMESS_PORT )" | wc -l), ss $(ss -Htn state established "( sport = :$SS_PORT )" | wc -l)"
    for p in vless trojan vmess ss; do
        printf '  test /%-6s : ' "$p"
        timeout 5 curl -si -m 3 --http1.1 -H "Upgrade: websocket" -H "Connection: Upgrade" \
            -H "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==" -H "Sec-WebSocket-Version: 13" \
            "http://127.0.0.1/$p" 2>/dev/null | head -1 | tr -d '\r' || echo "pas de réponse"
        echo
    done
}

[[ "${1:-}" == "--status" ]] && { status; exit 0; }

# -----------------------------------------------------------------------------
info "1/6 Paramètres de connexion"
[[ -f $SETTINGS ]] && . "$SETTINGS"
ask() { # $1 var, $2 question, $3 défaut
    local cur="${!1:-}" def="${3:-}" ans
    [[ -n "$cur" ]] && def="$cur"
    if [[ -r /dev/tty && "${SEN_AUTO:-}" != "1" ]]; then
        read -r -p "👉 $2 [$def]: " ans < /dev/tty || true
        printf -v "$1" '%s' "${ans:-$def}"
    else
        printf -v "$1" '%s' "$def"
    fi
}
ask XRAY_HOST "Domaine CloudFront ou ton domaine (Host/SNI), ex: d123abc.cloudfront.net" ""
[[ -z "${XRAY_HOST:-}" ]] && { err "XRAY_HOST obligatoire."; exit 1; }
ask XRAY_ADDRESS "Adresse de connexion du client (bug host / IP), vide = même domaine" "$XRAY_HOST"
ask XRAY_SNI "SNI TLS" "$XRAY_HOST"
ask XRAY_PORT "Port côté client (443 = TLS, 80 = sans TLS)" "443"
if [[ "$XRAY_PORT" == "80" ]]; then XRAY_TLS=0; else XRAY_TLS="${XRAY_TLS:-1}"; fi
cat > "$SETTINGS" <<EOF
XRAY_HOST="$XRAY_HOST"
XRAY_ADDRESS="$XRAY_ADDRESS"
XRAY_SNI="$XRAY_SNI"
XRAY_PORT="$XRAY_PORT"
XRAY_TLS="$XRAY_TLS"
XRAY_VLESS_PATH="/vless"
XRAY_TROJAN_PATH="/trojan"
XRAY_VLESS_PORT="$VLESS_PORT"
XRAY_TROJAN_PORT="$TROJAN_PORT"
XRAY_VMESS_PATH="/vmess"
XRAY_SS_PATH="/ss"
XRAY_VMESS_PORT="$VMESS_PORT"
XRAY_SS_PORT="$SS_PORT"
XRAY_API_PORT="$API_PORT"
EOF
ok "Paramètres enregistrés dans $SETTINGS"

# -----------------------------------------------------------------------------
info "2/6 Xray-core"
if [[ ! -x $XRAY_BIN ]]; then
    bash -c "$(curl -fsSL https://github.com/XTLS/Xray-install/raw/main/install-release.sh)" @ install >/dev/null 2>&1 \
        || { err "Installation d'Xray impossible (réseau ?)"; exit 1; }
fi
[[ -x $XRAY_BIN ]] || { err "Binaire Xray introuvable après installation."; exit 1; }
ok "$($XRAY_BIN version | head -1)"
mkdir -p /etc/systemd/system/xray.service.d
printf '[Service]\nLimitNOFILE=1048576\n' > /etc/systemd/system/xray.service.d/limits.conf
systemctl daemon-reload

# -----------------------------------------------------------------------------
info "3/6 Configuration Xray (générée par le panel depuis la base)"
backup "$XRAY_CFG"
if [[ -d "$PANEL_DIR" ]] && command -v node >/dev/null; then
    (cd "$PANEL_DIR" && node -e "const x=require('./lib/xray'); const r=x.sync(); console.log(JSON.stringify(r));") \
        || { err "Génération de la configuration impossible."; exit 1; }
else
    err "Panel web introuvable dans $PANEL_DIR : il est nécessaire pour gérer les comptes V2Ray."; exit 1
fi
if ! $XRAY_BIN run -test -c "$XRAY_CFG" >/dev/null 2>&1; then
    err "Configuration Xray invalide :"; $XRAY_BIN run -test -c "$XRAY_CFG" 2>&1 | tail -5; exit 1
fi
systemctl enable xray >/dev/null 2>&1
systemctl restart xray && sleep 1
systemctl is-active --quiet xray && ok "Xray actif (VLESS :$VLESS_PORT, Trojan :$TROJAN_PORT, VMess :$VMESS_PORT, Shadowsocks :$SS_PORT, API :$API_PORT)" \
    || { err "Xray ne démarre pas"; journalctl -u xray -n 15 --no-pager; exit 1; }

# -----------------------------------------------------------------------------
info "4/6 HAProxy : /vless /trojan /vmess /ss -> Xray (le reste ne change pas)"
if [[ -f $HAP_CFG ]]; then
    cp -a "$HAP_CFG" "$HAP_CFG.v2tmp"
    added=$(python3 - "$HAP_CFG.v2tmp" <<'PYEOF'
import sys
p = sys.argv[1]
text = open(p).read()
routes = [('vless', 10001), ('trojan', 10002), ('vmess', 10003), ('ss', 10004)]
missing = [(n, port) for n, port in routes if ('backend xray_' + n) not in text]
if not missing:
    print(0)
    sys.exit(0)
rules = [] if '# sen-v2ray' in text else ['    # sen-v2ray: V2Ray WebSocket paths go to Xray, everything else is unchanged']
for n, _ in missing:
    rules.append('    acl is_xray_%s payload(0,0) -m reg "^[A-Z]+ /%s[/? ]"' % (n, n))
    rules.append('    use_backend xray_%s if is_xray_%s' % (n, n))
out = []
for line in text.split('\n'):
    # before the first use_backend of the payload / decrypted frontends
    if line.strip() in ('use_backend direct_sshp if is_payload', 'use_backend direct_ssht if is_payload', 'use_backend direct_ssh if is_ssh'):
        out.extend(rules)
    out.append(line)
out = '\n'.join(out).rstrip('\n').split('\n')
if '# sen-v2ray backends' not in text:
    out += ['', '# sen-v2ray backends']
for n, port in missing:
    out += ['', 'backend xray_' + n, '    mode tcp', '    server xray_%s 127.0.0.1:%d' % (n, port)]
open(p, 'w').write('\n'.join(out) + '\n')
print(len(missing))
PYEOF
)
    if [[ "${added:-0}" == "0" ]]; then
        rm -f "$HAP_CFG.v2tmp"; ok "HAProxy déjà configuré pour les 4 chemins"
    elif haproxy -c -f "$HAP_CFG.v2tmp" >/dev/null 2>&1; then
        backup "$HAP_CFG"
        mv -f "$HAP_CFG.v2tmp" "$HAP_CFG"
        systemctl reload haproxy && ok "HAProxy : $added route(s) ajoutée(s), rechargé sans coupure"
    else
        rm -f "$HAP_CFG.v2tmp"
        err "Config HAProxy invalide après ajout : inchangée."; haproxy -c -f "$HAP_CFG" 2>&1 | tail -3
    fi
else
    ok "HAProxy absent"
fi

# -----------------------------------------------------------------------------
info "5/6 Nginx interne (TLS direct sur 443) : /vless /trojan /vmess /ss -> Xray"
if [[ -f $NGX_CFG ]]; then
    backup "$NGX_CFG"
    added=$(python3 - "$NGX_CFG" <<'PYEOF'
import sys
p = sys.argv[1]
s = open(p).read()
routes = [('vless', 10001), ('trojan', 10002), ('vmess', 10003), ('ss', 10004)]
tpl = ('    location /%s {\n'
       '        proxy_pass http://127.0.0.1:%d;\n'
       '        proxy_http_version 1.1;\n'
       '        proxy_set_header Upgrade $http_upgrade;\n'
       '        proxy_set_header Connection "upgrade";\n'
       '        proxy_set_header Host $host;\n'
       '        proxy_read_timeout 1d;\n'
       '        proxy_buffering off;\n'
       '    }\n')
block = ''.join(tpl % (n, port) for n, port in routes if ('location /%s {' % n) not in s)
i = s.find('    location / {')
if block and i >= 0:
    head = '' if 'sen-v2ray' in s else '    # sen-v2ray: V2Ray WebSocket\n'
    s = s[:i] + head + block + '\n' + s[i:]
    open(p, 'w').write(s)
    print(block.count('location /'))
else:
    print(0)
PYEOF
)
    if [[ "${added:-0}" == "0" ]]; then
        ok "Nginx déjà configuré (ou sans bloc location /)"
    elif nginx -t >/dev/null 2>&1; then
        systemctl reload nginx && ok "Nginx : $added chemin(s) ajouté(s), rechargé"
    else
        cp -a "$BACKUP_DIR/$(basename "$NGX_CFG")" "$NGX_CFG"
        warn "nginx -t a échoué : configuration Nginx restaurée (le port 80 / CloudFront fonctionne quand même)"
    fi
else
    ok "Nginx absent"
fi

# -----------------------------------------------------------------------------
info "6/6 Panel web (comptage du trafic V2Ray toutes les 30 s)"
systemctl restart novaxpanel 2>/dev/null || systemctl restart senpanel 2>/dev/null || true
sleep 2
echo
status
echo
ok "V2Ray prêt (VLESS, Trojan, VMess, Shadowsocks). Surfeo : crée un profil de type V2Ray dans Profils."
