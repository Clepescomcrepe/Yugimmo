// Build do Netlify: monta dist/ com o jogo e decodifica as artes de
// assets-src/*.b64 para dist/assets/. As artes ficam em base64 no repo
// porque a ferramenta de escrita do Muse no GitHub so envia texto UTF-8;
// o site publicado serve os binarios normais, com cache imutavel.
import { cpSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
rmSync("dist", { recursive: true, force: true });
mkdirSync("dist/assets", { recursive: true });
mkdirSync("dist/css", { recursive: true });
cpSync("css/master-duel.css", "dist/css/master-duel.css");
for (const f of ["index.html", "sw.js", "manifest.webmanifest"]) cpSync(f, "dist/" + f);
cpSync("assets/peerjs-1.5.4.min.js", "dist/assets/peerjs-1.5.4.min.js");
let n = 0;
for (const f of readdirSync("assets-src")) {
  if (!f.endsWith(".b64")) continue;
  const b64 = readFileSync("assets-src/" + f, "utf8").replace(/\s/g, "");
  writeFileSync("dist/assets/" + f.slice(0, -4), Buffer.from(b64, "base64"));
  n++;
}
console.log(`build ok: ${n} artes decodificadas para dist/assets/`);
