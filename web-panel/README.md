# Surfeo, panel web

Node.js 18 ou plus, Express, EJS et SQLite. Le panel tourne en root : il crée les comptes du serveur.

## Installer

```bash
cd /opt/nova-x-tunnel/web-panel
sudo bash deploy/ubuntu24-install.sh     # Nginx sur le port 2045 et certificat automatique
sudo bash deploy/install.sh              # autres choix : port, Node sans Nginx, Cloudflare
```

Les ports 80 et 443 restent libres pour les connexions des clients.

## Commande `surfeo`

`surfeo` ouvre un menu. On peut aussi aller droit au but :

```bash
surfeo etat            # adresse et services
surfeo mise-a-jour
surfeo sauvegarde      # dans /root/surfeo-backups
surfeo restauration
surfeo admin-mdp       # nouveau mot de passe admin
surfeo domaine         # aussi : port, certificat, chemin, secret, journal, desinstaller
```

L'ancien nom, `novaxpanel`, marche toujours.

## Organisation

```text
server.js        démarrage, sessions, en-têtes de sécurité
config.js        chemins partagés avec le terminal
routes/          admin, revendeur, page client, API des esclaves et de l'appli
lib/             règles : clients, comptes Surfeo, quotas, pauses, types, connexions
cron/            surveillance des dates et des quotas
views/  public/  écrans, styles, scripts et icônes (Lucide)
deploy/          installation et commande « surfeo »
```

## Sécurité

- Mots de passe de 8 caractères au moins, chiffrés avec bcrypt. Changer un mot de passe ferme les
  autres sessions de ce compte.
- Cookies `httpOnly`, `sameSite`, et `secure` derrière HTTPS. Les formulaires envoyés depuis un
  autre site sont refusés.
- Essais de connexion limités. Secrets tirés au sort, jamais de valeur connue d'avance.
- `.env`, la base et les clés ne sont lisibles que par root.
- ZiVPN ne mesure pas le trafic par compte : son quota est une réserve, pas une mesure.
