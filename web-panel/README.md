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

## NPV Tunnel

1. Admin : **Connexions → NPV Tunnel**, coller la clé API (gratuite sur npvtunnel.com/creators).
   Elle est essayée, enregistrée, puis plus jamais affichée.
2. Admin, pour un type V2Ray : allumer **Rempli par le revendeur** si chaque client a son host,
   son chemin ou son UUID. Le reste vient toujours du type.
3. Revendeur : sur la fiche d'un client, **NPV Tunnel**. Il choisit la protection (lien à partager, ou
   fichier bloqué sur son téléphone avec sa clé publique) et, en V2Ray, ce que le client voit (son
   forfait, ou la connexion seule).

- Chaque clé a une limite de fichiers par jour, commune à tous les revendeurs. Un fichier est gardé et
  n'est refait que si la connexion du client a changé.
- V2Ray : le lien `/npv/…` se colle dans NPV avec le bouton +, ou s'ouvre dans un navigateur pour avoir
  le fichier. Collé, il donne la connexion en clair à l'application ; pour la cacher vraiment, bloquer
  le fichier sur le téléphone du client.
- SSH : toujours un fichier, jamais un abonnement. NPV Tunnel refuse le SSH dans un abonnement, donc il
  n'affiche pas le forfait : le message d'ouverture donne la page de suivi.
- L'abonnement (`/sub/…`) demande un panel ouvert par son nom de domaine, en https.
- Le mode SSH de NPV se déduit des lignes du type (port, payload, proxy, SNI). Un type avec plusieurs
  lignes « Payload … » donne une connexion par payload.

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
