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

## Relay e presença (autenticação compatível)

Quando o WebRTC não conecta, o duelo passa pelo relay
(`netlify/functions/relay.mjs`). Clientes novos geram um token de sessão que
nunca sai do aparelho: mandam só o SHA-256 dele no handshake e provam a posse
com HMAC em cada mensagem; depois de vinculado, ninguém injeta mensagem
fingindo ser aquele jogador. O anfitrião gera também um token de sala,
entregue no link de convite, no convite de amigo e no farol da partida
rápida; o convidado prova a posse com HMAC e prova errada é recusada.
Cliente antigo sem token continua aceito (legado).

Limite honesto: enquanto o legado for aceito, o código da sala (5 caracteres)
continua sendo o segredo compartilhado de verdade — quem tem o código entra
como convidado novo e lê a caixa postal da sala. O token fecha a injeção no
meio da partida e o convite adulterado; não transforma a sala em área
restrita. Fechar de vez exigiria recusar convidado sem token, quebrando o
código digitado na mão e os clientes antigos.

A presença de amigos (PeerJS) é assinada com ECDSA P-256: a chave privada
fica no aparelho (fora do export de save) e a pública do amigo é fixada no
primeiro contato assinado. Depois disso, convite/remover/recusar/aceitar e o
status online só valem com assinatura válida daquela chave. Amigo em cliente
antigo, que nunca assinou, continua funcionando como antes.
