#!/usr/bin/env bash
# update.sh - Mise à jour sécurisée du panel sans perte de données
set -e

if [[ $EUID -ne 0 ]]; then
   echo "Erreur : ce script doit être exécuté en root (sudo bash $0)"
   exit 1
fi

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT_DIR="$(dirname "$SCRIPT_DIR")"

echo "=========================================================="
echo " [1/4] Sauvegarde des données (SQLite & .env)..."
echo "=========================================================="
BACKUP_DIR="/root/senpanel_backup_$(date +%Y%m%d_%H%M%S)"
mkdir -p "$BACKUP_DIR"
if [ -f "$SCRIPT_DIR/db/panel.sqlite3" ]; then
  cp -p "$SCRIPT_DIR/db/panel.sqlite3" "$BACKUP_DIR/"
  echo "[OK] Base SQLite sauvegardée dans $BACKUP_DIR/panel.sqlite3"
fi
if [ -f "$SCRIPT_DIR/.env" ]; then
  cp -p "$SCRIPT_DIR/.env" "$BACKUP_DIR/"
  echo "[OK] Fichier .env sauvegardé dans $BACKUP_DIR/.env"
fi

echo "=========================================================="
echo " [2/4] Récupération du nouveau code..."
echo "=========================================================="
cd "$ROOT_DIR"
git fetch origin main || git fetch origin master
git reset --hard origin/main 2>/dev/null || git reset --hard origin/master

echo "=========================================================="
echo " [3/4] Vérification des modules Node.js..."
echo "=========================================================="
cd "$SCRIPT_DIR"
npm install --omit=dev --silent 2>/dev/null || npm install --omit=dev

# Mise à jour du panel terminal & synchronisation limiter/keepalive/proxy
if [ -f "$ROOT_DIR/terminal-panel/menu.sh" ] && [ -x /usr/local/bin/menu ]; then
  cp "$ROOT_DIR/terminal-panel/menu.sh" /usr/local/bin/menu
  chmod +x /usr/local/bin/menu
  /usr/local/bin/menu --exec sync_runtime_components_if_needed >/dev/null 2>&1 || true
  echo "[OK] Composants runtime (limiter/keepalive/proxy) synchronisés"
fi

# Accélération du trafic : proxy natif senproxy (idempotent, sans coupure des clients)
if [ -f "$ROOT_DIR/sen-turbo.sh" ]; then
  bash "$ROOT_DIR/sen-turbo.sh" >/dev/null 2>&1 && echo "[OK] sen-turbo appliqué (senproxy natif)" || echo "[INFO] sen-turbo : voir 'bash $ROOT_DIR/sen-turbo.sh --status'"
fi

# Mise à jour de la commande CLI novaxpanel
if [ -f "$SCRIPT_DIR/deploy/novaxpanel-cli.sh" ]; then
  sed -e "s|__PROJECT_DIR__|$SCRIPT_DIR|g" "$SCRIPT_DIR/deploy/novaxpanel-cli.sh" > /usr/local/bin/novaxpanel
  chmod +x /usr/local/bin/novaxpanel
  echo "[OK] Commande 'novaxpanel' mise à jour dans /usr/local/bin/novaxpanel"
fi

echo "=========================================================="
echo " [4/4] Redémarrage du service..."
echo "=========================================================="
if systemctl is-active --quiet senpanel; then
  systemctl restart senpanel
  echo "[OK] Service senpanel redémarré avec succès."
elif systemctl is-active --quiet novaxpanel; then
  systemctl restart novaxpanel
  echo "[OK] Service novaxpanel redémarré avec succès."
else
  systemctl restart senpanel 2>/dev/null || systemctl restart novaxpanel 2>/dev/null || true
  echo "[INFO] Commande de redémarrage envoyée."
fi

# Agent of the "Serveur principal" node (the panel writes /etc/novaxtunnel/agent.conf at boot)
for i in $(seq 1 15); do [ -f /etc/novaxtunnel/agent.conf ] && break; sleep 1; done
if [ -f /etc/novaxtunnel/agent.conf ] && [ -f "$ROOT_DIR/agent/sen-agent.py" ]; then
  install -m 755 "$ROOT_DIR/agent/sen-agent.py" /usr/local/bin/sen-agent
  cat > /etc/systemd/system/sen-agent.service <<'UNIT'
[Unit]
Description=SEN PANEL agent (synchronisation avec le panel maître)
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
  systemctl enable sen-agent >/dev/null 2>&1
  systemctl restart sen-agent
  echo "[OK] Agent du serveur principal actif (sen-agent)"
fi

echo
echo "=========================================================="
echo " [TERMINÉ] Le panel est à jour avec la nouvelle interface !"
echo "=========================================================="
