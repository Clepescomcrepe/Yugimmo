// Relay de mensagens do Yugimmo — plano B quando o WebRTC (PeerJS) não conecta
// (NAT simétrico de 4G, Wi-Fi restrito etc.). É uma caixa postal em Netlify Blobs:
// cada lado posta mensagens numeradas e busca as do outro por polling curto.
// POST /.netlify/functions/relay {room, role:'h'|'g', sid, seq, msg, auth}
// GET  /.netlify/functions/relay?room=..&role=g[&sid=..&after=3]
//        &rsid=<meu sid>&rrole=<meu papel>&pr=<prova>&rpr=<prova da sala>
//
// Autenticação FECHADA (sem legado): toda mensagem e toda leitura exigem prova.
// - Sessão: cada cliente gera um token aleatório que nunca sai do aparelho.
//   No handshake manda auth.th = SHA-256(token); o servidor guarda só esse hash
//   vinculado a (room, role, sid). Cada POST prova a posse com
//   auth.pr = HMAC-SHA-256(chave=th, "room|role|sid|seq") e cada leitura com
//   pr = HMAC(th, "room|rrole|rsid|read"). Sem sessão vinculada, sem prova
//   válida ou com prova errada = 401 (postar e ler).
// - Sala: o anfitrião registra auth.rv = SHA-256(token de sala). O token vem do
//   link de convite/convite de amigo/farol da partida rápida; sem link, os dois
//   lados derivam o mesmo token do código da sala ("ycg-room:"+room), então o
//   código digitado na mão continua funcionando entre clientes novos. O
//   convidado prova com auth.rpr = HMAC(rv, "room|g|sid"); na leitura, os dois
//   provam com rpr = HMAC(rv, "room|rrole|rsid|read"). Antes de o anfitrião
//   registrar, só vale a prova derivada do código (o servidor calcula igual).
// Limite honesto: quem conhece o código da sala deriva o token e entra como
// convidado (é o segredo compartilhado, como sempre foi); na partida rápida o
// slot é previsível, então um terceiro pode disputar a vaga/leitura dela — o
// anfitrião trava no primeiro convidado com deck. Clientes antigos (sem auth)
// NÃO conectam mais pelo relay; o P2P deles continua funcionando.
import { getStore } from "@netlify/blobs";

const ROOM_RE = /^ycg-([A-Z0-9]{5}|qm-[1-8])$/;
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
    // auth é obrigatória e completa: sem prova válida não posta (sem legado)
    const a = b.auth;
    if (!a || typeof a !== "object" || Array.isArray(a) || !HEX64_RE.test(a.pr || "") ||
        (a.th !== undefined && !HEX64_RE.test(a.th)) ||
        (a.rv !== undefined && !HEX64_RE.test(a.rv)) ||
        (a.rpr !== undefined && !HEX64_RE.test(a.rpr)) ||
        (b.role === "h" && a.th !== undefined && !HEX64_RE.test(a.rv || "")) ||
        (b.role === "g" && !HEX64_RE.test(a.rpr || "")))
      return json({ error: "auth inválida" }, 401);

    // --- vínculo de sessão (room, role, sid) -> hash do token ---
    const aKey = `a/${b.room}/${b.role}/${b.sid}`;
    let rec = await store.get(aKey, { type: "json" }).catch(() => null);
    if (rec && now - rec.t > TTL) rec = null; // vínculo vencido: pode revincular
    if (rec) {
      // sid já vinculado: só o dono do token posta aqui
      if (!eq(a.pr, await hmac(rec.th, `${b.room}|${b.role}|${b.sid}|${b.seq}`)) ||
          (a.th !== undefined && !eq(a.th, rec.th)))
        return json({ error: "token inválido" }, 401);
      if (now - rec.t > 60000) store.setJSON(aKey, { th: rec.th, t: now }).catch(() => {});
    } else {
      // handshake obrigatório: th + prova consistente vinculam o sid ao token
      if (!a.th || !eq(a.pr, await hmac(a.th, `${b.room}|${b.role}|${b.sid}|${b.seq}`)))
        return json({ error: "token inválido" }, 401);
      await store.setJSON(aKey, { th: a.th, t: now });
    }

    // --- token de sala: anfitrião registra o verificador, convidado prova ---
    const rKey = `a/${b.room}/room`;
    let rrec = await store.get(rKey, { type: "json" }).catch(() => null);
    if (rrec && now - rrec.t > TTL) rrec = null;
    if (b.role === "h" && a.rv !== undefined) {
      // primeiro registro vale; rv divergente com registro vivo = recusado
      // (outra sala com o mesmo código ainda ativa, ou injeção)
      if (!rrec) { await store.setJSON(rKey, { rv: a.rv, t: now }); rrec = { rv: a.rv, t: now }; }
      else if (!eq(a.rv, rrec.rv)) return json({ error: "token de sala inválido" }, 401);
      else if (now - rrec.t > 60000)
        store.setJSON(rKey, { rv: rrec.rv, t: now }).catch(() => {});
    }
    if (b.role === "g") {
      // prova da sala obrigatória: contra o rv registrado ou, antes do
      // registro, contra o token derivado do código (código digitado na mão)
      const rv = rrec ? rrec.rv : await sha256("ycg-room:" + b.room);
      if (!eq(a.rpr, await hmac(rv, `${b.room}|g|${b.sid}`)))
        return json({ error: "token de sala inválido" }, 401);
    }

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
    const rsid = q.get("rsid") || "", rrole = q.get("rrole") || "";
    const pr = q.get("pr") || "", rpr = q.get("rpr") || "";
    if (!ROOM_RE.test(room) || !["h", "g"].includes(role) || (sid && !SID_RE.test(sid)))
      return json({ error: "dados inválidos" }, 400);
    // leitura autenticada: sessão vinculada do leitor + prova da sala
    if (!SID_RE.test(rsid) || !["h", "g"].includes(rrole) || rrole === role ||
        !HEX64_RE.test(pr) || !HEX64_RE.test(rpr))
      return json({ error: "auth inválida" }, 401);
    const srec = await store.get(`a/${room}/${rrole}/${rsid}`, { type: "json" }).catch(() => null);
    if (!srec || now - srec.t > TTL ||
        !eq(pr, await hmac(srec.th, `${room}|${rrole}|${rsid}|read`)))
      return json({ error: "token inválido" }, 401);
    let rrec = await store.get(`a/${room}/room`, { type: "json" }).catch(() => null);
    if (rrec && now - rrec.t > TTL) rrec = null;
    const rv = rrec ? rrec.rv : await sha256("ycg-room:" + room);
    if (!eq(rpr, await hmac(rv, `${room}|${rrole}|${rsid}|read`)))
      return json({ error: "token de sala inválido" }, 401);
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
    // all=1: hub do anfitrião lê todos os convidados (jogador+espectadores)
    return json({ msgs: sid ? out.slice(0, 50) : q.get("all") === "1" ? out.slice(-200) : out.slice(-30) });
  }

  return json({ error: "método" }, 405);
};

export default createHandler(getStore);
