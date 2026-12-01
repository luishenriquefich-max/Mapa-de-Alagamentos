# Mapa de Alagamentos — São Paulo (CGE)

Mapa interativo dos pontos de alagamento da cidade de São Paulo, com base oficial da
**CGE / Prefeitura de São Paulo** ([cgesp.org](https://www.cgesp.org/v3/alagamentos.jsp)),
histórico consultável e atualização sob demanda.

Publicado como aplicação Node no **NoCode** (`nocode.sankuai.com`).

## O que a aplicação faz

| Página | Função |
| --- | --- |
| `/` | Mapa (Leaflet + Esri), filtros por situação, período, busca por via/bairro/zona, lista sincronizada com o mapa, pop-ups com horário/sentido/referência e link para o Google Maps. Responsivo (funciona no celular). |
| `/admin` | Atualização da base: busca os últimos 14 dias na CGE, incorpora ao histórico e mostra o log. Exige a senha `TOKEN_ATUALIZACAO`. |
| `/api/status` | Total de registros, dias de chuva e data da última geração. |
| `/api/atualizar` | `POST` com cabeçalho `x-token`. Executa a coleta (idempotente: não duplica registros). |

O botão **↻ Atualizar dados** dentro do mapa chama a mesma API e pede a senha uma única vez.

## Estrutura

```
server.js              servidor HTTP (porta em PORT) + API de atualização
coletar_cge.js         coletor: CGE -> parser -> geocodificação (Nominatim/cache) -> base
teste.js               validação rápida (JSON, scripts inline, referências)
public/map.html        página do mapa
public/admin.html      painel de atualização
public/dados_alagamentos.js   base embarcada (window.DADOS_ALAGAMENTOS)
public/base.json       mesma base em JSON
base_alagamentos.json  base histórica usada pelo coletor
geocache.json          cache de geocodificação
.github/workflows/teste.yml   CI de validação
```

## Executar localmente

```bash
node server.js           # http://localhost:3000
node coletar_cge.js 23/11/2026 24/11/2026   # coleta datas específicas
```

## Variáveis de ambiente (NoCode → configuração)

| Variável | Para que serve |
| --- | --- |
| `PORT` | Porta do servidor (o NoCode normalmente injeta). |
| `TOKEN_ATUALIZACAO` | Senha do botão de atualização. **Definir obrigatoriamente.** |
| `DIAS_ATUALIZACAO` | Janela verificada a cada atualização (padrão 14). |
| `GITHUB_TOKEN` / `GITHUB_REPO` / `GITHUB_BRANCH` | Opcional: grava a base atualizada de volta no repositório (persistência entre reinstalações). |

## Fonte de dados

CGE: `https://www.cgesp.org/v3/alagamentos.jsp?dataBusca=dd/mm/aaaa&enviaBusca=Buscar`.
Cada coleta compara o número de pontos lidos com o resumo oficial do site (`[CONFERE]` / `[DIVERGENCIA]`).
Coordenadas via OpenStreetMap/Nominatim; quando o geocodificador não responde, usa o centroide do
bairro já conhecido e marca o ponto como aproximado.
