// Service worker do Yugimmo.
// - Pagina/manifest: network-first com fallback pro cache (abre offline
//   depois da 1a visita e nunca prende o jogador em HTML velho).
// - Assets: cache-first num cache ESTAVEL (yugimmo-assets-v1) que NAO e
//   apagado quando o shell troca de versao — atualizar o jogo nao joga
//   fora as artes baixadas. Arte de nome fixo substituida: subir a versao
//   do sig na tela de baixar cartas, que ela busca com cache:'reload' e
//   este SW fura o cache nessa busca, atualizando a copia guardada.
const SHELL = "yugimmo-shell-v3";
const ASSETS = "yugimmo-assets-v1";
const PRECACHE = ["/", "/manifest.webmanifest", "/css/master-duel.css"];
const PRECACHE_ASSETS = ["/assets/peerjs-1.5.4.min.js", "/assets/icon-192.png", "/assets/icon-512.png"];

self.addEventListener("install", (e) =>
  e.waitUntil(
    Promise.all([
      caches.open(SHELL).then((c) => Promise.allSettled(PRECACHE.map((u) => c.add(u)))),
      caches.open(ASSETS).then((c) => Promise.allSettled(PRECACHE_ASSETS.map((u) => c.add(u)))),
    ]).then(() => self.skipWaiting())
  )
);

self.addEventListener("activate", (e) =>
  e.waitUntil(
    (async () => {
      // migra artes de caches antigos (yugimmo-v2 etc.) pro cache estavel
      // antes de apagar, pra update nao deixar o jogador sem arte offline
      const ks = await caches.keys();
      const assets = await caches.open(ASSETS);
      for (const k of ks) {
        if (k === SHELL || k === ASSETS) continue;
        try {
          const old = await caches.open(k);
          for (const req of await old.keys()) {
            const u = new URL(req.url);
            if (u.origin === location.origin && u.pathname.startsWith("/assets/") &&
                !(await assets.match(req))) {
              const res = await old.match(req);
              if (res) await assets.put(req, res);
            }
          }
        } catch (err) {}
        await caches.delete(k);
      }
      await self.clients.claim();
    })()
  )
);

self.addEventListener("fetch", (e) => {
  const url = new URL(e.request.url);
  if (e.request.method !== "GET" || url.origin !== location.origin) return;
  if (url.pathname.startsWith("/.netlify/")) return; // ranking/nuvem sempre na rede
  if (url.pathname === "/sw.js") return; // o proprio SW nunca vem do cache

  if (url.pathname.startsWith("/assets/")) {
    const refresh = ["reload", "no-store", "no-cache"].includes(e.request.cache);
    e.respondWith(
      (async () => {
        const cache = await caches.open(ASSETS);
        const hit = await cache.match(e.request);
        // Range de audio: responder 200 inteiro quebra o seek do player
        // (a troca de fase sincronizada depende dele). Serve a fatia 206
        // a partir da copia inteira guardada/baixada.
        const ranged = async (full) => {
          const range = e.request.headers.get("range");
          if (!range) return full;
          const m = /^bytes=(\d*)-(\d*)$/.exec(range.trim());
          if (!m) return full;
          const buf = await full.arrayBuffer();
          let a = m[1] === "" ? Math.max(0, buf.byteLength - Number(m[2] || 0)) : Number(m[1]);
          let b = m[1] === "" || m[2] === "" ? buf.byteLength - 1 : Math.min(Number(m[2]), buf.byteLength - 1);
          if (!(a <= b) || a >= buf.byteLength)
            return new Response(null, { status: 416, headers: { "Content-Range": "bytes */" + buf.byteLength } });
          return new Response(buf.slice(a, b + 1), {
            status: 206,
            headers: {
              "Content-Type": full.headers.get("Content-Type") || "application/octet-stream",
              "Content-Range": "bytes " + a + "-" + b + "/" + buf.byteLength,
              "Content-Length": String(b - a + 1),
              "Accept-Ranges": "bytes",
            },
          });
        };
        if (hit && !refresh) return ranged(hit);
        try {
          // cache miss/refresh busca na rede de verdade: um 404 ou arte
          // velha preso no cache HTTP (immutable) nao pode vetar o retry
          const req = new Request(url.href, { credentials: "same-origin", cache: "reload" });
          const res = await fetch(req);
          if (res.status === 200) {
            const copy = res.clone();
            cache.put(url.href, copy).catch(() => {});
            return ranged(res);
          }
          return res;
        } catch (err) {
          if (hit) return ranged(hit);
          throw err;
        }
      })()
    );
    return;
  }

  // pagina e manifest: rede primeiro, cache de reserva
  e.respondWith(
    fetch(e.request)
      .then((res) => {
        if (res.ok && (url.pathname === "/" || url.pathname === "/manifest.webmanifest") && !url.search) {
          const copy = res.clone();
          caches.open(SHELL).then((c) => c.put(url.pathname, copy)).catch(() => {});
        }
        return res;
      })
      .catch(async () =>
        (await caches.match(e.request)) || (await caches.match("/")) ||
        new Response("offline", { status: 503 }))
  );
});
