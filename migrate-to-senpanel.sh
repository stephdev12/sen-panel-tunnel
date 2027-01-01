#!/usr/bin/env bash
# Ancien nom de surfeo-migrate.sh, gardé pour les serveurs déjà installés.
d="$(cd "$(dirname "${BASH_SOURCE[0]:-.}")" 2>/dev/null && pwd)"
[[ -f "$d/surfeo-migrate.sh" ]] && exec bash "$d/surfeo-migrate.sh" "$@"
curl -fsSL "https://raw.githubusercontent.com/stephdev12/sen-panel-tunnel/main/surfeo-migrate.sh" | bash -s -- "$@"
