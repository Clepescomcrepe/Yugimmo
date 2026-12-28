// Progresso na nuvem do Yugimmo — decks/progresso/gemas/missões atrelados ao ID.
// POST /.netlify/functions/save {id, k, op:'get'}            -> {ok, t, data|null}
// POST /.netlify/functions/save {id, k, op:'put', t, baseT, data}
//   -> {ok, t} ou 409 {error:'conflito', t, data} se a nuvem mudou desde baseT.
//
// Autenticação: a MESMA chave do ranking. O servidor lê o registro do ranking
// (store "ranking", u/<id>) e compara SHA-256(k) com o hash guardado (kh, ou
// khPrev na janela de rotação, ou k antigo em migração). A chave nunca é
// guardada aqui, nem em texto puro nem como hash novo: só o save em si,
// na store "save", chave u/<id>. Sem a chave do jogador não lê nem escreve.
// Sem registro no ranking ainda = 403 (o cliente sincroniza o ranking antes).
import { getStore } from "@netlify/blobs";

const ID_RE = /^[A-HJ-NP-Z2-9]{6}$/;
const MAX_BODY = 262144; // 256 KB
const PREV_KEY_MS = 30 * 24 * 3600 * 1000;
// só estas chaves do localStorage sobem (nunca ycgRk/ycgPid/histórico/cache)
const KEYS = {
  ycgSaved: 32768, ycgSel: 8, ycgProg: 65536, ycgRec: 4096, ycgNick: 64,
  ycgAcc: 4096, ycgField: 8, ycgBotStars: 8192, ycgPfAv: 64, ycgPfBn: 64,
  ycgZone: 8, ycgCfgX: 8192,
  // colecao/campanha/tutorial/boas-vindas acompanham o jogador de aparelho
  ycgAlbum: 32768, ycgCampanha: 4096, ycgTutorial: 8, ygWelcome: 16,
};
const json = (o, s = 200, extra = {}) =>
  new Response(JSON.stringify(o), {
    status: s,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store", ...extra },
  });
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

// validação do conteúdo: decks com IDs/quantidades sãos, progresso objeto etc.
function validData(data) {
  if (!data || typeof data !== "object" || Array.isArray(data)) return false;
  for (const [k, v] of Object.entries(data)) {
    if (!(k in KEYS) || typeof v !== "string" || v.length > KEYS[k]) return false;
  }
  if (data.ycgSaved !== undefined) {
    let sv;
    try { sv = JSON.parse(data.ycgSaved); } catch { return false; }
    if (!Array.isArray(sv) || sv.length > 4) return false;
    for (const deck of sv) {
      if (!deck || typeof deck !== "object" || typeof deck.n !== "string" || deck.n.length > 40 ||
          !deck.d || typeof deck.d !== "object" || Array.isArray(deck.d)) return false;
      const entries = Object.entries(deck.d);
      if (entries.length > 80) return false;
      let total = 0;
      for (const [id, q] of entries) {
        const n = Number(id);
        if (!Number.isInteger(n) || n < 0 || n > 2000 ||
            !Number.isInteger(q) || q < 1 || q > 10) return false;
        total += q;
      }
      if (total > 80) return false;
      if (deck.x !== undefined) { // extras fora do deck principal
        if (!deck.x || typeof deck.x !== "object" || Array.isArray(deck.x)) return false;
        const xe = Object.entries(deck.x);
        if (xe.length > 80) return false;
        let xt = 0;
        for (const [id, q] of xe) {
          const n = Number(id);
          if (!Number.isInteger(n) || n < 0 || n > 2000 ||
              !Number.isInteger(q) || q < 1 || q > 30) return false;
          xt += q;
        }
        if (xt > 120) return false;
      }
    }
  }
  for (const k of ["ycgProg", "ycgRec", "ycgAcc", "ycgBotStars", "ycgCfgX", "ycgAlbum", "ycgCampanha"]) {
    if (data[k] === undefined) continue;
    let o;
    try { o = JSON.parse(data[k]); } catch { return false; }
    if (!o || typeof o !== "object" || Array.isArray(o)) return false;
    if (k === "ycgProg") {
      for (const f of ["xp", "coin"])
        if (o[f] !== undefined && (!Number.isFinite(o[f]) || o[f] < 0 || o[f] > 1e9)) return false;
    }
  }
  return true;
}

export const createHandler = (storeFn) => async (req, context) => {
  if (req.method !== "POST") return json({ error: "método" }, 405);
  const now = Date.now();
  const store = storeFn({ name: "save", consistency: "strong" });
  const ranking = storeFn({ name: "ranking", consistency: "strong" });

  const raw = await req.text();
  if (raw.length > MAX_BODY) return json({ error: "grande demais" }, 413);
  let b;
  try { b = JSON.parse(raw); } catch { return json({ error: "json" }, 400); }
  if (!b || typeof b !== "object" || Array.isArray(b) ||
      !ID_RE.test(String(b.id || "")) ||
      typeof b.k !== "string" || b.k.length < 12 || b.k.length > 64 ||
      !["get", "put"].includes(b.op))
    return json({ error: "dados inválidos" }, 400);

  // rate limit por IP (sync é raro: abrir + debounce nas mudanças)
  const ipKey = "rl/" + (await sha256(context?.ip || "sem-ip"));
  const ip = (await store.get(ipKey, { type: "json" }).catch(() => null)) || {};
  ip.tok = Math.min(30, (ip.tok ?? 30) + Math.max(0, now - (ip.tokT ?? now)) / 10000);
  ip.tokT = now;
  ip.fails = (ip.fails || []).filter((t) => now - t < 3600 * 1000);
  if (ip.tok < 1) return json({ error: "devagar" }, 429, { "Retry-After": "60" });
  ip.tok -= 1;

  // autenticação pela chave do ranking (hash guardado lá; nada guardado aqui)
  const rec = await ranking.get("u/" + b.id, { type: "json" }).catch(() => null);
  const kh = await sha256(b.k);
  const okKey = rec && ((rec.kh && eq(rec.kh, kh)) ||
    (typeof rec.k === "string" && eq(rec.k, b.k)) ||
    (rec.khPrev && now - (rec.prevT || 0) < PREV_KEY_MS && eq(rec.khPrev, kh)));
  if (!okKey) {
    ip.fails.push(now);
    await store.setJSON(ipKey, ip).catch(() => {});
    if (ip.fails.length > 10) return json({ error: "muitas tentativas" }, 429, { "Retry-After": "3600" });
    return json({ error: "chave inválida" }, 403);
  }
  await store.setJSON(ipKey, ip).catch(() => {});

  const key = "u/" + b.id;
  const cur = await store.get(key, { type: "json" }).catch(() => null);

  if (b.op === "get")
    return json({ ok: true, t: cur?.t || 0, data: cur?.data || null });

  // put: t = quando o cliente mudou; baseT = versão da nuvem que ele conhecia
  if (!validData(b.data)) return json({ error: "save inválido" }, 400);
  const t = Math.min(now + 5 * 60 * 1000, Math.max(0, Math.floor(Number(b.t) || 0)));
  const baseT = Math.max(0, Math.floor(Number(b.baseT) || 0));
  if (cur && cur.t !== baseT)
    return json({ error: "conflito", t: cur.t, data: cur.data }, 409);
  const finalT = Math.max(t, (cur?.t || 0) + 1);
  await store.setJSON(key, { t: finalT, data: b.data });
  return json({ ok: true, t: finalT });
};

export default createHandler(getStore);
