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
