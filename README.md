# FPL Live

App web (PWA) que envia notificações push quando jogadores da tua equipa da
Fantasy Premier League fazem golos, assistências, vermelhos, etc.

## Publicar (Render, gratuito)
1. Cria uma conta em github.com e um repositório novo; envia estes ficheiros (sem a pasta node_modules).
2. Em render.com: New > Blueprint (ou Web Service) > liga o repositório.
3. Gera as chaves: no teu computador corre `npm install && npm run keys`.
   Em Render > Environment, cria `VAPID_PUBLIC_KEY` e `VAPID_PRIVATE_KEY` com esses valores.
4. Quando estiver publicado, abre o endereço (https://....onrender.com) no Chrome do Android,
   mete o ID da equipa e carrega em "Ativar notificações". Usa "teste" para confirmar.
5. Mantém o servidor acordado: o plano gratuito adormece após 15 min sem visitas.
   Em uptimerobot.com cria um monitor HTTP a cada 5 min para `https://....onrender.com/health`.

## Notas
- As subscrições ficam num ficheiro; no plano gratuito perdem-se se o servidor reiniciar
  (depois basta abrir a app e carregar "Atualizar definições").
- Testar localmente: `npm install && npm start` e abrir http://localhost:3000.
- Variáveis opcionais: `POLL_SECONDS` (por defeito 60).

## Alertas de preço
- Três níveis, só para jogadores da tua equipa: **quase a subir/descer**, **iminente (esta noite)** e **já subiu/desceu**.
- A FPL não publica previsões. A app estima-as pelas transferências líquidas desde a última mudança, face ao número de donos.
- O limiar é uma estimativa: `PRICE_THRESHOLD` (por defeito 0.01). Se as previsões falharem muito, compara com a lista "Já mudaram" e ajusta: valor mais baixo = avisa mais cedo, mais alto = avisa mais tarde.
- No primeiro dia as previsões são menos fiáveis (a app ainda não conhece os contadores de cada jogador).
- A página mostra também as listas globais de quem está a caminho de subir/descer e quem já mudou.

## Liga head-to-head
- Mete o ID da liga e marca "Avisar-me do resultado da jornada". Quando a FPL confirma os pontos finais da jornada, recebes "🏆 Ganhaste a jornada N! 71 - 58 contra ...", "😞 Perdeste ..." ou "🤝 Empate ...".
- Só avisa de jornadas que terminam depois de ativares. A página mostra a classificação com V/E/D.
