// Tabela de Classificação do Yu-Gi-MMO — função da Netlify (Netlify Functions + Netlify Blobs)
// POST /.netlify/functions/ranking  -> registra/atualiza um jogador (ID, nick, rating...)
// GET  /.netlify/functions/ranking?id=XXXXXX -> top 100 por rating + posição do jogador
import { getStore } from "@netlify/blobs";

const ID_RE = /^[A-HJ-NP-Z2-9]{6}$/;
const TTL = 5 * 60 * 1000; // a tabela é recalculada no máximo a cada 5 minutos
const json = (o, s = 200) =>
  new Response(JSON.stringify(o), {
    status: s,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
  });
const num = (v, lo, hi) => {
  v = Math.round(Number(v));
  return Number.isFinite(v) ? Math.min(hi, Math.max(lo, v)) : lo;
};

async function rebuild(store) {
  const { blobs } = await store.list({ prefix: "u/" });
  const all = [];
  for (let i = 0; i < blobs.length; i += 25) {
    const part = await Promise.all(
      blobs.slice(i, i + 25).map((b) => store.get(b.key, { type: "json" }).catch(() => null))
    );
    for (const u of part)
      if (u && u.id) all.push({ id: u.id, n: u.n || "", rt: u.rt, lv: u.lv, av: u.av, w: u.w, l: u.l });
  }
  all.sort((a, b) => b.rt - a.rt || b.w - a.w || (a.id < b.id ? -1 : 1));
  const snap = { t: Date.now(), total: all.length, list: all.slice(0, 100), pos: all.map((u) => u.id) };
  await store.setJSON("snapshot", snap);
  return snap;
}

export default async (req) => {
  const store = getStore({ name: "ranking", consistency: "strong" });

  if (req.method === "POST") {
    let b;
    try {
      b = await req.json();
    } catch {
      return json({ error: "json" }, 400);
    }
    const id = String(b.id || "");
    if (!ID_RE.test(id) || typeof b.k !== "string" || b.k.length < 12 || b.k.length > 64)
      return json({ error: "dados inválidos" }, 400);
    const key = "u/" + id;
    const old = await store.get(key, { type: "json" }).catch(() => null);
    // a chave secreta (gerada no aparelho) impede que outra pessoa sobrescreva o seu ID
    if (old && old.k !== b.k) return json({ error: "id em uso" }, 403);
    await store.setJSON(key, {
      id,
      k: b.k,
      n: String(b.n || "").replace(/[<>&"]/g, "").slice(0, 12),
      rt: num(b.rt, 100, 4000),
      lv: num(b.lv, 0, 999),
      av: num(b.av, 0, 100000),
      w: num(b.w, 0, 1000000),
      l: num(b.l, 0, 1000000),
      t: Date.now(),
    });
    return json({ ok: true });
  }

  if (req.method !== "GET") return json({ error: "método" }, 405);
  const id = new URL(req.url).searchParams.get("id") || "";
  let snap = await store.get("snapshot", { type: "json" }).catch(() => null);
  if (!snap || Date.now() - snap.t > TTL) snap = await rebuild(store);
  const i = snap.pos.indexOf(id);
  return json({ t: snap.t, total: snap.total, list: snap.list, me: i >= 0 ? { pos: i + 1 } : null });
};
