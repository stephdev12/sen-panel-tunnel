# sen-relay : relais VLESS-WebSocket sur Google Cloud Run

Le client (Surfeo, V2Box…) se connecte à un domaine Google avec l'en-tête Host du service Cloud
Run. Le relais transmet la connexion WebSocket au serveur Xray qui correspond au chemin
(`/s3/vless` → `wss://panel.nexcliq.online/vless`…).

Le relais ne décode pas les messages WebSocket. Il refait la poignée de main vers le serveur avec
la clé du client, puis copie les octets bruts dans les deux sens. Il n'a aucune dépendance npm.

## Déployer avec l'image Docker Hub (console Cloud Run, sans ligne de commande)

L'image est construite par GitHub Actions (`.github/workflows/relay-image.yml`) à chaque
modification de ce dossier. Elle est publiée sur `docker.io/<utilisateur>/sen-relay:latest`.

Dans la console Google Cloud, ouvre Cloud Run, puis « Déployer un conteneur » :

1. URL de l'image : `docker.io/<utilisateur>/sen-relay:latest`
2. Authentification : « Autoriser les appels non authentifiés »
3. Facturation : « Basée sur les requêtes »
4. Onglet Conteneur :
   - port `8080`
   - processeur 1, mémoire 512 Mio
   - délai avant expiration des requêtes `3600` s
   - requêtes simultanées par instance `1000`
5. Coche « Amélioration du processeur au démarrage » (startup CPU boost).
6. Choisis l'environnement d'exécution « Deuxième génération ».
7. Coche « Affinité de session ».
8. Variables (facultatif) :
   - `WORKERS` = nombre de processeurs ;
   - `ROUTES` = JSON des routes, pour remplacer celles de l'image.

Pour mettre à jour le relais, Cloud Run, « Modifier et déployer une nouvelle révision », puis
déployer. L'image `latest` est retéléchargée.

## Déployer (Google Cloud Shell)

```bash
git clone https://github.com/stephdev12/sen-panel-tunnel.git
cd sen-panel-tunnel/cloudrun-relay
gcloud config set project <ID_DU_PROJET>
bash deploy.sh
```

Le script active les API nécessaires et construit l'image avec Cloud Build (`--source .`). Il
déploie ensuite le service et affiche son adresse `https://sen-relay-xxxx.a.run.app`.

Pour mettre à jour le relais, relance `git pull && bash deploy.sh`.

Options (variables) :

```bash
REGION=europe-west1 CPU=2 MIN_INSTANCES=1 bash deploy.sh
ROUTES='{"/s3/vless":{"target":"wss://panel.nexcliq.online/vless"}}' bash deploy.sh
```

- `REGION` : la région proche des serveurs Xray (défaut `europe-west3`, Francfort).
- `CPU` : 1, 2 ou 4 vCPU par instance. Le script lance autant de processus Node (`WORKERS`).
- `MIN_INSTANCES=1` : supprime les démarrages à froid. L'instance reste facturée même sans trafic.
- `ROUTES` : remplace les routes écrites dans `server.js`. Ajoute `"pin": "AA:BB:…"` (empreinte
  SHA-256) pour un serveur au certificat auto-signé.

## Réglages Cloud Run choisis pour le débit

| Réglage | Pourquoi |
|---|---|
| `--concurrency 1000` | une connexion WebSocket compte comme une requête : 1000 par instance au lieu de 80, donc moins d'instances et moins de « Rate exceeded » |
| `--timeout 3600` | une connexion dure jusqu'à 60 min (maximum de Cloud Run), puis le client se reconnecte |
| `--execution-environment gen2` | réseau plus rapide |
| `--cpu-boost` | démarrage à froid plus court |
| `--session-affinity` | un client retombe sur la même instance |

## Profil V2Ray (panel ou Surfeo)

- Adresse : un domaine Google (ex. `firebaseremoteconfig.googleapis.com`), port 443, TLS
- Host : `sen-relay-xxxx.a.run.app` (affiché à la fin du déploiement)
- Chemin : `/s3/vless` (ou `/vless`, `/s1/vless`…)
- SNI : le domaine Google, ou un SNI appât avec « Accepter tout certificat »

## Vérifier

```bash
curl -s https://sen-relay-xxxx.a.run.app/healthz    # "ok <connexions actives>"
gcloud run services logs read sen-relay --region europe-west3 --limit 50
```

`LOG_LEVEL=debug` écrit une ligne par connexion (à éviter en production).
