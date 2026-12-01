# Mapa de Alagamentos — São Paulo (CGE)

Mapa interativo com os pontos de alagamento registrados pela CGE (Centro de Gerenciamento de Emergências) da Prefeitura de São Paulo.

## Acesso

**https://luishenriquefich-max.github.io/Mapa-de-Alagamentos/**

Funciona em qualquer dispositivo (desktop, celular, tablet).

## O que a página mostra

- **75 pontos** de alagamento em **9 dias de chuva** (base consolidada da CGE)
- Cor do marcador: <span>🔴</span> intransitável · <span>🟠</span> transitável · <span>🟣</span> ativo no momento do registro
- **Filtros**: situação do ponto, período (de/até), busca por via/bairro/zona/referência
- **Lista lateral** clicável — clique em um registro para voar até o ponto no mapa
- **Popups** com horário, sentido, referência, precisão e link para o Google Maps
- **Camadas de mapa**: Ruas, Satélite, Satélite + ruas (Esri, sem chave de API)

## Como atualizar os dados

Os dados são registrados **somente quando solicitado** — não há coleta automática.

```bash
cd build-mapa
node atualizar.js 14      # coleta os últimos 14 dias na CGE e publica
```

O script:
1. Acessa `cgesp.org/v3/alagamentos.jsp` para cada data do período
2. Confere o total lido contra o resumo oficial do site (`[CONFERE]`)
3. Geocodifica vias/bairros via OpenStreetMap (com cache local)
4. Mescla com a base histórica sem duplicar registros
5. Publica `public/dados_alagamentos.js` e `public/base.json` no repositório

O site reflete a mudança em cerca de 1 minuto.

### Token de acesso

O script precisa de um token do GitHub com escopo `repo`, fornecido por:

- variável de ambiente `GITHUB_TOKEN`, ou
- arquivo `build-mapa/gh_token.txt` (já listado no `.gitignore`)

Gere em <https://github.com/settings/tokens>. **Revogue o token após o uso.**

## Estrutura

| Arquivo | Função |
| --- | --- |
| `index.html` | Página inicial (redireciona para `public/map.html`) |
| `public/map.html` | Interface do mapa (Leaflet) |
| `public/dados_alagamentos.js` | Dados consumidos pelo mapa |
| `public/base.json` | Base completa em JSON |
| `build-mapa/coletar_cge.js` | Coletor e parser da CGE |
| `build-mapa/atualizar.js` | Coleta + publicação no GitHub |
| `build-mapa/geocache.json` | Cache de geocodificação |
| `build-mapa/server.js` | Servidor Node opcional (uso local) |

## Limitações conhecidas

- **Sem atualização automática no navegador.** O GitHub Pages serve arquivos estáticos; a coleta roda pelo script `atualizar.js`. Para atualização com um clique no site, é necessário um backend (Cloudflare Workers, NoCode ou equivalente).
- **Coordenadas aproximadas.** O CGE informa via/bairro, não coordenadas. Os pontos são geocodificados; quando só o bairro é identificável, o marcador fica no centro do bairro e o popup avisa.
- **NoCode não aceita GitHub.** A plataforma só valida repositórios via SSH do git interno; a publicação foi feita pelo GitHub Pages.

## Fonte

CGE / Prefeitura de São Paulo — <https://www.cgesp.org/v3/alagamentos.jsp>
