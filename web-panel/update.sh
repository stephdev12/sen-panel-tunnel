#!/usr/bin/env bash
# Ancienne commande de mise à jour : tout est maintenant dans surfeo-update.sh (maître et esclaves).
exec bash "$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)/surfeo-update.sh" "$@"
