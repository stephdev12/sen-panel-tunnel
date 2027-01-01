#!/bin/bash
set -e

if [[ $EUID -ne 0 ]]; then
   echo "Error: This script must be run as root."
   exit 1
fi

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

echo "Mise à jour du menu..."
cp "$SCRIPT_DIR/menu.sh" /usr/local/bin/menu
chmod +x /usr/local/bin/menu

/usr/local/bin/menu --exec sync_runtime_components_if_needed >/dev/null 2>&1 || true


echo "✅ Menu à jour. Tapez « menu » pour l'ouvrir."

