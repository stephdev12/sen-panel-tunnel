#!/usr/bin/env bash
# =============================================================================
# deploy.sh - Construit et déploie sen-relay sur Google Cloud Run.
#
# Depuis Google Cloud Shell (gcloud déjà connecté), dans ce dossier :
#   bash deploy.sh
#
# Variables possibles :
#   PROJECT        projet Google Cloud (défaut : projet actif de gcloud)
#   SERVICE        nom du service (défaut : sen-relay)
#   REGION         région (défaut : europe-west3 = Francfort, près des serveurs Contabo)
#   CPU            vCPU par instance : 1, 2 ou 4 (défaut : 1)
#   MEMORY         mémoire (défaut : 512Mi)
#   MIN_INSTANCES  instances gardées allumées (défaut : 0 ; 1 = jamais de démarrage à froid, payant)
#   MAX_INSTANCES  instances au maximum (défaut : 20)
#   ROUTES         JSON des routes (défaut : celles de server.js)
#     ex : ROUTES='{"/s3/vless":{"target":"wss://panel.nexcliq.online/vless"}}' bash deploy.sh
# =============================================================================
set -euo pipefail
cd "$(dirname "$0")"

PROJECT="${PROJECT:-$(gcloud config get-value project 2>/dev/null)}"
SERVICE="${SERVICE:-sen-relay}"
REGION="${REGION:-europe-west3}"
CPU="${CPU:-1}"
MEMORY="${MEMORY:-512Mi}"
MIN_INSTANCES="${MIN_INSTANCES:-0}"
MAX_INSTANCES="${MAX_INSTANCES:-20}"

[[ -n "$PROJECT" ]] || { echo "Aucun projet : gcloud config set project <ID> ou PROJECT=<ID> bash deploy.sh"; exit 1; }
echo "==> Projet $PROJECT | service $SERVICE | région $REGION | $CPU vCPU, $MEMORY"

gcloud services enable run.googleapis.com cloudbuild.googleapis.com artifactregistry.googleapis.com --project "$PROJECT" >/dev/null

ENV_VARS="WORKERS=$CPU"
EXTRA=()
if [[ -n "${ROUTES:-}" ]]; then
  # séparateur ^@^ : le JSON contient des virgules
  EXTRA+=(--set-env-vars "^@^WORKERS=$CPU@ROUTES=$ROUTES")
else
  EXTRA+=(--set-env-vars "$ENV_VARS")
fi

# Réglages pour le débit :
#  --concurrency 1000      une instance accepte 1000 connexions (une connexion WebSocket = une requête) :
#                          beaucoup moins d'instances et de démarrages, pas de "Rate exceeded"
#  --timeout 3600          une connexion WebSocket dure jusqu'à 60 min (maximum Cloud Run), puis le client se reconnecte
#  --execution-environment gen2   réseau plus rapide que gen1
#  --cpu-boost             CPU supplémentaire au démarrage (démarrage à froid plus court)
#  --session-affinity      un même client retombe sur la même instance
gcloud run deploy "$SERVICE" \
  --project "$PROJECT" \
  --region "$REGION" \
  --source . \
  --allow-unauthenticated \
  --port 8080 \
  --cpu "$CPU" \
  --memory "$MEMORY" \
  --concurrency 1000 \
  --timeout 3600 \
  --min-instances "$MIN_INSTANCES" \
  --max-instances "$MAX_INSTANCES" \
  --execution-environment gen2 \
  --cpu-boost \
  --session-affinity \
  "${EXTRA[@]}"

URL="$(gcloud run services describe "$SERVICE" --project "$PROJECT" --region "$REGION" --format 'value(status.url)')"
HOST="${URL#https://}"
echo
echo "==> Relais déployé : $URL"
echo "    Test : curl -s $URL/healthz"
echo "    Profil V2Ray Surfeo / panel :"
echo "      Host (en-tête) : $HOST"
echo "      Chemin         : /s3/vless (ou /vless, /s1/vless ...)"
echo "      Adresse / SNI  : un domaine Google (ex. firebaseremoteconfig.googleapis.com) ou ton SNI appât"
