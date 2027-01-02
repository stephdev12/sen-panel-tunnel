<p align="center"><img src="web-panel/public/img/logo.png" width="88" alt="Surfeo"></p>

<h1 align="center">Surfeo</h1>

<p align="center">Panel de gestion pour vos serveurs, vos revendeurs et vos clients.</p>

Un serveur **maître** porte le panel web. Les serveurs **esclaves** font passer les connexions
et se règlent tout seuls d'après le maître.

## Mettre à jour

La même commande sur le maître, puis sur chaque esclave. Elle reconnaît le serveur, sauvegarde
les données et revient à l'ancienne version si le panel ne redémarre pas.

```bash
curl -fsSL https://raw.githubusercontent.com/stephdev12/sen-panel-tunnel/main/surfeo-update.sh | sudo bash
```

Les esclaves vérifient aussi chaque nuit, vers 4 h, s'il y a une nouvelle version.

## Installer

**Le maître**, sur un serveur Ubuntu 22 ou 24 neuf :

```bash
curl -fsSL https://raw.githubusercontent.com/stephdev12/sen-panel-tunnel/main/bootstrap.sh | sudo bash
```

**Un esclave** : dans le panel, ouvrez Serveurs, puis Ajouter un serveur. Copiez la commande
affichée et collez-la sur le nouveau serveur.

## Au quotidien

| Commande | Rôle |
|---|---|
| `surfeo` | État, mise à jour, sauvegarde, mot de passe admin, domaine et certificat |
| `menu` | Protocoles et comptes du serveur, dans le terminal |
| `sudo bash /opt/nova-x-tunnel/sen-diag.sh` | Diagnostic de vitesse |
| `sudo bash /opt/nova-x-tunnel/sen-master-move.sh` | Changer de serveur maître sans rien perdre |
| `curl -fsSL https://raw.githubusercontent.com/stephdev12/sen-panel-tunnel/main/sen-udpgw.sh \| sudo bash -s -- install --instances $(nproc)` | Une instance badvpn par cœur (appels, jeux, DNS). Détail : `sudo sen-udpgw status` |

**Retirer un serveur** : Serveurs, puis le serveur, puis Supprimer. Le panel propose d'abord de tout
passer sur un autre serveur : revendeurs, sous-admins, clients SSH et V2Ray, comptes Surfeo. Ses types
et ses connexions sont supprimés avec lui.

## Qui fait quoi

| Espace | Ce qu'on y fait |
|---|---|
| Admin | Serveurs, connexions, revendeurs, vue d'ensemble |
| Sous-admin | Ses clients et ses propres revendeurs |
| Revendeur | Ses clients, les comptes de l'appli Surfeo et les demandes reçues |
| Client | Une page de suivi : données restantes, date de fin, appareils connectés |

## Comptage

- **Données** : chaque esclave mesure les sessions toutes les 5 secondes et envoie ses relevés
  toutes les 30 secondes. Un relevé porte un numéro : même renvoyé, il n'est compté qu'une fois.
  Si le maître est injoignable, les relevés attendent.
- **Appareils** : sessions SSH ouvertes, ou adresses différentes pour V2Ray.
- **Quota vide ou 0** : illimité.
- **Offre d'un revendeur** : chaque type de compte et chaque connexion Surfeo a ses Go, son nombre de
  places ou de comptes et sa date de fin. Une ligne épuisée ou terminée met en pause ses clients, pas
  les autres. En SSH, un client prend une place par appareil. Un nouveau type ou une nouvelle connexion
  n'est vendu qu'après avoir été donné au revendeur, dans ses réglages.
- **Anciens revendeurs** : ils gardent leurs quotas communs tant que l'admin n'allume pas « Un quota par
  type » ou « Un quota par connexion Surfeo » dans leurs réglages. Les nouveaux compteurs partent alors
  de zéro.

## Fichiers NPV Tunnel

Connexions, puis NPV Tunnel : ajoutez une ou plusieurs clés API, chacune avec son nombre de fichiers
(50 par jour pour une clé gratuite). La première qui a de la place sert ; pleine, elle laisse la
suivante travailler et repart à zéro 24 h après. Une clé refusée est mise de côté et signalée à
l'accueil de l'admin.

## Dossiers

Les chemins et les noms de services d'origine (`/opt/nova-x-tunnel`, `/etc/novaxtunnel`,
`novaxpanel`) sont gardés : les serveurs déjà installés en dépendent.

```text
web-panel/        panel web (Node.js, Express, EJS, SQLite)
terminal-panel/   commande « menu »
agent/            agent des esclaves
proxy/            proxy WebSocket (Go)
surfeo-update.sh  mise à jour, maître et esclaves
sen-node.sh       installation d'un esclave
```
