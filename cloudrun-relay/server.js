// Relais VLESS-WebSocket pour Google Cloud Run (sen-relay).
//
// Différence avec l'ancienne version (bibliothèque "ws") : le relais ne décode plus les messages
// WebSocket. Il refait seulement la poignée de main HTTP vers le serveur avec la clé du client,
// renvoie la réponse 101 du serveur, puis copie les octets bruts dans les deux sens
// (stream.pipe : contrôle de débit natif, aucun démasquage / remasquage ni copie de message).
// Beaucoup moins de CPU par Mo, donc plus de débit par instance et moins de latence.
//
// Variables :
//   PORT          fourni par Cloud Run (8080 par défaut)
//   ROUTES        JSON { "/chemin": { "target": "wss://serveur/vless", "pin": "AA:BB:..." } }
//   ROUTES_FILE   fichier JSON au même format (prioritaire sur ROUTES) - utilisé sur un VPS
//   HOST          adresse d'écoute (défaut 0.0.0.0 ; 127.0.0.1 sur un VPS derrière HAProxy)
//   WORKERS       processus Node (défaut 1 ; mettre le nombre de vCPU Cloud Run)
//   LOG_LEVEL     "info" (défaut) ou "debug" (une ligne par connexion)
import http from "node:http";
import net from "node:net";
import tls from "node:tls";
import cluster from "node:cluster";
import fs from "node:fs";

const PORT = Number(process.env.PORT) || 8080;
const HOST = process.env.HOST || "0.0.0.0";
const WORKERS = Math.max(1, Number(process.env.WORKERS) || 1);
const DEBUG = process.env.LOG_LEVEL === "debug";
const HANDSHAKE_TIMEOUT = 10_000;
const MAX_HEAD = 16 * 1024;

// ---- Chemin public du relais -> serveur cible. Certificats Let's Encrypt : vérification
// normale. "pin" (empreinte SHA-256) seulement pour un serveur au certificat auto-signé.
const DEFAULT_ROUTES = {
  "/vless": { target: "wss://dash.surflab.space/vless" },         // maître (vmi3814624)
  "/s1/vless": { target: "wss://lab.surflab.space/vless" },       // vmi3801040
  "/s2/vless": { target: "wss://sen.surflab.space/vless" },       // vps127257
  "/s3/vless": { target: "wss://panel.nexcliq.online/vless" },    // vmi3783345
  "/s4/vless": { target: "wss://panel.senstudio.space/vless" },   // vmi3768010
  "/s5/vless": { target: "wss://pan.migueldomaine.fun/vless" },   // vmi3836111 (une fois Xray installé)
};

function loadRoutes() {
  let raw = DEFAULT_ROUTES;
  if (process.env.ROUTES_FILE) {
    try { raw = JSON.parse(fs.readFileSync(process.env.ROUTES_FILE, "utf8")); } catch (e) {
      console.error(`ROUTES_FILE illisible (${e.message}) : routes par défaut utilisées`);
    }
  } else if (process.env.ROUTES) {
    try { raw = JSON.parse(process.env.ROUTES); } catch (e) {
      console.error(`ROUTES illisible (${e.message}) : routes par défaut utilisées`);
    }
  }
  return Object.entries(raw).map(([path, r]) => {
    const url = new URL(r.target);
    const secure = url.protocol === "wss:" || url.protocol === "https:";
    return {
      path: path.replace(/\/+$/, "") || "/",
      target: r.target,
      host: url.hostname,
      port: Number(url.port) || (secure ? 443 : 80),
      secure,
      // Host envoyé au serveur (avec le port s'il n'est pas standard)
      hostHeader: url.port ? `${url.hostname}:${url.port}` : url.hostname,
      upstreamPath: (url.pathname || "/") + (url.search || ""),
      pin: String(r.pin || "").replace(/[^0-9a-fA-F]/g, "").toUpperCase(),
    };
  }).sort((a, b) => b.path.length - a.path.length);
}

const routes = loadRoutes();

function routeFor(url) {
  const p = (url || "").split("?")[0];
  return routes.find((r) => p === r.path || p.startsWith(r.path + "/"));
}

function logRoutes(workers) {
  console.log(`sen-relay : ${HOST}:${PORT} | ${workers} processus`);
  for (const r of routes) console.log(`  ${r.path} -> ${r.target}${r.pin ? " (certificat épinglé)" : ""}`);
}

// ---- Un processus par vCPU (WORKERS) ----
if (cluster.isPrimary && WORKERS > 1) {
  logRoutes(WORKERS);
  for (let i = 0; i < WORKERS; i++) cluster.fork();
  let stopping = false;
  process.on("SIGTERM", () => { stopping = true; for (const w of Object.values(cluster.workers)) w.kill("SIGTERM"); });
  cluster.on("exit", (w, code) => {
    if (stopping) return;
    console.warn(`processus ${w.process.pid} arrêté (${code}), redémarrage`);
    setTimeout(() => cluster.fork(), 500);
  });
} else {
  startWorker();
}

function startWorker() {
  let active = 0;

  // En-têtes du client repris vers le serveur (le reste est remplacé ou propre à Google)
  const FORWARD = new Set([
    "upgrade", "sec-websocket-key", "sec-websocket-version", "sec-websocket-protocol",
    "sec-websocket-extensions", "user-agent", "origin", "pragma", "cache-control",
  ]);

  const server = http.createServer((req, res) => {
    res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" });
    res.end(req.url === "/healthz" ? `ok ${active}\n` : "OK\n");
  });
  server.keepAliveTimeout = 65_000;   // derrière le front Google : pas de coupure prématurée
  server.headersTimeout = 70_000;
  server.requestTimeout = 0;          // une connexion WebSocket dure tant que Cloud Run la garde

  server.on("upgrade", (req, client, head) => {
    const route = routeFor(req.url);
    if (!route) {
      client.end("HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
      return;
    }
    // vraie IP du client : le serveur la lit pour compter les appareils en ligne
    const clientIp = String(req.headers["x-forwarded-for"] || req.socket.remoteAddress || "").split(",")[0].trim();
    active++;
    let done = false;
    let upstream = null;
    const finish = (why) => {
      if (done) return;
      done = true;
      active--;
      clearTimeout(timer);
      if (why && DEBUG) console.warn(`[${route.path}] ${clientIp} : ${why}`);
      client.destroy();
      if (upstream) upstream.destroy();
    };
    const fail = (status, why) => {
      if (!done && client.writable) client.write(`HTTP/1.1 ${status}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n`);
      if (why) console.warn(`[${route.path}] ${why}`);
      finish();
    };
    const timer = setTimeout(() => fail("504 Gateway Timeout", `serveur ${route.host} trop lent (poignée de main)`), HANDSHAKE_TIMEOUT);

    client.setNoDelay(true);
    client.setKeepAlive(true, 30_000);
    client.on("error", (e) => finish(e.message));
    client.on("close", () => finish());

    // Poignée de main vers le serveur, avec la clé du client : la réponse 101 lui est renvoyée telle quelle
    let request = `GET ${route.upstreamPath} HTTP/1.1\r\nHost: ${route.hostHeader}\r\nConnection: Upgrade\r\n`;
    for (let i = 0; i < req.rawHeaders.length; i += 2) {
      const name = req.rawHeaders[i];
      if (FORWARD.has(name.toLowerCase())) request += `${name}: ${req.rawHeaders[i + 1]}\r\n`;
    }
    if (clientIp) request += `X-Forwarded-For: ${clientIp}\r\n`;
    request += "\r\n";

    const opts = { host: route.host, port: route.port, noDelay: true };
    upstream = route.secure
      ? tls.connect({
          ...opts,
          servername: net.isIP(route.host) ? undefined : route.host,
          ALPNProtocols: ["http/1.1"],
          rejectUnauthorized: !route.pin,   // épinglé : seule l'empreinte compte
        })
      : net.connect(opts);
    upstream.setKeepAlive(true, 30_000);
    upstream.on("error", (e) => fail("502 Bad Gateway", `${route.host} : ${e.message}`));
    upstream.on("close", () => finish());

    upstream.once(route.secure ? "secureConnect" : "connect", () => {
      if (route.pin) {
        const fp = String((upstream.getPeerCertificate() || {}).fingerprint256 || "").replace(/:/g, "");
        if (fp !== route.pin) return fail("502 Bad Gateway", `certificat inattendu pour ${route.host} (${fp})`);
      }
      upstream.write(request);
      if (head && head.length) upstream.write(head);   // début du VLESS déjà envoyé par le client
    });

    // Réponse du serveur : en-tête HTTP, puis tunnel brut
    let buf = Buffer.alloc(0);
    const onData = (chunk) => {
      buf = buf.length ? Buffer.concat([buf, chunk]) : chunk;
      const end = buf.indexOf("\r\n\r\n");
      if (end < 0) {
        if (buf.length > MAX_HEAD) fail("502 Bad Gateway", `réponse trop longue de ${route.host}`);
        return;
      }
      upstream.off("data", onData);
      upstream.pause();
      const headText = buf.subarray(0, end).toString("latin1");
      const status = Number(headText.split(" ", 3)[1]);
      if (status !== 101) {
        if (client.writable) client.end(buf);   // erreur du serveur (403, 404...) renvoyée au client
        console.warn(`[${route.path}] ${route.host} a répondu ${headText.split("\r\n")[0]}`);
        return finish();
      }
      clearTimeout(timer);
      client.write(buf.subarray(0, end + 4));
      const rest = buf.subarray(end + 4);
      if (rest.length) client.write(rest);
      buf = null;
      if (DEBUG) console.log(`[${route.path}] ${clientIp} connecté (${active} actives)`);
      // Tunnel : pipe() gère le contrôle de débit (pause / reprise) dans les deux sens
      upstream.pipe(client);
      client.pipe(upstream);
      upstream.resume();
    };
    upstream.on("data", onData);
  });

  server.on("clientError", (err, socket) => { socket.destroy(); });

  server.listen(PORT, HOST, () => { if (!cluster.isWorker) logRoutes(1); });

  // Cloud Run envoie SIGTERM avant d'arrêter l'instance : plus de nouvelles connexions
  process.on("SIGTERM", () => {
    server.close();
    setTimeout(() => process.exit(0), 8_000).unref();
  });
}
