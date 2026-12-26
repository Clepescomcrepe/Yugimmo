// Tabela de Classificação do Yu-Gi-MMO — função da Netlify (Netlify Functions + Netlify Blobs)
// POST /.netlify/functions/ranking  -> registra/atualiza um jogador (totais absolutos)
// GET  /.netlify/functions/ranking?id=XXXXXX -> top 100 por rating + posição do jogador
//
// Endurecimento (2026-12): o cliente manda totais absolutos vindos do localStorage,
// então o servidor não prova partidas — mas limita o ritmo do progresso ao ritmo de
// quem joga de verdade:
//  - rating só anda dentro do envelope Elo das partidas novas declaradas (K<=40);
//  - orçamento de partidas por jogador (burst 30, recarga 1 a cada 2 min);
//  - reset de temporada (rating -> 1200) no máximo 1x a cada 25 dias;
//  - chave secreta guardada só como SHA-256 (migração transparente + rotação via `nk`);
//  - rate limit por IP, limite de IDs novos e de tentativas com chave errada.
import { getStore } from "@netlify/blobs";

const ID_RE = /^[A-HJ-NP-Z2-9]{6}$/;
const TTL = 5 * 60 * 1000; // a tabela é recalculada no máximo a cada 5 minutos
const DAY = 24 * 3600 * 1000;
const GAME_BURST = 30, GAME_REFILL_MS = 2 * 60 * 1000; // partidas aceitas por jogador
const IP_BURST = 60, IP_REFILL_MS = 10 * 1000; // ~6 POSTs/min sustentados por IP
const NEW_PER_DAY = 3, NEW_PER_WEEK = 10, NEW_GLOBAL_DAY = 500; // IDs novos
const FAIL_PER_HOUR = 10; // tentativas com chave errada por IP
const PREV_KEY_MS = 30 * DAY; // janela em que a chave antiga ainda vale após rotação

const json = (o, s = 200, extra = {}) =>
  new Response(JSON.stringify(o), {
    status: s,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store", ...extra },
  });
const num = (v, lo, hi) => {
  v = Math.round(Number(v));
  return Number.isFinite(v) ? Math.min(hi, Math.max(lo, v)) : lo;
};
const sha256 = async (s) => {
  const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s));
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, "0")).join("");
};
const eq = (a, b) => {
  if (typeof a !== "string" || typeof b !== "string" || a.length !== b.length) return false;
  let x = 0;
  for (let i = 0; i < a.length; i++) x |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return x === 0;
};
const elo = (rt, op) => 1 / (1 + Math.pow(10, (op - rt) / 400));
// Maior/menor rating alcançável com dw vitórias e dl derrotas (K<=40, extremos de oponente)
function rtBounds(rt, dw, dl) {
  let hi = rt, lo = rt;
  for (let i = 0; i < dw; i++) hi += 40 * (1 - elo(hi, 3000));
  for (let i = 0; i < dl; i++) hi += 40 * (0 - elo(hi, 4000));
  for (let i = 0; i < dl; i++) lo += 40 * (0 - elo(lo, 100));
  for (let i = 0; i < dw; i++) lo += 40 * (1 - elo(lo, 100));
  return [Math.max(100, Math.floor(lo) - 1), Math.ceil(hi) + 1];
}
const refill = (rec, now, burst, perMs) => ({
  tok: Math.min(burst, (rec.tok ?? burst) + Math.max(0, now - (rec.tokT ?? now)) / perMs),
  tokT: now,
});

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

export const createHandler = (storeFn) => async (req, context) => {
  const store = storeFn({ name: "ranking", consistency: "strong" });
  const now = Date.now();

  if (req.method === "GET") {
    const id = new URL(req.url).searchParams.get("id") || "";
    let snap = await store.get("snapshot", { type: "json" }).catch(() => null);
    if (!snap || now - snap.t > TTL) {
      // só um reconstrói por vez; os outros servem o snapshot velho
      const lock = await store.get("lock", { type: "json" }).catch(() => null);
      if (!snap || !lock || now - lock.t > 60 * 1000) {
        await store.setJSON("lock", { t: now }).catch(() => {});
        snap = await rebuild(store);
      }
    }
    const i = snap.pos.indexOf(id);
    return json({ t: snap.t, total: snap.total, list: snap.list, me: i >= 0 ? { pos: i + 1 } : null });
  }
  if (req.method !== "POST") return json({ error: "método" }, 405);

  const raw = await req.text();
  if (raw.length > 2048) return json({ error: "grande demais" }, 413);
  let b;
  try {
    b = JSON.parse(raw);
  } catch {
    return json({ error: "json" }, 400);
  }
  if (!b || typeof b !== "object" || Array.isArray(b))
    return json({ error: "dados inválidos" }, 400);
  const id = String(b.id || "");
  if (!ID_RE.test(id) || typeof b.k !== "string" || b.k.length < 12 || b.k.length > 64)
    return json({ error: "dados inválidos" }, 400);
  const nk = typeof b.nk === "string" && b.nk.length >= 32 && b.nk.length <= 64 ? b.nk : null;

  // ---- rate limit por IP (contadores aproximados em Blobs; IP só como hash) ----
  const ipKey = "rl/" + (await sha256(context?.ip || "sem-ip"));
  const ip = (await store.get(ipKey, { type: "json" }).catch(() => null)) || {};
  Object.assign(ip, refill(ip, now, IP_BURST, IP_REFILL_MS));
  if (ip.tok < 1) return json({ error: "devagar" }, 429, { "Retry-After": "60" });
  ip.tok -= 1;
  const dayKey = new Date(now).toISOString().slice(0, 10);
  if (ip.day !== dayKey) { ip.day = dayKey; ip.newDay = 0; }
  ip.newWeek = (ip.newWeek || []).filter((t) => now - t < 7 * DAY);
  ip.fails = (ip.fails || []).filter((t) => now - t < 3600 * 1000);

  const key = "u/" + id;
  const old = await store.get(key, { type: "json" }).catch(() => null);
  const kh = await sha256(b.k);

  let authCurrent = !old;
  if (old) {
    // autenticação: hash atual, chave antiga em texto puro (migração) ou chave
    // anterior dentro da janela de rotação
    authCurrent =
      (old.kh && eq(old.kh, kh)) || (typeof old.k === "string" && eq(old.k, b.k));
    const okKey =
      authCurrent ||
      (old.khPrev && now - (old.prevT || 0) < PREV_KEY_MS && eq(old.khPrev, kh));
    if (!okKey) {
      ip.fails.push(now);
      await store.setJSON(ipKey, ip).catch(() => {});
      if (ip.fails.length > FAIL_PER_HOUR)
        return json({ error: "muitas tentativas" }, 429, { "Retry-After": "3600" });
      return json({ error: "id em uso" }, 403);
    }
  } else {
    const gKey = "rl/global-" + dayKey;
    const g = (await store.get(gKey, { type: "json" }).catch(() => null)) || { n: 0 };
    if (ip.newDay >= NEW_PER_DAY || ip.newWeek.length >= NEW_PER_WEEK || g.n >= NEW_GLOBAL_DAY) {
      await store.setJSON(ipKey, ip).catch(() => {});
      return json({ error: "limite de contas novas" }, 429, { "Retry-After": "3600" });
    }
    ip.newDay++;
    ip.newWeek.push(now);
    g.n++;
    await store.setJSON(gKey, g).catch(() => {});
  }
  await store.setJSON(ipKey, ip).catch(() => {});

  // ---- âncora: o registro salvo é a verdade; o POST é clampado nele ----
  // Migração: registro antigo (sem orçamento) com rating implausível (>2600, acima
  // do bot mais forte) é trazido pra 2600 uma única vez.
  const migrated = old && old.tok === undefined;
  const base = old
    ? { ...old, rt: migrated ? Math.min(old.rt, 2600) : old.rt }
    : { rt: 1200, w: 0, l: 0, tok: GAME_BURST, tokT: now, lastReset: 0 };
  const want = { rt: num(b.rt, 100, 4000), w: num(b.w, 0, 100000), l: num(b.l, 0, 100000) };
  let dw = want.w - base.w, dl = want.l - base.l;
  let clamped = migrated && base.rt !== old.rt;
  if (dw < 0 || dl < 0) { dw = dl = 0; clamped = true; } // vitórias/derrotas nunca diminuem

  const bucket = refill(base, now, GAME_BURST, GAME_REFILL_MS);
  const games = dw + dl;
  if (games > Math.floor(bucket.tok)) {
    // aceita o que cabe no orçamento; o resto entra nos próximos syncs
    const okGames = Math.floor(bucket.tok);
    const okW = games ? Math.floor((dw * okGames) / games) : 0;
    dw = okW;
    dl = okGames - okW;
    clamped = true;
  }
  bucket.tok -= dw + dl;

  // reset de temporada: rating volta a 1200 (+ partidas jogadas desde então),
  // no máximo 1x a cada 25 dias; na migração, só perto da virada do mês
  const d = new Date(now);
  const nearMonthTurn = d.getUTCDate() <= 3 || d.getUTCDate() >= 28;
  const resetOk = base.lastReset ? now - base.lastReset > 25 * DAY : nearMonthTurn;
  const [lo, hi] = rtBounds(base.rt, dw, dl);
  const [loR, hiR] = rtBounds(1200, dw, dl);
  let rt, lastReset = base.lastReset || 0;
  if (
    resetOk &&
    want.rt >= loR && want.rt <= hiR &&
    (dw + dl > 0 || want.rt === 1200) &&
    !(want.rt >= lo && want.rt <= hi)
  ) {
    rt = want.rt;
    lastReset = now;
  } else {
    rt = Math.min(hi, Math.max(lo, want.rt));
    if (rt !== want.rt) clamped = true;
    if (dw + dl === 0) rt = base.rt; // sem partida nova, rating não anda
  }

  // rotação de chave: cliente manda `nk` (chave forte nova); a antiga vale por 30 dias.
  // Só a chave ATUAL pode rotacionar: quem só tem a chave anterior (janela de
  // rotação) não troca a chave de novo nem reverte o hash atual.
  let khFinal = authCurrent ? kh : old.kh, khPrev = old?.khPrev, prevT = old?.prevT;
  if (nk && authCurrent) {
    khPrev = kh;
    prevT = now;
    khFinal = await sha256(nk);
  }

  const rec = {
    id,
    kh: khFinal, // chave só como hash; `k` em texto puro some na migração
    ...(khPrev ? { khPrev, prevT } : {}),
    n: String(b.n || "").replace(/[<>&"\u0000-\u001f]/g, "").slice(0, 12),
    rt,
    lv: num(b.lv, 1, 50),
    av: num(b.av, 0, 100000),
    w: base.w + dw,
    l: base.l + dl,
    tok: bucket.tok,
    tokT: bucket.tokT,
    lastReset,
    t: now,
  };
  await store.setJSON(key, rec);
  return json({ ok: true, rt: rec.rt, w: rec.w, l: rec.l, clamped });
};

export default createHandler(getStore);
