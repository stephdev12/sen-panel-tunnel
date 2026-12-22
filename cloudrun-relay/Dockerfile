# sen-relay : relais VLESS-WebSocket pour Google Cloud Run.
# Aucune dépendance npm : image minuscule, démarrage à froid rapide.
FROM node:24-alpine
ENV NODE_ENV=production
WORKDIR /app
COPY package.json server.js ./
USER node
EXPOSE 8080
# node directement (pas npm) : reçoit SIGTERM de Cloud Run
CMD ["node", "server.js"]
