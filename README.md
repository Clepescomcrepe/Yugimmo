# Yugimmo

Jogo de cartas de duelo que roda inteiro no navegador: modo história, coleção,
pacotes, ranking online e multiplayer P2P (PeerJS/WebRTC), com modo local para
2 jogadores em tela dividida.

## Estrutura

- `index.html` — o jogo (código + estilos, ~1 MB)
- `assets-src/` — artes das cartas e imagens da interface em base64
  (`<hash>.webp.b64` etc.), decodificadas para `dist/assets/` no build
  (`scripts/build.mjs`), com hash de conteúdo no nome e cache imutável de
  1 ano no Netlify. Ficam em base64 no repo porque a ferramenta de escrita
  do Muse no GitHub só envia texto; o site serve os binários normais
- `assets/peerjs-1.5.4.min.js` — PeerJS 1.5.4 servido do próprio site
- `netlify/functions/ranking.mjs` — tabela de classificação
  (Netlify Functions + Netlify Blobs)
- `sw.js` — service worker: depois da primeira visita, o jogo abre offline
  (multiplayer e ranking continuam precisando de rede)
- `netlify.toml` — redirects, cache e headers de segurança

## Rodando local

Sirva a pasta com qualquer servidor estático, por exemplo:

```sh
node scripts/build.mjs && npx serve dist
```

O ranking só funciona publicado no Netlify (precisa das Functions + Blobs);
localmente o jogo abre normalmente e a tela de ranking mostra erro de conexão.

## Ranking

O cliente envia os totais (rating Elo, vitórias, derrotas) e o servidor
(`ranking.mjs`) ancora o progresso no registro salvo: o rating só anda dentro
do envelope Elo das partidas novas, com orçamento de partidas por jogador,
rate limit por IP e chave secreta guardada só como hash. Isso não prova
partidas (o progresso nasce no aparelho), mas limita qualquer trapaça ao
ritmo de quem joga de verdade.

## Progresso do jogador

Salvo no `localStorage` do navegador (deck, coleção, rating, amigos).
Limpar os dados do site apaga o progresso.
