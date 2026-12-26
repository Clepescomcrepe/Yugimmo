// Relay de mensagens do Yugimmo — plano B quando o WebRTC (PeerJS) não conecta
// (NAT simétrico de 4G, Wi-Fi restrito etc.). É uma caixa postal em Netlify Blobs:
// cada lado posta mensagens numeradas e busca as do outro por polling curto.
// POST /.netlify/functions/relay {room, role:'h'|'g', sid, seq, msg[, auth]}
// GET  /.netlify/functions/relay?room=ycg-ABC12&role=g[&sid=...&after=3]
//   sem sid: últimas mensagens (descoberta do parceiro); com sid: só as novas dele.
//
// Autenticação (compatível: cliente antigo sem `auth` continua aceito):
// - Sessão: cada cliente novo gera um token aleatório que nunca sai do aparelho.
//   No handshake manda auth.th = SHA-256(token); o servidor guarda só esse hash
//   vinculado a (room, role, sid). Cada POST prova a posse com
//   auth.pr = HMAC-SHA-256(chave=th, "room|role|sid|seq"). Depois de vinculado,
//   POST nesse sid sem prova válida é recusado (401): quem só sabe o código da
//   sala e o sid do parceiro não consegue injetar mensagem fingindo ser ele.
// - Sala: o anfitrião gera um token de sala e registra auth.rv = SHA-256(token)
//   (só o anfitrião manda rv). O convidado que recebeu o token (link de convite,
//   convite de amigo ou farol da partida rápida) prova a posse com
//   auth.rpr = HMAC-SHA-256(chave=rv, "room|g|sid"); prova errada é recusada
//   quando o rv já está registrado. Prova ausente = legado, aceito.
// Limite honesto: enquanto o legado for aceito, o código da sala (5 caracteres)
// continua sendo o segredo compartilhado de verdade — quem tem o código entra
// como convidado novo (sem token) e lê a caixa postal da sala pelo GET, que
// segue sem autenticação para não quebrar cliente antigo nem a descoberta.
// O token fecha a injeção no meio da partida e o convite errado/adulterado;
// ele NÃO transforma a sala em área restrita. Fechar de vez exigiria recusar
// convidado sem token (quebra código digitado na mão e cliente antigo).
import { getStore } from "@netlify/blobs";

const ROOM_RE = /^ycg-([A-Z0-9]{5}|qm-[1-4])$/;
const SID_RE = /^[a-z0-9]{8,24}$/;
const HEX64_RE = /^[0-9a-f]{64}$/;
const TTL = 15 * 60 * 1000; // mensagens velhas são ignoradas e limpas
const json = (o, s = 200, extra = {}) =>
  new Response(JSON.stringify(o), {
    status: s,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store", ...extra },
  });
const hex = (buf) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
const sha256 = async (s) => hex(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s)));
const hmac = async (keyHex, data) => {
  const key = await crypto.subtle.importKey(
    "raw", new TextEncoder().encode(keyHex), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return hex(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(data)));
};
// comparação em tempo constante (os dois lados têm 64 hex quando chegam aqui)
const eq = (a, b) => {
  if (typeof a !== "string" || typeof b !== "string" || a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return d === 0;
};

export const createHandler = (storeFn) => async (req, context) => {
  const store = storeFn({ name: "relay", consistency: "strong" });
  const now = Date.now();

  // rate limit por IP (polling de 2 clientes na mesma rede é o uso normal)
  const ipKey = "rl/" + (await sha256(context?.ip || "sem-ip"));
  const ip = (await store.get(ipKey, { type: "json" }).catch(() => null)) || {};
  ip.tok = Math.min(1200, (ip.tok ?? 1200) + Math.max(0, now - (ip.tokT ?? now)) / 100);
  ip.tokT = now;
  if (ip.tok < 1) return json({ error: "devagar" }, 429, { "Retry-After": "5" });
  ip.tok -= 1;
  store.setJSON(ipKey, ip).catch(() => {});

  if (req.method === "POST") {
    const raw = await req.text();
    if (raw.length > 220000) return json({ error: "grande demais" }, 413);
    let b;
    try { b = JSON.parse(raw); } catch { return json({ error: "json" }, 400); }
    if (!b || typeof b !== "object" || Array.isArray(b) ||
        !ROOM_RE.test(b.room || "") || !["h", "g"].includes(b.role) ||
        !SID_RE.test(b.sid || "") || !Number.isInteger(b.seq) || b.seq < 1 || b.seq > 5000 ||
        !b.msg || typeof b.msg !== "object" || Array.isArray(b.msg))
      return json({ error: "dados inválidos" }, 400);
    // auth é opcional (legado), mas se vier tem que estar bem formado
    const a = b.auth;
    if (a !== undefined && (!a || typeof a !== "object" || Array.isArray(a) ||
        (a.th !== undefined && !HEX64_RE.test(a.th)) ||
        (a.pr !== undefined && !HEX64_RE.test(a.pr)) ||
        (a.rv !== undefined && !HEX64_RE.test(a.rv)) ||
        (a.rpr !== undefined && !HEX64_RE.test(a.rpr))))
      return json({ error: "auth inválida" }, 400);

    // --- vínculo de sessão (room, role, sid) -> hash do token ---
    const aKey = `a/${b.room}/${b.role}/${b.sid}`;
    let rec = await store.get(aKey, { type: "json" }).catch(() => null);
    if (rec && now - rec.t > TTL) rec = null; // vínculo vencido: pode revincular
    if (rec) {
      // sid já vinculado: só o dono do token posta aqui (legado incluso é recusado)
      if (!a || !eq(a.pr, await hmac(rec.th, `${b.room}|${b.role}|${b.sid}|${b.seq}`)) ||
          (a.th !== undefined && !eq(a.th, rec.th)))
        return json({ error: "token inválido" }, 401);
      if (now - rec.t > 60000) store.setJSON(aKey, { th: rec.th, t: now }).catch(() => {});
    } else if (a && (a.th !== undefined || a.pr !== undefined)) {
      // handshake: th + prova consistente vinculam o sid ao token
      if (!a.th || !eq(a.pr, await hmac(a.th, `${b.room}|${b.role}|${b.sid}|${b.seq}`)))
        return json({ error: "token inválido" }, 401);
      await store.setJSON(aKey, { th: a.th, t: now });
    }
    // sem auth e sem vínculo: cliente antigo, aceito como antes

    // --- token de sala: anfitrião registra o verificador, convidado prova ---
    const rKey = `a/${b.room}/room`;
    let rrec = await store.get(rKey, { type: "json" }).catch(() => null);
    if (rrec && now - rrec.t > TTL) rrec = null;
    if (b.role === "h" && a && a.rv !== undefined) {
      // primeiro registro vale; divergente não derruba o anfitrião (pode ser
      // registro velho de outra sala com o mesmo código), só não substitui
      if (!rrec) await store.setJSON(rKey, { rv: a.rv, t: now });
      else if (eq(a.rv, rrec.rv) && now - rrec.t > 60000)
        store.setJSON(rKey, { rv: rrec.rv, t: now }).catch(() => {});
    }
    if (b.role === "g" && a && a.rpr !== undefined && rrec &&
        !eq(a.rpr, await hmac(rrec.rv, `${b.room}|g|${b.sid}`)))
      return json({ error: "token de sala inválido" }, 401);
    // rpr sem registro ainda (convidado chegou antes do anfitrião registrar)
    // ou sem rpr (legado/código digitado): aceito, ver limite no topo

    const key = `m/${b.room}/${b.role}/${b.sid}/${String(b.seq).padStart(8, "0")}`;
    // seq duplicado não sobrescreve a mensagem já gravada
    if (await store.get(key, { type: "json" }).catch(() => null))
      return json({ error: "seq duplicado" }, 409);
    await store.setJSON(key, { t: now, msg: b.msg });
    return json({ ok: true });
  }

  if (req.method === "GET") {
    const q = new URL(req.url).searchParams;
    const room = q.get("room") || "", role = q.get("role") || "";
    const sid = q.get("sid") || "", after = Math.max(0, parseInt(q.get("after") || "0", 10) || 0);
    if (!ROOM_RE.test(room) || !["h", "g"].includes(role) || (sid && !SID_RE.test(sid)))
      return json({ error: "dados inválidos" }, 400);
    const prefix = `m/${room}/${role}/` + (sid ? sid + "/" : "");
    const { blobs } = await store.list({ prefix });
    const out = [];
    for (const bl of blobs) {
      const parts = bl.key.split("/");
      const mSid = parts[3], seq = parseInt(parts[4], 10);
      if (sid && seq <= after) continue;
      const rec = await store.get(bl.key, { type: "json" }).catch(() => null);
      if (!rec) continue;
      if (now - rec.t > TTL) { store.delete(bl.key).catch(() => {}); continue; }
      out.push({ sid: mSid, seq, t: rec.t, msg: rec.msg });
    }
    out.sort((a, b) => a.t - b.t || a.seq - b.seq);
    // descoberta: só o rabo da fila basta pra achar o parceiro atual
    return json({ msgs: sid ? out.slice(0, 50) : out.slice(-30) });
  }

  return json({ error: "método" }, 405);
};

export default createHandler(getStore);
