// Telemetria anônima do Yugimmo: só contadores agregados por dia
// (eventos de conexão/partida e cartas jogadas). Nenhum dado pessoal,
// nenhum ID de jogador. POST {ev:{evento:qtd}, cards:{nome:qtd}}
// GET devolve os últimos 14 dias agregados.
import { getStore } from "@netlify/blobs";

const EV_RE = /^[a-z_]{3,32}$/;
const json = (o, s = 200, extra = {}) =>
  new Response(JSON.stringify(o), {
    status: s,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store", ...extra },
  });
const dayKey = (d) => "stats/" + d.toISOString().slice(0, 10);
const sha256 = async (s) => {
  const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s));
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, "0")).join("");
};

export const createHandler = (storeFn) => async (req, context) => {
  const store = storeFn({ name: "telemetry", consistency: "strong" });
  const now = Date.now();

  if (req.method === "GET") {
    const days = {};
    for (let i = 0; i < 14; i++) {
      const d = new Date(now - i * 86400000);
      const rec = await store.get(dayKey(d), { type: "json" }).catch(() => null);
      if (rec) days[dayKey(d).slice(6)] = rec;
    }
    return json({ days });
  }
  if (req.method !== "POST") return json({ error: "método" }, 405);

  // rate limit por IP (o cliente manda em lote a cada ~30 s)
  const ipKey = "rl/" + (await sha256(context?.ip || "sem-ip"));
  const ip = (await store.get(ipKey, { type: "json" }).catch(() => null)) || {};
  ip.tok = Math.min(120, (ip.tok ?? 120) + Math.max(0, now - (ip.tokT ?? now)) / 5000);
  ip.tokT = now;
  if (ip.tok < 1) return json({ error: "devagar" }, 429, { "Retry-After": "30" });
  ip.tok -= 1;
  store.setJSON(ipKey, ip).catch(() => {});

  const raw = await req.text();
  if (raw.length > 20000) return json({ error: "grande demais" }, 413);
  let b;
  try { b = JSON.parse(raw); } catch { return json({ error: "json" }, 400); }

  const key = dayKey(new Date(now));
  const rec = (await store.get(key, { type: "json" }).catch(() => null)) || { ev: {}, cards: {} };
  let total = 0;
  for (const [k, v] of Object.entries(b.ev || {})) {
    if (!EV_RE.test(k) || !Number.isInteger(v) || v < 1 || v > 1000) continue;
    rec.ev[k] = (rec.ev[k] || 0) + v;
    total += v;
  }
  let cardKinds = 0;
  for (const [k, v] of Object.entries(b.cards || {})) {
    if (typeof k !== "string" || k.length > 60 || !Number.isInteger(v) || v < 1 || v > 1000) continue;
    if (!(k in rec.cards) && Object.keys(rec.cards).length >= 800) continue;
    rec.cards[k] = (rec.cards[k] || 0) + v;
    if (++cardKinds > 200) break;
  }
  if (!total && !cardKinds) return json({ error: "vazio" }, 400);
  await store.setJSON(key, rec);
  return json({ ok: true });
};

export default createHandler(getStore);
