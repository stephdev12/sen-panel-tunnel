#!/usr/bin/env bash
# Ancien nom de surfeo-fix.sh, gardé pour les serveurs déjà installés.
d="$(cd "$(dirname "${BASH_SOURCE[0]:-.}")" 2>/dev/null && pwd)"
[[ -f "$d/surfeo-fix.sh" ]] && exec bash "$d/surfeo-fix.sh" "$@"
curl -fsSL "https://raw.githubusercontent.com/stephdev12/sen-panel-tunnel/main/surfeo-fix.sh" | bash -s -- "$@"
