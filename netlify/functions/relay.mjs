// Relay de mensagens do Yugimmo — plano B quando o WebRTC (PeerJS) não conecta
// (NAT simétrico de 4G, Wi-Fi restrito etc.). É uma caixa postal em Netlify Blobs:
// cada lado posta mensagens numeradas e busca as do outro por polling curto.
// POST /.netlify/functions/relay {room, role:'h'|'g', sid, seq, msg}
// GET  /.netlify/functions/relay?room=ycg-ABC12&role=g[&sid=...&after=3]
//   sem sid: últimas mensagens (descoberta do parceiro); com sid: só as novas dele.
import { getStore } from "@netlify/blobs";

const ROOM_RE = /^ycg-([A-Z0-9]{5}|qm-[1-4])$/;
const SID_RE = /^[a-z0-9]{8,24}$/;
const TTL = 15 * 60 * 1000; // mensagens velhas são ignoradas e limpas
const json = (o, s = 200, extra = {}) =>
  new Response(JSON.stringify(o), {
    status: s,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store", ...extra },
  });
const sha256 = async (s) => {
  const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s));
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, "0")).join("");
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
