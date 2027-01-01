#!/bin/bash
# Message affiché à la connexion SSH de l'administrateur.
mkdir -p /etc/update-motd.d
cat > /etc/update-motd.d/99-surfeo <<'MOTD'
#!/bin/bash
echo
echo -e "  \033[1mSurfeo\033[0m, panel de gestion"
echo -e "  \033[1mmenu\033[0m     protocoles et comptes de ce serveur"
[[ -x /usr/local/bin/surfeo ]] && echo -e "  \033[1msurfeo\033[0m   état, mise à jour et réglages du panel"
echo
MOTD
chmod 755 /etc/update-motd.d/99-surfeo
rm -f /etc/update-motd.d/99-nostra-banner
# Les messages d'Ubuntu sont masqués pour ne garder que celui-ci
find /etc/update-motd.d/ -type f ! -name '99-surfeo' -exec chmod -x {} + 2>/dev/null
: > /etc/motd
: > /etc/issue
