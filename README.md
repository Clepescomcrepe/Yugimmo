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
- `netlify/functions/save.mjs` — progresso na nuvem atrelado ao ID
- `netlify/functions/relay.mjs` — relay do multiplayer quando o P2P falha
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

Salvo no `localStorage` do navegador (deck, coleção, rating, amigos) e
sincronizado na nuvem (`save.mjs`): decks, progresso, gemas e missões sobem
atrelados ao ID, autenticados pela mesma chave do ranking (guardada no
servidor só como hash, no registro do ranking). Ao abrir em outro aparelho
com o mesmo ID/chave (via exportar/importar save), o progresso mais recente
é baixado; offline, o local manda e sobe quando a rede voltar. Exportar/
importar código continua funcionando e vence a nuvem.

## Relay e presença (autenticação fechada)

Quando o WebRTC não conecta, o duelo passa pelo relay
(`netlify/functions/relay.mjs`). Toda mensagem e toda leitura da caixa
postal exigem prova: token de sessão que nunca sai do aparelho (só o
SHA-256 no handshake, HMAC em cada POST e leitura) e prova da sala. O token
de sala é derivado do código da sala, então código digitado na mão funciona
entre clientes novos; link/convite/farol podem carregar token próprio.
Sem prova válida = 401, postando ou lendo. Cliente antigo sem token não
conecta mais pelo relay (o P2P dele continua).

Limite honesto: quem conhece o código da sala deriva o token e entra como
convidado — o código continua sendo o segredo compartilhado. Na partida
rápida o slot é previsível; o anfitrião trava no primeiro convidado com deck.

A presença de amigos (PeerJS) é assinada com ECDSA P-256: a chave privada
fica no aparelho (fora do export de save) e a pública do amigo é fixada no
primeiro contato assinado. Depois disso, convite/remover/recusar/aceitar e o
status online só valem com assinatura válida daquela chave. Amigo em cliente
antigo, que nunca assinou, continua funcionando como antes.
