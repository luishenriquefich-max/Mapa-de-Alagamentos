# Mapa de Alagamentos — operação e contingência

## Como o dado chega ao mapa
1. O Worker (`mapa-alagamentos`) lê o CGE (cgesp.org) para o dia escolhido, hoje e ontem.
2. Grava **um commit** com `base.json` (raiz) + `public/dados_alagamentos.js`.
3. O GitHub Pages publica; a página carrega `dados_alagamentos.js`.

## Proteções contra falha silenciosa (implementadas em 02/12/2026)
- **Validação de leitura**: se `base.json` não for um JSON válido (ex.: Pages devolvendo HTML), a atualização para com erro HTTP 500 e mensagem clara — em vez de seguir com base vazia.
- **Conferência pós-gravação**: após gravar, o Worker relê `base.json` e confere registro a registro. Se algo não foi gravado, responde **HTTP 502** com a lista do que faltou.
- **Retorno honesto**: o botão "Atualizar dados" só mostra "concluída" quando `ok: true`; caso contrário mostra "ATENÇÃO: os dados NÃO foram atualizados" com o motivo.
- **Verificação base × página** (`/verificar`): compara `base.json` com o que o navegador carrega (totais, última data, registro a registro, texto corrompido).
- **Painel de saúde no site**: linha verde "Base e página sincronizadas" ou vermelha com o problema.
- **Cron diário**: ao final da coleta automática, roda a verificação; o resultado aparece em `/status`.
- **Diagnóstico**: `GET https://mapa-alagamentos.luishenrique-fich.workers.dev/status` traz `ok`, `resumo`, `verificacao` e `build`.

## Rotina de verificação (30 segundos)
1. Abrir `/status` e conferir `"ok": true` e `resumo` começando com "OK:".
2. No site, a linha de saúde abaixo do botão deve estar verde.
3. Clicar em "Atualizar dados" em dia de chuva e conferir o alerta (número de registros conferidos).

## Regras de arquitetura (não mudar sem testar)
- A base vive em **`base.json` na raiz**. Em `public/`, o Pages devolve `index.html` com status 200 para caminhos inexistentes — foi a causa da falha silenciosa de 02/12/2026.
- Todo texto gravado deve ser UTF-8 e sem escape duplo (`\u00c3\u00a7` = erro).
- Nunca aplicar escapes unicode em HTML.
- A fonte de verdade é a API do GitHub; o site publicado pode ficar atrás por alguns minutos (build do Pages).

## Contingência manual (se o botão falhar)
1. Abrir `/status` e ler `problemas` em `verificacao`.
2. Se `base.json` estiver ilegível: baixar a última versão válida em *histórico de commits* do GitHub e restaurar.
3. Se a página estiver desatualizada: no GitHub, *Actions/Pages → Re-run* ou fazer qualquer commit em `index.html` para forçar novo build.
4. Se a coleta da CGE estiver fora: os registros do dia anterior permanecem; repetir a atualização mais tarde.

## Contatos e credenciais
- Token do GitHub do Worker: secret `GITHUB_TOKEN` (não revogar).
- Senha de atualização: secret `TOKEN_ATUALIZACAO`.

## Fontes testadas em 02/12/2026 (resultado real, nÃ£o teoria)

| Fonte | Estado | ObservaÃ§Ã£o |
|---|---|---|
| CGE alagamentos | OK (em uso) | Ponto digitado por agente de trÃ¢nsito; cobre **vias principais** |
| INMET avisos `/avisos/ativos` | OK (em uso) | Aviso para o municÃ­pio inteiro, nÃ£o por bairro |
| INMET estaÃ§Ãµes (`apitempo`) | 401 | Exige chave gratuita; dÃ¡ chuva observada por estaÃ§Ã£o (Mirante, Interlagos) |
| Open-Meteo | OK, sem chave | PrevisÃ£o e chuva horÃ¡ria por coordenada; resposta em ~0,4 s |
| GeoSampa / Defesa Civil SIGRC | OK (em uso) | HistÃ³rico de ocorrÃªncias, carga mensal |
| CEMADEN alertas | nÃ£o acessÃ­vel por mÃ¡quina | PÃ¡gina por formulÃ¡rio; sem API pÃºblica estÃ¡vel |
| CET TrÃ¢nsito Agora | pÃ¡gina renderizada por JS | NÃ£o expÃµe alagamento; mostra condiÃ§Ã£o de via |
| Climatempo / OpenWeather / Waze | exigem chave ou contrato | Waze responde 403 para leitura automÃ¡tica |
| Defesa Civil SP (estado) | portal sem fonte JSON | Avisos chegam por SMS 40199 e app |

**ConclusÃ£o:** o gargalo nÃ£o Ã© a falta de fonte, Ã© a **latÃªncia de publicaÃ§Ã£o**. Para "saber na hora", o caminho Ã© usar chuva observada (Open-Meteo / INMET) para antecipar onde o CGE deve registrar ponto em 20â€“40 min, marcando essas localidades como **previsÃ£o**, nunca como **alagamento confirmado**.


## Itens novos (03/12/2026)

### 1. Score de risco por regiÃ£o (antecipaÃ§Ã£o)
- Rota `GET /risco`: chuva medida (Ãºltima 1h/2h) e prevista (1h) do **Open-Meteo** em 8 pontos da cidade, cruzada com os locais recorrentes (Defesa Civil) e a base CGE.
- Score 0â€“100: chuva pesa 70â€“95; histÃ³rico logarÃ­tmico o resto. Quando a chuva Ã© uniforme em toda a cidade, o peso do histÃ³rico cai para nÃ£o saturar o mapa.
- No site: caixa "Risco de alagamento (previsÃ£o)" no painel (laranja) + marcadores laranja no mapa com popup explicando chuva/histÃ³rico/score. Atualiza a cada 5 min.
- **Nunca Ã© ponto confirmado**: rÃ³tulo "previsÃ£o" em tudo. O ponto confirmado (vermelho/laranja) sÃ³ aparece quando a CGE publica.

### 2. AtualizaÃ§Ã£o automÃ¡tica a cada 10 min em dia de chuva
- Crons do Worker: `0 1 * * *` (diÃ¡rio, mantÃ©m coleta completa + Defesa Civil) e **`*/10 * * * *`** (ciclo rÃ¡pido).
- O ciclo rÃ¡pido **sÃ³ coleta se houver chuva**: aviso INMET Perigo/Grande Perigo, chuva medida â‰¥2 mm/2h ou prevista â‰¥2 mm. Sem chuva â†’ pula (sem gasto de fetch no CGE).
- No ciclo rÃ¡pido: coleta sÃ³ hoje+ontem (2 dias) e **nÃ£o** regenera a Defesa Civil (fonte mensal).
- Gate testado localmente: seco â†’ pulado; chuva 12mm/2h â†’ coleta com commit.

### Reparo do geocache (03/12/2026)
- O `geocache.json` tinha explodido para **1,6 MB**: cada ciclo do cron gravava o campo `display` (informativo, nÃ£o usado) com mojibake em camadas, e chaves duplicadas `PraÃ§a`/`PraÃƒÂ§a`.
- Acima de 1 MB a API do GitHub nÃ£o devolve o conteÃºdo inline â†’ `atualizar` quebrava com "Unexpected end of JSON input".
- Corrigido: cache regenerado sem `display` (101 KB, 314 chaves); o worker agora **nunca** guarda `display`, lÃª o cache de forma resiliente (ilegÃ­vel â†’ recomeÃ§a vazio, sem derrubar a coleta) e recusa gravar acima de 900 KB.

