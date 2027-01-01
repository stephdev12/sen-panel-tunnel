#!/usr/bin/env bash
# Ancien nom de surfeo-update.sh, gardé pour les serveurs déjà installés.
d="$(cd "$(dirname "${BASH_SOURCE[0]:-.}")" 2>/dev/null && pwd)"
[[ -f "$d/surfeo-update.sh" ]] && exec bash "$d/surfeo-update.sh" "$@"
curl -fsSL "https://raw.githubusercontent.com/stephdev12/sen-panel-tunnel/main/surfeo-update.sh" | bash -s -- "$@"
