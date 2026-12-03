/**
 * Cloudflare Worker — atualização do Mapa de Alagamentos SP
 *
 * Endpoints:
 *   GET  /                -> status da base
 *   GET  /proxy?url=...   -> proxy CORS para a CGE (e outros hosts permitidos)
 *   POST /atualizar       -> coleta N dias na CGE, mescla e publica no GitHub
 *                            headers: x-token: <TOKEN>
 *                            body opcional: {"dias": 14}
 *
 * Secrets necessários (Settings > Variables and Secrets):
 *   TOKEN_ATUALIZACAO   senha que você usará no site
 *   GITHUB_TOKEN        token do GitHub com escopo "repo"
 */

const OWNER = "luishenriquefich-max";
const REPO = "Mapa-de-Alagamentos";
const BRANCH = "main";

const HOSTS_PERMITIDOS = [
  "www.cgesp.org",
  "nominatim.openstreetmap.org",
  "apiprevmet3.inmet.gov.br",
  "wfs.geosampa.prefeitura.sp.gov.br",
  "api.open-meteo.com"
];

/* INMET — avisos meteorologicos ativos (sem chave de API, sem CORS) */
const INMET_AVISOS = "https://apiprevmet3.inmet.gov.br/avisos/ativos";
const IBGE_SAO_PAULO = "3550308";

/* Acentuacao dos nomes de subprefeitura (texto exibido no mapa).
   As bases da prefeitura vem sem acento e com sigla no inicio. */
const SUBPREFEITURAS_ACENTO = {
  "Butanta": "Butantã",
  "Freguesia do O/Brasilandia": "Freguesia do Ó/Brasilândia",
  "Jacana/Tremembe": "Jaçanã/Tremembé",
  "Mboi Mirim": "M'Boi Mirim",
  "Pirituba/Jaragua": "Pirituba/Jaraguá",
  "Sao Miguel Paulista": "São Miguel Paulista",
  "Se": "Sé"
};

function normalizaSub(s) {
  if (!s) return "";
  const bruto = String(s).trim().replace(/^[A-Z]{1,2}\s*-\s*/, "");
  const chave = Object.keys(SUPREFEITURAS_ACENTO || {})
    .find((k) => k.toUpperCase() === bruto.toUpperCase());
  if (chave) return SUPREFEITURAS_ACENTO[chave];
  // o GeoSampa manda em maiusculas: "SAO MIGUEL PAULISTA" -> "Sao Miguel Paulista"
  return bruto.toLowerCase().replace(/\b[a-zà-ú]/g, (m) => m.toUpperCase());
}

const ABREV = {
  R: "Rua", AV: "Avenida", PTE: "Ponte", PC: "Praca", VD: "Viaduto",
  TN: "Tunel", EST: "Estrada", AL: "Alameda", MARG: "Marginal",
  RDV: "Rodovia", DR: "Doutor", GAL: "General", PRES: "Presidente",
  CONS: "Conselheiro", MAJ: "Major", CD: "Conde", CAP: "Capitao",
  ENG: "Engenheiro", PDE: "Padre"
};

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, x-token",
  "Access-Control-Max-Age": "86400"
};

function cgeUrl(d) {
  return "https://www.cgesp.org/v3/alagamentos.jsp?dataBusca=" + encodeURIComponent(d) + "&enviaBusca=Buscar";
}

function hojeBR() {
  return new Intl.DateTimeFormat("pt-BR", { timeZone: "America/Sao_Paulo" }).format(new Date());
}

function brParaIso(d) {
  const m = d.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
  if (m) return m[3] + "-" + m[2].padStart(2, "0") + "-" + m[1].padStart(2, "0");
  return d;
}

// Lista de datas DD/MM/AAAA de "fim" para tras (n dias). Sem fim, usa agora (BRT).
function datasAte(fimBR, n) {
  const out = [];
  const p = String(fimBR || "").split("/");
  const base = p.length === 3 ? Date.UTC(+p[2], +p[1] - 1, +p[0], 12) : Date.now();
  for (let i = n - 1; i >= 0; i--) {
    const d = new Date(base - i * 86400000);
    out.push(new Intl.DateTimeFormat("pt-BR", { timeZone: "America/Sao_Paulo" }).format(d));
  }
  return out;
}

function datasBR(n) {
  const out = [];
  const agora = new Date();
  for (let i = n - 1; i >= 0; i--) {
    const d = new Date(agora.getTime() - i * 86400000);
    out.push(new Intl.DateTimeFormat("pt-BR", { timeZone: "America/Sao_Paulo" }).format(d));
  }
  return out;
}

function strip(s) {
  return String(s).replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
}

const EXPANDE = {
  "R.": "Rua", "AV.": "Avenida", "AL.": "Alameda", "EST.": "Estrada",
  "RDV.": "Rodovia", "ROD.": "Rodovia", "TRAV.": "Travessa", "TV.": "Travessa",
  "PC": "Praça", "VD": "Viaduto", "TN": "Túnel", "PTE": "Ponte",
  "AC": "Acesso", "LGO": "Largo", "PQ": "Parque", "MARG": "Marginal"
};
// Usado so na geocodificacao: o texto guardado continua abreviado.
function expandAbrev(s) {
  if (!s) return "";
  return String(s)
    .split(" ")
    .map((p) => EXPANDE[p.toUpperCase()] || p)
    .join(" ")
    .replace(/^(Rua|Avenida|Praça|Viaduto|Túnel|Ponte|Acesso|Marginal)\s+/i, "$1 ");
}

/* ---------- parsing ---------- */
function parseCGE(html, dataBR) {
  const h = desescapaUnicode(String(html)).replace(/\r/g, "");
  const iso = brParaIso(dataBR);
  const zonas = [];
  const rz = /<h1 class="tit-bairros">([^<]+)<\/h1>/g;
  let m;
  while ((m = rz.exec(h))) zonas.push({ nome: m[1].trim(), idx: m.index });

  const regs = [];
  zonas.forEach((z, i) => {
    const seg = h.slice(z.idx, i + 1 < zonas.length ? zonas[i + 1].idx : h.length);
    const partes = seg.split(/class="bairro/);
    partes.slice(1).forEach((p) => {
      const gt = p.indexOf(">");
      const hr = p.indexOf("<hr");
      const bairro = strip(p.slice(gt + 1, hr > -1 ? hr : gt + 400));
      p.split(/class="ponto-de-alagamento"/).slice(1).forEach((c) => {
        const st = c.match(/<li class="(in?ativo)-(intransitavel|transitavel)"/);
        const loc = c.match(/class="arial-descr-alag col-local">([\s\S]*?)<\/li>/);
        if (!loc) return;
        const linhasLoc = loc[1].split(/<br\s*\/?>/);
        const hm = (linhasLoc[0] || "").match(/De\s+(\d{1,2}:\d{2})(?:\s+a\s+(\d{1,2}:\d{2}))?/i);
        const det = c.match(/class="arial-descr-alag">([\s\S]*?)<\/li>/);
        let sentido = "", ref = "";
        if (det) {
          const ld = det[1].split(/<br\s*\/?>/);
          sentido = strip(ld[0] || "").replace(/^Sentido:\s*/i, "");
          ref = strip(ld[1] || "").replace(/^Refer[eê]ncia:\s*/i, "");
        }
        regs.push({
          id: "cge-" + iso + "-" + (regs.length + 1),
          data: iso,
          horaInicio: hm ? hm[1] : "",
          horaFim: hm && hm[2] ? hm[2] : "",
          status: st ? st[1].toLowerCase() : "ativo",
          situacao: st ? st[2].toLowerCase() : "intransitavel",
          zona: z.nome,
          bairro: normalizaBairro(bairro),
          via: normalizaVia(strip(linhasLoc[1] || "")),
          sentido: normalizaSentido(sentido),
          referencia: normalizaReferencia(ref),
          lat: null, lon: null, precisao: "",
          fonte: "CGE / Prefeitura de Sao Paulo",
          link: cgeUrl(dataBR)
        });
      });
    });
  });

  const t = [], n = [];
  const rt = /Transit[áa]veis = (\d+) pts/g, rn = /Intransit[áa]veis = (\d+) pts/g;
  while ((m = rt.exec(h))) t.push(+m[1]);
  while ((m = rn.exec(h))) n.push(+m[1]);
  return {
    registros: regs,
    resumoSite: { ativosT: t[0] || 0, ativosI: n[0] || 0, inativosT: t[1] || 0, inativosI: n[1] || 0 }
  };
}

function chaveUnica(r) {
  return [r.data, r.horaInicio, r.via, r.referencia, r.sentido].join("|").toLowerCase();
}

function centrosDeBairro(base) {
  const acc = {};
  base.forEach((r) => {
    if (!r.bairro || r.lat == null || r.precisao === "bairro") return;
    const k = r.bairro.toUpperCase();
    (acc[k] = acc[k] || []).push([r.lat, r.lon]);
  });
  const out = {};
  Object.keys(acc).forEach((k) => {
    const arr = acc[k];
    out[k] = {
      lat: arr.reduce((s, p) => s + p[0], 0) / arr.length,
      lon: arr.reduce((s, p) => s + p[1], 0) / arr.length
    };
  });
  return out;
}

/* ---------- GitHub API ---------- */
async function ghGet(env, caminho) {
  const r = await fetch("https://api.github.com/repos/" + OWNER + "/" + REPO + "/contents/" + caminho + "?ref=" + BRANCH, {
    headers: {
      "User-Agent": "MapaAlagamentosWorker",
      Accept: "application/vnd.github+json",
      Authorization: "Bearer " + env.GITHUB_TOKEN
    }
  });
  if (!r.ok) return null;
  return await r.json();
}

async function ghPut(env, caminho, conteudoTexto, msg) {
  const atual = await ghGet(env, caminho);
  const corpo = {
    message: msg,
    content: btoa(unescape(encodeURIComponent(conteudoTexto))),
    branch: BRANCH
  };
  if (atual && atual.sha) corpo.sha = atual.sha;
  const r = await fetch("https://api.github.com/repos/" + OWNER + "/" + REPO + "/contents/" + caminho, {
    method: "PUT",
    headers: {
      "User-Agent": "MapaAlagamentosWorker",
      Accept: "application/vnd.github+json",
      Authorization: "Bearer " + env.GITHUB_TOKEN,
      "Content-Type": "application/json"
    },
    body: JSON.stringify(corpo)
  });
  if (!r.ok) throw new Error(caminho + " -> HTTP " + r.status + " " + (await r.text()).slice(0, 200));
  return r.status;
}

/* ---------- GitHub: commit unico para varios arquivos ----------
   A API de "contents" cria 1 commit por arquivo. Tres commits em sequencia
   sobrecarregam o builder do GitHub Pages (varios builds "Page build failed").
   Aqui usamos a API Git (blobs -> tree -> commit -> ref) para gravar tudo
   em UM commit, o que dispara um unico build do Pages. */
const GH_API = "https://api.github.com/repos/" + OWNER + "/" + REPO;
const GH_HEADERS = {
  "User-Agent": "MapaAlagamentosWorker",
  Accept: "application/vnd.github+json"
};

async function ghFetch(env, url, init) {
  const r = await fetch(url, Object.assign({
    headers: Object.assign({ Authorization: "Bearer " + env.GITHUB_TOKEN }, GH_HEADERS)
  }, init || {}));
  if (!r.ok) throw new Error("GitHub " + url.replace(GH_API, "") + " -> HTTP " + r.status + " " + (await r.text()).slice(0, 200));
  return await r.json();
}

// base64 -> texto UTF-8 (atob puro quebra acentos: 'Praça' vira 'PraÃ§a')
function decodificaBase64(b64) {
  const bin = atob(String(b64).replace(/\s/g, ""));
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return new TextDecoder("utf-8").decode(bytes);
}

// base64 seguro para UTF-8 (btoa puro quebra com acentos)
function b64utf8(txt) {
  const bytes = new TextEncoder().encode(txt);
  let bin = "";
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin);
}

/**
 * Grava varios arquivos em um unico commit.
 * arquivos: [{ caminho: "public/base.json", conteudo: "texto" }]
 * Retorna { commit: sha, arquivos: n }
 */
async function ghCommitArquivos(env, arquivos, msg) {
  // 1) sha atual do commit em que o branch esta
  const ref = await ghFetch(env, GH_API + "/git/ref/heads/" + BRANCH);
  const commitBase = ref.object.sha;

  // 2) commit base -> tree base
  const commitObj = await ghFetch(env, GH_API + "/git/commits/" + commitBase);
  const treeBase = commitObj.tree.sha;

  // 3) cria um blob para cada arquivo (em paralelo)
  const blobs = await Promise.all(arquivos.map(async (a) => {
    const blob = await ghFetch(env, GH_API + "/git/blobs", {
      method: "POST",
      headers: Object.assign({ "Content-Type": "application/json" }, GH_HEADERS, {
        Authorization: "Bearer " + env.GITHUB_TOKEN
      }),
      body: JSON.stringify({ content: b64utf8(a.conteudo), encoding: "base64" })
    });
    return { path: a.caminho, mode: "100644", type: "blob", sha: blob.sha };
  }));

  // 4) nova tree derivada da tree atual + arquivos alterados
  const tree = await ghFetch(env, GH_API + "/git/trees", {
    method: "POST",
    headers: Object.assign({ "Content-Type": "application/json" }, GH_HEADERS, {
      Authorization: "Bearer " + env.GITHUB_TOKEN
    }),
    body: JSON.stringify({ base_tree: treeBase, tree: blobs })
  });

  // 5) commit
  const novo = await ghFetch(env, GH_API + "/git/commits", {
    method: "POST",
    headers: Object.assign({ "Content-Type": "application/json" }, GH_HEADERS, {
      Authorization: "Bearer " + env.GITHUB_TOKEN
    }),
    body: JSON.stringify({ message: msg, tree: tree.sha, parents: [commitBase] })
  });

  // 6) move o branch
  await ghFetch(env, GH_API + "/git/refs/heads/" + BRANCH, {
    method: "PATCH",
    headers: Object.assign({ "Content-Type": "application/json" }, GH_HEADERS, {
      Authorization: "Bearer " + env.GITHUB_TOKEN
    }),
    body: JSON.stringify({ sha: novo.sha, force: false })
  });

  return { commit: novo.sha, arquivos: arquivos.length };
}

/* TEXTOS-INICIO */
// Tipos de via que viram abreviacao ("R.", "Av.")
const VIAS = {
  R: "R.", AV: "Av.", AL: "Al.", EST: "Estr.", RDV: "Rod.", ROD: "Rod.",
  TRAV: "Trav.", TV: "Tv.", SEM: "Sem.", JORN: "Jorn."
};

// Tipos de via que viram a palavra completa
const TIPOS = {
  PC: "Praça", VD: "Viaduto", TN: "Túnel", PTE: "Ponte", AC: "Acesso",
  LGO: "Largo", PQ: "Parque", MARG: "Marginal",
  ASCB: "Ascb", CBAS: "Cbas"
};

// Titulos que viram abreviacao com ponto
const TITULOS = {
  CD: "Cônego", CONEGO: "Cônego", CDSSA: "Condessa", DRA: "Dra.", DR: "Dr.",
  GAL: "Gal.", PROF: "Prof.", PRES: "Pres.", MAL: "Mal.", MAJ: "Maj.",
  CONS: "Cons.", ENG: "Eng.", PDE: "Pe.", PE: "Pe.", CEL: "Cel.",
  GEN: "Gen.", ALM: "Alm.", MIN: "Min.", SEN: "Sen.", DEP: "Dep.",
  STO: "Sto.", STA: "Sta.", S: "S.", FR: "Frei", MARQ: "Marq.", ARCIP: "Arcip."
};

// Nomes proprios com acento (a CGE entrega sem)
const ACENTOS = {
  ACANGATARA: "Acangatara", ALCANTARA: "Alcântara", AMERICAS: "Américas",
  BEHISNELIAN: "Behisnelian", GUIRA: "Guira", JUNIOR: "Júnior",
  PAULISTA: "Paulista",
  ANHAIA: "Anhaia", ARICANDUVA: "Aricanduva", BACAINA: "Bacaína",
  BANDEIRA: "Bandeira", BRASILANDIA: "Brasilândia", CANDIDO: "Cândido",
  CECILIA: "Cecília", CONEGO: "Cônego", CONDENSA: "Condessa",
  ESPERANCA: "Esperança", EUSEBIO: "Eusébio", FRANCA: "França",
  GLICERIO: "Glícério", GUADALAJARA: "Guadalajara", GUAPORE: "Guaporé",
  HUNGARA: "Húngara", ITAGUASSU: "Itaguassu", JACANA: "Jaçanã",
  JANIO: "Jânio", JARAGUA: "Jaraguá", JOAO: "João", JOSE: "José",
  MAGALHAES: "Magalhães", NAO: "Não", NACOES: "Nações", OLIMPIO: "Olímpio",
  PIQUERI: "Piqueri", PRACA: "Praça", SANATORIO: "Sanatório", SAO: "São",
  SUMARE: "Sumaré", TARUMA: "Tarumã", TIETE: "Tietê", TRES: "Três",
  LIMAO: "Limão", ABRAHAO: "Abrahão",
  TREMEMBE: "Tremembé", UNICO: "Único", VITORIO: "Vitório",
  VICTORIO: "Victório", CHA: "Chá"
};

// Siglas de sentido que ficam em caixa alta
const SIGLAS = { INTCB: "INTCB", II: "II", III: "III", IV: "IV" };

// Preposicoes que ficam minusculas no meio do nome
const MINUSCULAS = ["DE", "DA", "DO", "DAS", "DOS", "E"];

// Preposicoes minusculas tambem na primeira posicao ("R. do Bosque")
const MINUSCULAS_INICIO = ["DE", "DA", "DO", "DAS", "DOS"];

// Grandes vias: o trecho/sentido que vem depois do nome continua colado ao nome
// ("MARGINAL TIETE ASCB EXPRESSA" -> "Marginal Tietê Ascb Expressa")
const GRANDES_VIAS = ["MARGINAL", "AVENIDA", "AV", "RODOVIA", "ESTRADA", "VIA"];

// Trechos conhecidos obtem o hifen: "CASTELO B A SENNA - CENTRAL" -> "Castelo B/A Senna - Central"
const TRECHOS = [
  ["CASTELO B", "CASTELO B"], ["A SENNA", "A Senna"], ["C BANDEIRA", "C Bandeira"],
  ["CBANDEIRA", "C Bandeira"], ["CENTRAL", "Central"], ["EXPRESSA", "Expressa"],
  ["LOCAL", "Local"], ["ASC B", "Ascb"], ["CBAS", "Cbas"]
];

function titulo(w) {
  if (SIGLAS[w]) return SIGLAS[w];
  if (TITULOS[w]) return TITULOS[w];
  if (ACENTOS[w]) return ACENTOS[w];
  return w.charAt(0) + w.slice(1).toLowerCase();
}

// Corrige abreviaturas coladas ("Jorn.walter") antes de separar palavras.
const SEPARA_COLADAS = [
  [/\b(PTE|R|AV|PC|VD|TN|JORN|ENG|PRES|MARQ|GAL|CONS|PDE)\.(\w)/g, (m, a, b) => a + ". " + b]
];

// Mantem o tipo da via e arruma o nome: "AV MORVAN DIAS DE FIGUEIREDO"
function normalizaNomeMaiusculo(maiusculo) {
  let base = String(maiusculo).replace(/\s*-\s*/g, "-");  for (const [re, fn] of SEPARA_COLADAS) base = base.replace(re, fn);
  return base
    .split(" ")
    .filter(Boolean)
    .map((palavra) => {
      const abre = palavra.match(/^\((.+?)\)([,;.:]*)$/);
      if (abre) return "(" + normalizaNomeMaiusculo(abre[1]) + ")" + abre[2];
      // "(JD" / "PAULISTA)" colados: trata o parentese como separador
      const abreColada = palavra.match(/^\((.+)$/);
      if (abreColada) return "(" + normalizaNomeMaiusculo(abreColada[1]);
      const fechaColada = palavra.match(/^(.+)\)([,;.:]*)$/);
      if (fechaColada) return normalizaNomeMaiusculo(fechaColada[1]) + ")" + fechaColada[2];
      const limpo = palavra.replace(/[,;.:]+$/, "");
      if (MINUSCULAS.indexOf(limpo) >= 0) return limpo.toLowerCase();
      // "Casa Verde-Jorn.Walter": trata o hifen como separador de palavras
      if (limpo.indexOf("-") > 0) {
        return limpo.split("-")
          .map((p) => titulo(p.replace(/[,;.:]+$/, "").toUpperCase()))
          .join("-");
      }
      return titulo(limpo.toUpperCase());
    })
    .join(" ");
}

// "AV MORVAN DIAS DE FIGUEIREDO" -> "Av. Morvan Dias de Figueiredo"
function normalizaVia(s) {
  if (!s) return "";
  const t = String(s).trim().replace(/\s+/g, " ");
  const partes0 = t.split(" ");
  // ja escrito a mao ("Avenida Marechal Tito"): mantem o texto e padroniza o trecho entre parenteses
  if (/[a-z]/.test(t.replace(/\([^)]*\)/g, ""))) {
    return t.charAt(0).toUpperCase() + t.slice(1)
      .replace(/\((?:[^)]*)\)/g, (m) => "(" + m.slice(1, -1).replace(/^\s*jd\.?\s+/i, "Jd. ") + ")")
      .replace(/^(R|AV|PC|AL|EST|RDV|TRAV|TV) (?=\S)/, "$1. ");
  }
  const partes = partes0.slice();
  const tipo = partes.shift();
  let nome = normalizaNomeMaiusculo(partes.join(" "));
  // o primeiro nome proprio volta para maiuscula (nao e preposicao)
  nome = nome.replace(/^([a-zà-ú])/, (m) =>
    MINUSCULAS_INICIO.indexOf(nome.split(" ")[0].toUpperCase()) >= 0 ? m : m.toUpperCase()
  );
  let pref;
  if (VIAS[tipo]) pref = VIAS[tipo];
  else if (TIPOS[tipo]) pref = TIPOS[tipo];
  else if (TITULOS[tipo]) pref = TITULOS[tipo];
  else pref = tipo.charAt(0) + tipo.slice(1).toLowerCase();
  let saida = (pref + " " + nome).trim()
    .replace(/\bGuira Acangatara\b/, "Guira-Acangatara")
    .replace(/\b(Jd|Jd\.) Paulista\b/g, "Jd. Paulista");

  // trecho artificial das marginais: "Marginal Tietê Ascb Expressa"
  if (GRANDES_VIAS.indexOf(tipo) >= 0) {
    // o trecho ja vem depois do nome conhecido; evita duplicar
    const nomesBase = ["TIETE", "PINHEIROS", "TIETÊ"];
    let resto = partes.slice();
    if (resto.length > 1) resto = resto.slice(1);
    let trecho = resto.join(" ").toUpperCase();
    if (trecho.length && /\d/.test(resto[resto.length - 1])) trecho = ""; // "MARGINAL T 500" = altura
    if (trecho && trecho.split(" ").length <= 3 && saida.toUpperCase().indexOf(normalizaNomeMaiusculo(trecho).toUpperCase()) < 0) {
      saida = saida + " " + normalizaNomeMaiusculo(trecho);
    }
  }
  return saida;
}

// "Aricanduva/ Vila Formosa" -> "Aricanduva/Vila Formosa"
function normalizaBairro(s) {
  if (!s) return "";
  return String(s)
    .split("/")
    .map((p) => p.trim().replace(/\s+/g, " "))
    .filter(Boolean)
    .map((p) => {
      if (/[a-z]/.test(p)) return p.charAt(0).toUpperCase() + p.slice(1);
      return normalizaNomeMaiusculo(p).replace(/^([a-zà-ú])/, (m) => m.toUpperCase());
    })
    .join("/");
}

// "ALTURA DO N. 3500" -> "altura do nº 3500"; "AV TARUMA" -> "Av. Tarumã"
function normalizaReferencia(s) {
  if (!s) return "";
  const t = String(s).trim().replace(/\s+/g, " ");
  const n = t.match(/^ALT(?:URA)?\s*(?:DO\s*)?(?:N[º°]?\.?)?\s*(\d+)$/i);
  if (n) return "altura do nº " + n[1];
  if (/^\d+$/.test(t)) return "altura do nº " + t;
  const jaEscrito = t.match(/^altura do n[úu]mero (\d+)$/i);
  if (jaEscrito) return "altura do nº " + jaEscrito[1];
  return normalizaVia(t);
}

// "BAIRRO/CENTRO" -> "Bairro/Centro"; "UNICO" -> "Único"
function normalizaSentido(s) {
  if (!s) return "";
  const t = String(s).trim().replace(/\s+/g, " ").toUpperCase();
  if (t === "UNICO" || t === "ÚNICO") return "Único";
  const arruma = (w) => w.split(" ").map((x) => titulo(x)).join(" ");
  const formatarTrecho = (w) => {
    // trechos compostos: "CASTELO B A SENNA" -> "Castelo B/A Senna"
    let r = arruma(w);
    const pares = [["Castelo B", "A Senna"], ["C Bandeira", "A Senna"], ["Cbandeira", "A Senna"]];
    for (const [a, b] of pares) r = r.replace(new RegExp(a + " " + b, "g"), a + "/" + b);
    return r;
  };
  return t
    .split("/")
    .map((p) => {
      const w = p.trim().replace(/\s+/g, " ");
      if (!w) return w;
      // "CASTELO B - CENTRAL": mantem o hifen, arruma cada parte
      return w.split(" - ").map(formatarTrecho).join(" - ");
    })
    .join("/");
}
/* TEXTOS-FIM */

/* ---------- coleta ---------- */
// Desfaz escape literal de acentos (texto com \u00e7 volta a ser 'ç').
function desescapaUnicode(txt) {
  return String(txt).replace(/\\u([0-9a-fA-F]{4})/g, (m, h) =>
    String.fromCharCode(parseInt(h, 16)));
}

// A CGE responde UTF-8 mas nem sempre informa o charset; sem isso o runtime do
// Worker decodifica como latin-1 e 'Praça' vira 'PraÃ§a'. Aqui os bytes sao lidos
// explicitamente como UTF-8.
// Serializa JSON com escape SIMPLES (\uXXXX): o JSON continua valido e o
// arquivo gravado nao recebe \u00c3\u00a7 literal (mojibake duplo).
function escapaUnicode(s) {
  return String(s).replace(/[^\x00-\x7f]/g, (c) => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0'));
}
function jsonEscapado(obj, espa) {
  return escapaUnicode(JSON.stringify(obj, null, espa));
}

// Desfaz mojibake duplo: texto gravado como UTF-8 lido em latin-1 ("PraÃ§a" -> "Praça").
function consertaMojibake(txt) {
  const um = String(txt);
  if (!/[\u00c3\u00c2][\u0080-\u00bf]/.test(um)) return um;
  const bytes = [];
  for (let i = 0; i < um.length; i++) bytes.push(um.charCodeAt(i) & 0xff);
  const dec = new TextDecoder("utf-8").decode(new Uint8Array(bytes));
  return dec.indexOf("\ufffd") >= 0 ? um : dec;
}
const VERSAO_WORKER = '2026-12-03T10:00Z';

async function buscarTexto(url) {
  const r = await fetch(url, {
    headers: {
      "User-Agent": "MapaAlagamentosSP/1.0 (coleta de dados publicos CGE)",
      Accept: "text/html,application/json"
    },
    cf: { cacheTtl: 0 }
  });
  if (!r.ok) throw new Error("HTTP " + r.status + " em " + url);
  const bytes = new Uint8Array(await r.arrayBuffer());
  const txt = new TextDecoder("utf-8").decode(bytes);
  return desescapaUnicode(txt);
}

function sleep(ms) { return new Promise((res) => setTimeout(res, ms)); }

async function geocode(r, cache, bairros) {
  const sp = ", Sao Paulo, Brasil";
  const via = expandAbrev(r.via), ref = expandAbrev(r.referencia);
  const tentativas = [], pesos = [];
  if (via && r.bairro) { tentativas.push(via + ", " + r.bairro + sp); pesos.push("via+bairro"); }
  if (via) { tentativas.push(via + sp); pesos.push("via"); }
  if (ref && r.bairro) { tentativas.push(ref + ", " + r.bairro + sp); pesos.push("referencia+bairro"); }
  if (r.bairro) { tentativas.push(r.bairro + sp); pesos.push("bairro"); }

  for (let i = 0; i < tentativas.length; i++) {
    const q = tentativas[i];
    if (!cache[q]) {
      await sleep(1100); // limite do Nominatim
      const url = "https://nominatim.openstreetmap.org/search?format=jsonv2&limit=1&countrycodes=br&accept-language=pt-BR&q=" + encodeURIComponent(q);
      try {
        const arr = JSON.parse(await buscarTexto(url));
        // NAO guardar display_name: campo informativo que explodiu o arquivo com mojibake.
        cache[q] = arr && arr.length ? { lat: +arr[0].lat, lon: +arr[0].lon } : { lat: null, lon: null };
      } catch (e) {
        continue; // sem cache negativo quando a rede falha
      }
    }
    const g = cache[q];
    if (g.lat !== null && g.lat !== undefined) return { lat: g.lat, lon: g.lon, precisao: pesos[i] };
  }
  if (r.bairro && bairros[r.bairro.toUpperCase()]) {
    const b = bairros[r.bairro.toUpperCase()];
    return { lat: b.lat, lon: b.lon, precisao: "bairro" };
  }
  return { lat: null, lon: null, precisao: "" };
}

async function atualizar(env, dias, normalizaSub, datasExatas) {
  const log = [];
  const hoje = hojeBR();
  const datas = Array.isArray(datasExatas) && datasExatas.length ? datasExatas : datasBR(dias);

  // base e cache hospedados no proprio repositorio (o Worker nao tem disco)
  const baseAtual = await ghGet(env, "base.json");
  let base = [];
  if (baseAtual) {
    const conteudoBase = decodificaBase64(baseAtual.content);
    if (conteudoBase.trim().charAt(0) !== "[") {
      throw new Error("base.json nao e um JSON valido (conteudo inicia com: " + conteudoBase.trim().slice(0, 60) + ")");
    }
    base = JSON.parse(conteudoBase);
  }
  // geocache: arquivo grande pode nao vir inline pela API (>1MB) ou estar ilegivel.
  // Nesse caso comeca vazio (a coleta reconsulta o Nominatim) em vez de falhar tudo.
  let cache = {};
  const cacheAtual = await ghGet(env, "geocache.json");
  if (cacheAtual && cacheAtual.content) {
    try {
      const txtCache = decodificaBase64(cacheAtual.content);
      cache = JSON.parse(txtCache);
      // remove eventuais displays antigos e mojibake nas chaves
      for (const k of Object.keys(cache)) {
        const v = cache[k];
        if (v && v.display) delete v.display;
        const kOk = consertaMojibake(k);
        if (kOk !== k) { if (cache[kOk] === undefined) cache[kOk] = v; delete cache[k]; }
      }
    } catch (e) {
      log.push("geocache ilegivel (" + e.message + "); recomecando vazio");
      cache = {};
    }
  } else if (cacheAtual) {
    log.push("geocache grande demais para ler pela API; recomecando vazio");
  }
  const cacheAtualObj = JSON.parse(JSON.stringify(cache));
  const bairros = centrosDeBairro(base);

  const novos = [];
  let falhas = 0;

  for (const d of datas) {
    let html;
    try {
      html = await buscarTexto(cgeUrl(d));
    } catch (e) {
      log.push(d + ": falha ao acessar a CGE (" + e.message + ")");
      falhas++;
      continue;
    }
    const { registros, resumoSite } = parseCGE(html, d);
    const cT = registros.filter((r) => r.situacao === "transitavel").length;
    const cI = registros.filter((r) => r.situacao === "intransitavel").length;
    const eT = resumoSite.ativosT + resumoSite.inativosT;
    const eI = resumoSite.ativosI + resumoSite.inativosI;
    const confere = cT === eT && cI === eI;
    log.push(d + ": " + registros.length + " pts (T " + cT + "/" + eT + ", I " + cI + "/" + eI + ") " + (confere ? "[CONFERE]" : "[DIVERGENCIA]"));

    // geocodifica em paralelo: o geocode pode fazer fetch externo e ficaria lento em serie
    await Promise.all(
      registros.map(async (r) => {
        const g = await geocode(r, cache, bairros);
        r.lat = g.lat; r.lon = g.lon; r.precisao = g.precisao;
      })
    );
    novos.push(...registros);
  }

  // mojibake duplo em registros antigos ("PraÃ§a" -> "Praça") antes de mesclar
  for (const r of base) {
    for (const k of ["via", "bairro", "referencia", "sentido"]) {
      if (r[k] && /[\u00c3\u00c2][\u0080-\u00bf]/.test(r[k])) r[k] = consertaMojibake(r[k]);    }
  }
  // a base pode conter duplicatas antigas: a chave unica resolve na mescla
  const mapa = new Map(base.map((r) => [chaveUnica(r), r]));
  let inseridos = 0, atualizados = 0;
  for (const r of novos) {
    const k = chaveUnica(r);
    const antigo = mapa.get(k);
    if (!antigo) { mapa.set(k, r); inseridos++; }
    else {
      if (r.lat == null && antigo.lat != null) { r.lat = antigo.lat; r.lon = antigo.lon; r.precisao = antigo.precisao; }
      Object.assign(antigo, r); atualizados++;
    }
  }
  const baseFinal = [...mapa.values()].sort((a, b) =>
    (b.data + " " + b.horaInicio).localeCompare(a.data + " " + a.horaInicio));

  const geradoEm = new Date().toLocaleString("pt-BR", { timeZone: "America/Sao_Paulo" });
  const dadosJs =
    "/* Gerado automaticamente em " + geradoEm + " - nao editar a mao */\n" +
    "window.DADOS_ALAGAMENTOS = " + JSON.stringify({
      geradoEm: geradoEm,
      fonte: "CGE / Prefeitura de Sao Paulo (cgesp.org)",
      totalBase: baseFinal.length,
      registros: baseFinal
    }) + ";\n";

  const msg = "Atualizacao " + hoje + " (" + datas[0] + " a " + datas[datas.length - 1] + ")";
  // UM commit para os 3 arquivos: evita rajada de builds no GitHub Pages
  let infoCommit = null;
  try {
    infoCommit = await ghCommitArquivos(env, [
      { caminho: "public/dados_alagamentos.js", conteudo: escapaUnicode(dadosJs) },
      { caminho: "base.json", conteudo: jsonEscapado(baseFinal, 1) }
    ], msg);
  } catch (e) {
    // fallback: se a API Git falhar, grava arquivo por arquivo (comportamento antigo)
    log.push("commit unico falhou (" + e.message + "); usando gravacao arquivo-a-arquivo");
    await ghPut(env, "public/dados_alagamentos.js", escapaUnicode(dadosJs), msg);
    await ghPut(env, "base.json", jsonEscapado(baseFinal, 1), "Base: " + msg);
  }

  // O cache de geocodificacao so e gravado quando mudou, e DEPOIS da base.
  // Assim uma falha aqui nao desfaz a coleta e nao empurra o Worker para o limite.
  let cacheGravado = false;
  const cacheTxt = JSON.stringify(cache, null, 1);
  if (cacheTxt !== JSON.stringify(cacheAtualObj, null, 1)) {
    try {
      if (cacheTxt.length > 900000) {
        log.push("geocache com " + Math.round(cacheTxt.length / 1024) + "KB: NAO gravado (limite de seguranca)");
      } else {
      await ghPut(env, "geocache.json", cacheTxt, "Cache: " + msg);
      cacheGravado = true;
      }
    } catch (e) {
      log.push("geocache nao gravado (" + e.message + ")");
    }
  }

  // ---- verificacao pos-gravacao: a base no repositorio precisa conter o que foi coletado ----
  const conferencia = { gravado: false, registrosNoRepo: null, falta: [], erro: null };
  try {
    const baseDepois = await ghGet(env, "base.json");
    const regsRepo = baseDepois ? JSON.parse(decodificaBase64(baseDepois.content)) : [];
    const chavesRepo = new Set(regsRepo.map((r) => chaveUnica(r)));
    conferencia.registrosNoRepo = regsRepo.length;
    conferencia.gravado = regsRepo.length === baseFinal.length;
    conferencia.falta = novos.filter((r) => !chavesRepo.has(chaveUnica(r))).map((r) => r.data + " " + r.via);
    if (!conferencia.gravado || conferencia.falta.length) {
      return new Response(JSON.stringify({
        ok: false,
        erro: "gravacao incompleta: base no repositorio com " + regsRepo.length + " registros (esperado " + baseFinal.length + ")",
        conferencia: conferencia, log: log
      }), { status: 502, headers: CORS });
    }
  } catch (e) {
    conferencia.erro = e.message;
    log.push("nao foi possivel reler a base (" + e.message + ")");
  }

  const resumo = {
    ok: true,
    periodo: datas[0] + " a " + datas[datas.length - 1],
    diasVerificados: datas.length,
    falhas: falhas,
    novos: inseridos,
    atualizados: atualizados,
    totalRegistros: baseFinal.length,
    diasComChuva: new Set(baseFinal.map((r) => r.data)).size,
    semCoordenada: baseFinal.filter((r) => r.lat == null).length,
    commit: infoCommit ? infoCommit.commit.slice(0, 7) : "multi",
    cacheGravado: cacheGravado,
    conferencia: conferencia,
    build: typeof VERSAO_WORKER !== "undefined" ? VERSAO_WORKER : "",
    log: log
  };
  if (!conferencia.gravado) {
    return new Response(JSON.stringify(resumo), { status: 502, headers: CORS });
  }
  return new Response(JSON.stringify(resumo), { headers: CORS });
}

/* ---------- INMET: avisos ativos para Sao Paulo ----------
   O campo "geocodes" e uma STRING separada por virgulas (nao um array),
   entao comparamos item a item apos o split. */
function filtroSaoPaulo(p) {
  const listas = [p.hoje || [], p.futuro || []];
  const out = [];
  for (const lista of listas) {
    for (const a of lista) {
      if (!a || typeof a.geocodes !== "string") continue;
      if (a.geocodes.split(",").indexOf(IBGE_SAO_PAULO) === -1) continue;
      if (a.encerrado) continue;
      out.push({
        id: a.id,
        tipo: a.descricao || "",
        severidade: a.severidade || "",
        cor: a.aviso_cor || "",
        inicio: String(a.inicio || a.data_inicio || "").replace("T", " ").slice(0, 16),
        fim: String(a.fim || a.data_fim || "").replace("T", " ").slice(0, 16),
        riscos: Array.isArray(a.riscos) ? a.riscos.join(" ") : (a.riscos || ""),
        instrucoes: Array.isArray(a.instrucoes)
          ? a.instrucoes
          : (a.instrucoes ? [String(a.instrucoes)] : [])
        // icone do INMET (PNG base64 ~10 KB por aviso) fica fora: o painel
        // colore pela severidade, e 4 avisos dobrariam o tamanho da resposta.
      });
    }
  }
  const peso = (s) => (s === "Grande Perigo" ? 3 : s === "Perigo" ? 2 : 1);
  out.sort((a, b) => peso(b.severidade) - peso(a.severidade) || a.inicio.localeCompare(b.inicio));
  return out;
}

async function buscarAvisosInmet() {
  const r = await fetch(INMET_AVISOS, {
    headers: { "User-Agent": "MapaAlagamentosSP/1.0", Accept: "application/json" },
    cf: { cacheTtl: 0 }
  });
  if (!r.ok) throw new Error("INMET HTTP " + r.status);
  return filtroSaoPaulo(await r.json());
}

/* ---------- Defesa Civil (GeoSampa): pontos recorrentes ----------
   Mesmo algoritmo de gera_pontos_defesa_civil.js. Pontos dentro de ~60 m
   (grid 0,0006 grau) viram um unico local recorrente. O GeoSampa nao manda
   CORS, entao o calculo acontece aqui no Worker e o resultado e gravado como
   arquivo estatico no repositorio. */
const GEOSAMPA_WFS =
  "https://wfs.geosampa.prefeitura.sp.gov.br/geoserver/geoportal/wfs" +
  "?service=WFS&version=2.0.0&request=GetFeature" +
  "&typeNames=geoportal:risco_ocorrencia_alagamento" +
  "&outputFormat=application/json&srsName=EPSG:4326&count=5000";
const RAIO_CLUSTER_METROS = 60;

function montarPontosDefesaCivil(j, geradoEm, normaliza) {
  const grades = new Map();
  let semGeo = 0;
  const feats = (j && j.features) || [];
  for (const f of feats) {
    const g = f.geometry;
    if (!g || !g.coordinates) { semGeo++; continue; }
    const lon = +g.coordinates[0], lat = +g.coordinates[1];
    if (!isFinite(lat) || !isFinite(lon)) { semGeo++; continue; }
    const p = f.properties || {};
    const data = String(p.dt_ocorrencia || "").slice(0, 10);
    const k = Math.round(lat / 0.0006) + "_" + Math.round(lon / 0.0006);
    let c = grades.get(k);
    if (!c) {
      c = { lat: lat, lon: lon, n: 0, sub: {}, inicio: data, fim: data };
      grades.set(k, c);
    }
    c.n++;
    c.lat = (c.lat * (c.n - 1) + lat) / c.n;
    c.lon = (c.lon * (c.n - 1) + lon) / c.n;
    const s = normaliza(p.nm_subprefeitura);
    if (s) c.sub[s] = (c.sub[s] || 0) + 1;
    if (data) {
      if (!c.inicio || data < c.inicio) c.inicio = data;
      if (!c.fim || data > c.fim) c.fim = data;
    }
  }

  const pontos = [...grades.values()]
    .map((c) => {
      const sub = Object.keys(c.sub).sort((a, b) => c.sub[b] - c.sub[a])[0] || "";
      return {
        lat: +c.lat.toFixed(5),
        lon: +c.lon.toFixed(5),
        n: c.n,
        sub: sub,
        inicio: c.inicio || null,
        fim: c.fim || null
      };
    })
    .sort((a, b) => b.n - a.n);

  const datas = pontos.map((p) => p.fim).filter(Boolean).sort();

  return (
    "/* Gerado pelo Worker (cron) em " + geradoEm + " - nao editar a mao */\n" +
    "window.PONTOS_DEFESA_CIVIL = " +
    JSON.stringify({
      geradoEm: geradoEm,
      fonte: "GeoSampa — Defesa Civil / SIGRC (registros de alagamento)",
      url: "https://geosampa.prefeitura.sp.gov.br/",
      observacao:
        "Registros históricos e de recorrência. A atualização do GeoSampa é periódica " +
        "(carga mensal), portanto NÃO representa alagamentos em tempo real.",
      raioClusterMetros: RAIO_CLUSTER_METROS,
      totalRegistros: feats.length,
      semGeometria: semGeo,
      totalLocais: pontos.length,
      atualizadoAte: datas.length ? datas[datas.length - 1] : null,
      pontos: pontos
    }) +
    ";\n"
  );
}

async function regenerarDefesaCivil(env, normalizaSub) {
  const r = await fetch(GEOSAMPA_WFS, {
    headers: { "User-Agent": "MapaAlagamentosSP/1.0", Accept: "application/json" },
    cf: { cacheTtl: 0 }
  });
  if (!r.ok) throw new Error("GeoSampa WFS HTTP " + r.status);
  const j = await r.json();
  const geradoEm = new Date().toLocaleString("pt-BR", { timeZone: "America/Sao_Paulo" });
  const conteudo = montarPontosDefesaCivil(j, geradoEm, normalizaSub);
  const meta = JSON.parse(conteudo.slice(conteudo.indexOf("{"), conteudo.lastIndexOf("}") + 1));
  return {
    caminho: "public/pontos_defesa_civil.js",
    conteudo: conteudo,
    totalRegistros: meta.totalRegistros,
    totalLocais: meta.totalLocais,
    atualizadoAte: meta.atualizadoAte
  };
}


/* ---------- RISCO (antecipacao com base na chuva do Open-Meteo) ----------
   A CGE so publica depois que o agente de transito ve o ponto. Aqui usamos a chuva
   recente (ultima 1h e 2h) e a prevista (proximas 1h) em 8 pontos da cidade para
   estimar onde um ponto historico tem maior chance de alagar nos proximos minutos.
   NUNCA substitui o ponto confirmado: e exibido como previsao. */
const OPEN_METEO = "https://api.open-meteo.com/v1/forecast";
const GRADE_ESTACOES = [
  { nome: "Norte (Santana)", lat: -23.44464, lon: -46.65616 },
  { nome: "Centro-Sul (Vila Mariana)", lat: -23.58523, lon: -46.63800 },
  { nome: "Leste (Itaquera)", lat: -23.53500, lon: -46.46000 },
  { nome: "Leste 2 (São Mateus)", lat: -23.59500, lon: -46.45500 },
  { nome: "Centro (Sé)", lat: -23.55050, lon: -46.63330 },
  { nome: "Oeste (Perdizes)", lat: -23.53500, lon: -46.69000 },
  { nome: "Oeste 2 (Butantã)", lat: -23.56500, lon: -46.72000 },
  { nome: "Sul (Santo Amaro)", lat: -23.65554, lon: -46.70886 }
];
// quanto de chuva em 1h ja costuma produzir alagamento de via principal
const LIMIAR_MM_1H = 15;
const LIMIAR_MM_2H = 22;

function haversineKm(a, b) {
  const R = 6371, rad = Math.PI / 180;
  const dLat = (b[0] - a[0]) * rad, dLon = (b[1] - a[1]) * rad;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(a[0] * rad) * Math.cos(b[0] * rad) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}

async function chuvaGrade() {
  const lat = GRADE_ESTACOES.map((e) => e.lat).join(",");
  const lon = GRADE_ESTACOES.map((e) => e.lon).join(",");
  const u = OPEN_METEO + "?latitude=" + lat + "&longitude=" + lon +
    "&minutely_15=precipitation&forecast_days=1&past_days=1&timezone=America%2FSao_Paulo";
  const r = await fetch(u, { headers: { "User-Agent": "MapaAlagamentosSP/1.0" }, cf: { cacheTtl: 600 } });
  if (!r.ok) throw new Error("Open-Meteo HTTP " + r.status);
  const d = await r.json();
  const lista = Array.isArray(d) ? d : [d];
  const agora = new Intl.DateTimeFormat("sv-SE", { timeZone: "America/Sao_Paulo", dateStyle: "short", timeStyle: "short" })
    .format(new Date()).replace(" ", "T").slice(0, 16);
  return lista.map((p, i) => {
    const t = p.minutely_15.time, v = p.minutely_15.precipitation.map((x) => x || 0);
    let idx = -1;
    for (let k = t.length - 1; k >= 0; k--) if (t[k] <= agora) { idx = k; break; }
    if (idx < 0) idx = 0;
    const ultimas = (n) => v.slice(Math.max(0, idx - n + 1), idx + 1).reduce((a, b) => a + b, 0);
    const proximas = v.slice(idx + 1, idx + 5).reduce((a, b) => a + b, 0); // 1h
    return {
      nome: GRADE_ESTACOES[i].nome, lat: GRADE_ESTACOES[i].lat, lon: GRADE_ESTACOES[i].lon,
      mm1h: +ultimas(4).toFixed(1), mm2h: +ultimas(8).toFixed(1), previsto1h: +proximas.toFixed(1)
    };
  });
}

/* Score 0-100 para um ponto: chuva na regiao (peso maior) + peso do historico.
   historicos: quantas vezes o local alagou na base (recorrencia). */
function calculaRisco(lat, lon, estacoes, historicos) {
  if (!estacoes.length) return null;
  const perto = estacoes.map((e) => ({ e: e, km: haversineKm([lat, lon], [e.lat, e.lon]) }))
    .sort((a, b) => a.km - b.km).slice(0, 2);
  // media ponderada por distancia (1/d^2)
  let somaP = 0, somaW = 0;
  for (const p of perto) { const w = 1 / Math.max(p.km, 0.5) ** 2; somaP += w; }
  const mm1h = perto.reduce((a, p) => a + p.e.mm1h * (1 / Math.max(p.km, 0.5) ** 2), 0) / somaP;
  const mm2h = perto.reduce((a, p) => a + p.e.mm2h * (1 / Math.max(p.km, 0.5) ** 2), 0) / somaP;
  const prev = perto.reduce((a, p) => a + p.e.previsto1h * (1 / Math.max(p.km, 0.5) ** 2), 0) / somaP;
  const chuva = Math.max(mm1h / LIMIAR_MM_1H, mm2h / LIMIAR_MM_2H, 0);
  const hist = Math.min(1, Math.log1p(historicos || 0) / Math.log(40)); // ~40 registros -> 1
  // quando a chuva esta acima do limiar em toda a cidade, o historico deixa de ser
  // discriminante (tudo tende ao maximo): reduz o peso dele para nao saturar o mapa
  const uniforme = chuva > 1.0;
  const pesoHist = uniforme ? 5 : 30;
  let score = Math.round(Math.min(1, chuva) * (100 - pesoHist) + hist * pesoHist);
  if (uniforme) score = Math.min(score, 96);
  if (prev >= 5 && chuva < 0.35) score = Math.round(score * 0.6); // so previsao: rebaixa
  return {
    score: score,
    mm1h: +mm1h.toFixed(1), mm2h: +mm2h.toFixed(1), previsto1h: +prev.toFixed(1),
    regiao: perto[0].e.nome, historicos: historicos || 0,
    nivel: score >= 65 ? "alto" : score >= 40 ? "medio" : "baixo"
  };
}

/* Monta a lista de locais com risco alto a partir dos pontos historicos (Defesa Civil)
   e da base CGE (recorrencia por via). Recalculado a cada chamada. */
async function calcularRiscoGeral(env) {
  const estacoes = await chuvaGrade();
  const chuvaBairro = estacoes.some((e) => e.mm2h > 2 || e.previsto1h > 2);
  if (!chuvaBairro) {
    return { atualizadoEm: new Date().toLocaleString("pt-BR", { timeZone: "America/Sao_Paulo" }), estacoes: estacoes, locais: [], resumo: "sem chuva relevante nas proximas horas" };
  }
  // recorrencia a partir do arquivo da Defesa Civil e da base CGE
  const contagens = new Map();
  const NOME_LOCAL = new Map();
  const addChave = (lat, lon) => { const k = lat.toFixed(3) + "|" + lon.toFixed(3); contagens.set(k, (contagens.get(k) || 0) + 1); };
  try {
    const def = await ghGet(env, "public/pontos_defesa_civil.js");
    if (def) {
      const txt = decodificaBase64(def.content);
      const obj = JSON.parse(txt.slice(txt.indexOf("{"), txt.lastIndexOf("}") + 1));      (obj.pontos || []).forEach((p) => {
        const k = p.lat.toFixed(3) + "|" + p.lon.toFixed(3);
        contagens.set(k, (contagens.get(k) || 0) + (p.n || 1));
        NOME_LOCAL.set(k, (p.sub ? String(p.sub) : "Ponto recorrente") + " · " + (p.n || 1) + " registro(s)");
      });
    }
  } catch (e) { /* segue so com a base CGE */ }
  let base = [];
  try {
    const b = await ghGet(env, "base.json");
    if (b) base = JSON.parse(decodificaBase64(b.content));
  } catch (e) { /* sem base: usa so a defesa civil */ }

  const locais = [];
  for (const [k, n] of contagens) {
    const [lat, lon] = k.split("|").map(Number);
    const r = calculaRisco(lat, lon, estacoes, n);
    if (r && r.nivel === "alto") locais.push(Object.assign({ lat: lat, lon: lon, local: NOME_LOCAL.get(k) || "Ponto recorrente", fonte: "Defesa Civil (historico)" }, r));
  }
  for (const b of base) {
    if (b.lat == null) continue;
    const r = calculaRisco(b.lat, b.lon, estacoes, 1);
    if (r && r.nivel === "alto") locais.push(Object.assign({ lat: b.lat, lon: b.lon, via: b.via, bairro: b.bairro, fonte: "CGE (historico)" }, r));
  }
  locais.sort((a, b) => b.score - a.score);
  const cortados = locais.filter((l, i, arr) => !arr.some((o) => o !== l && haversineKm([l.lat, l.lon], [o.lat, o.lon]) < 0.15 && o.score >= l.score));
  const maxChuva = estacoes.reduce((a, e) => (e.mm2h > a.mm2h ? e : a), estacoes[0]);
  return {
    atualizadoEm: new Date().toLocaleString("pt-BR", { timeZone: "America/Sao_Paulo" }),
    estacoes: estacoes,
    locais: cortados.slice(0, 120),
    resumo: "chuva de " + maxChuva.mm2h + " mm em 2h — " + maxChuva.nome + " · " + cortados.length + " local(is) com risco alto"
  };
}

/* ---------- verificacao automatica da base publicada ----------
   Confere o que o navegador vai realmente carregar (public/dados_alagamentos.js) contra a base.
   Retorna { ok, problemas: [] } — usado pelo /status, pelo /verificar e pelo cron. */
async function verificarPublicacao(env) {
  const problemas = [];
  let base = null, dados = null;
  try {
    const a = await ghGet(env, "base.json");
    base = a ? JSON.parse(decodificaBase64(a.content)) : null;
    if (!base) problemas.push("base.json nao encontrado");
  } catch (e) {
    problemas.push("base.json ilegivel: " + e.message);
  }
  try {
    const d = await ghGet(env, "public/dados_alagamentos.js");
    if (!d) problemas.push("public/dados_alagamentos.js nao encontrado");
    else {
      const txt = decodificaBase64(d.content);
      dados = JSON.parse(txt.slice(txt.indexOf("{"), txt.lastIndexOf("};") + 1));
      if (/[\u00c3\u00c2][\u0080-\u00bf]/.test(txt)) problemas.push("texto corrompido (mojibake) em dados_alagamentos.js");
    }
  } catch (e) {
    problemas.push("dados_alagamentos.js ilegivel: " + e.message);
  }
  if (base && dados) {
    const regs = dados.registros || [];
    if (base.length !== regs.length) problemas.push("base com " + base.length + " registros, pagina com " + regs.length);
    const naBase = new Set(base.map((r) => chaveUnica(r)));
    const naPagina = new Set(regs.map((r) => chaveUnica(r)));
    const faltando = [...naBase].filter((k) => !naPagina.has(k));
    if (faltando.length) problemas.push(faltando.length + " registro(s) da base nao estao na pagina (ex.: " + faltando[0] + ")");
    const ultimaBase = base.map((r) => r.data).sort().pop();
    const ultimaPagina = regs.map((r) => r.data).sort().pop();
    if (ultimaBase !== ultimaPagina) problemas.push("ultima data diferente: base " + ultimaBase + " / pagina " + ultimaPagina);
  }
  return {
    ok: problemas.length === 0,
    problemas: problemas,
    base: base ? { total: base.length, dias: new Set(base.map((r) => r.data)).size, ultimaData: base.map((r) => r.data).sort().pop() } : null,
    pagina: dados ? { total: (dados.registros || []).length, geradoEm: dados.geradoEm } : null,
    verificadoEm: new Date().toLocaleString("pt-BR", { timeZone: "America/Sao_Paulo" })
  };
}

/* ---------- worker ---------- */
/* Cron Trigger (Settings > Trigger Events > Cron Triggers, ex.: "0 22 * * *").
   Atualiza os 3 dias mais recentes sem precisar de clique. */
/* Ha risco de chuva agora? Usado para decidir se o ciclo de 10 min deve coletar.
   Evita gastar fetch no CGE em dias secos e mantem o ritmo quando chove. */
async function estaChovendo(env) {
  const motivos = [];
  try {
    const avisos = await buscarAvisosInmet();
    const graves = (avisos || []).filter((a) => a.severidade === "Perigo" || a.severidade === "Grande Perigo");
    if (graves.length) motivos.push("INMET: " + graves[0].severidade);
  } catch (e) { /* sem aviso: segue com a chuva */ }
  try {
    const estacoes = await chuvaGrade();
    const max2h = Math.max(...estacoes.map((e) => e.mm2h));
    const maxPrev = Math.max(...estacoes.map((e) => e.previsto1h));
    if (max2h >= 2) motivos.push("chuva medida " + max2h + "mm/2h");
    if (maxPrev >= 2) motivos.push("chuva prevista " + maxPrev + "mm");
  } catch (e) { /* sem chuva: decide pelo INMET */ }
  return { chovendo: motivos.length > 0, motivos: motivos };
}

async function executarCron(event, env, deps) {
  if (!env.GITHUB_TOKEN) return;
  // cron horario/diario: event.cron traz a expressao. O ciclo rapido e o "*/10 * * * *".
  const expressao = String((event && event.cron) || "");
  const cicloRapido = expressao.indexOf("*/10") >= 0;
  if (cicloRapido) {
    const chuva = await estaChovendo(env);
    if (!chuva.chovendo) {
      console.log("cron 10min: sem chuva (" + (chuva.motivos.join(", ") || "seco") + "), sem coleta");
      return { pulado: true, motivo: "sem chuva", motivos: chuva.motivos };
    }
    console.log("cron 10min: coletando (" + chuva.motivos.join(", ") + ")");
  }
  const normaliza = (deps && deps.normalizaSub) || normalizaSub;
  let res = null;
  try {
    res = await atualizar(env, cicloRapido ? 2 : 3, normaliza);
    console.log("cron: " + JSON.stringify(res).slice(0, 400));
  } catch (e) {
    console.log("cron CGE falhou: " + (e && e.message));
  }

  // Defesa Civil: regera os locais recorrentes depois da CGE. Se falhar, nao
  // derruba o cron (o arquivo antigo continua valido, so que mais velho).
  // No ciclo de 10 min NAO regera: a fonte (GeoSampa) e mensal e o arquivo ja esta bom.
  let defesa = null;
  if (cicloRapido) {
    defesa = { pulado: true };
  } else try {
    const d = await regenerarDefesaCivil(env, normaliza);
    if (res && res.commit) {
      // a CGE gravou os arquivos e o cache no mesmo commit; sobrescrever o
      // cache aqui apagaria o resultado da coleta geocodificada do dia.
      const msg = "Defesa Civil " + hojeBR() + " (GeoSampa)";
      try {
        await ghCommitArquivos(env, [{ caminho: d.caminho, conteudo: d.conteudo }], msg);
      } catch (e) {
        await ghPut(env, d.caminho, d.conteudo, msg);
      }
    } else {
      await ghCommitArquivos(env, [{ caminho: d.caminho, conteudo: d.conteudo }],
        "Defesa Civil " + hojeBR() + " (GeoSampa)");
    }
    defesa = { totalRegistros: d.totalRegistros, totalLocais: d.totalLocais, atualizadoAte: d.atualizadoAte };
    console.log("cron defesa civil: " + JSON.stringify(defesa));
  } catch (e) {
    console.log("cron defesa civil falhou: " + (e && e.message));
  }
  // verificacao final: se a pagina nao refletir a base, o /status passa a acusar
  let verificacao = null;
  try {
    verificacao = await verificarPublicacao(env);
    console.log("cron verificacao: " + (verificacao.ok ? "ok" : verificacao.problemas.join(" ; ")));
  } catch (e) {
    console.log("cron verificacao falhou: " + (e && e.message));
  }
  return { cge: res, defesa: defesa, verificacao: verificacao };
}

// mantido tambem como export nomeado (compatibilidade)
export async function scheduled(event, env) {
  return executarCron(event, env);
}

export default {
  async scheduled(event, env, ctx, deps) {
    return executarCron(event, env, deps);
  },

  async fetch(request, env) {
    const url = new URL(request.url);

    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: CORS });
    }

    try {
      // proxy CORS (usado pelos pontos novos quando falta coordenada, e pela CGE do navegador)
      if (url.pathname === "/proxy") {
        const alvo = url.searchParams.get("url");
        if (!alvo) return new Response("Falta ?url=", { status: 400, headers: CORS });
        const host = new URL(alvo).hostname;
        if (!HOSTS_PERMITIDOS.includes(host)) {
          return new Response("Host nao permitido: " + host, { status: 403, headers: CORS });
        }
        const r = await fetch(alvo, {
          headers: { "User-Agent": "MapaAlagamentosSP/1.0", Accept: "text/html,application/json" }
        });
        return new Response(r.body, {
          status: r.status,
          headers: Object.assign({}, CORS, {
            "Content-Type": r.headers.get("Content-Type") || "text/plain; charset=utf-8"
          })
        });
      }

      // avisos INMET ativos para Sao Paulo (usado pelo painel do mapa)
      if (url.pathname === "/avisos") {
        try {
          const avisos = await buscarAvisosInmet();
          return new Response(JSON.stringify({
            ok: true,
            municipio: "São Paulo (SP) — IBGE " + IBGE_SAO_PAULO,
            consultadoEm: new Date().toLocaleString("pt-BR", { timeZone: "America/Sao_Paulo" }),
            total: avisos.length,
            avisos: avisos
          }), {
            status: 200,
            headers: Object.assign({ "Content-Type": "application/json", "Cache-Control": "public, max-age=300" }, CORS)
          });
        } catch (e) {
          return new Response(JSON.stringify({ ok: false, erro: "INMET: " + (e && e.message), avisos: [] }), {
            status: 502,
            headers: Object.assign({ "Content-Type": "application/json" }, CORS)
          });
        }
      }

      // status da base
      if (url.pathname === "/" || url.pathname === "/status") {
        // diagnostico honesto: qualquer falha aparece aqui, nao fica silenciosa
        const diag = {
          ok: true,
          build: typeof VERSAO_WORKER !== "undefined" ? VERSAO_WORKER : "",
          tokenConfigurado: !!env.TOKEN_ATUALIZACAO,
          githubConfigurado: !!env.GITHUB_TOKEN,
          base: { arquivo: "base.json", total: null, dias: null, ultimaData: null, erro: null },
          dados: { arquivo: "public/dados_alagamentos.js", existe: null, erro: null }
        };
        try {
          const baseArq = await ghGet(env, "base.json");
          if (baseArq) {
            const txt = decodificaBase64(baseArq.content);
            const b = JSON.parse(txt);
            diag.base.total = b.length;
            diag.base.dias = new Set(b.map((r) => r.data)).size;
            const datas = b.map((r) => r.data).filter(Boolean).sort();
            diag.base.ultimaData = datas[datas.length - 1] || null;
            diag.base.mojibake = /[\u00c3\u00c2][\u0080-\u00bf]/.test(txt);
            diag.base.escapesDuplos = (txt.match(/\\u00c3|\\u00c2/g) || []).length;
          } else {
            diag.base.erro = "arquivo nao encontrado no repositorio";
          }
        } catch (e) {
          diag.base.erro = String(e && e.message);
        }
        try {
          const dadosArq = await ghGet(env, "public/dados_alagamentos.js");
          diag.dados.existe = !!dadosArq;
          if (dadosArq) {
            const txt = decodificaBase64(dadosArq.content);
            const m = txt.match(/geradoEm\W+([^"]+)"/);
            diag.dados.geradoEm = m ? m[1] : null;
            const q = txt.match(/\"totalBase\":(\d+)/);
            diag.dados.registros = q ? Number(q[1]) : null;
            diag.dados.mojibake = /[\u00c3\u00c2][\u0080-\u00bf]/.test(txt);
          }
        } catch (e) {
          diag.dados.erro = String(e && e.message);
        }
        // base e dados precisam estar coerentes
        diag.sincronizado = diag.base.total != null && diag.dados.registros != null && diag.base.total === diag.dados.registros;
        if (diag.base.erro || diag.dados.erro || !diag.sincronizado) diag.ok = false;
        // resumo legivel para conferir de relance
        let ver = null;
        try { ver = await verificarPublicacao(env); } catch (e) { ver = { ok: false, problemas: ["verificacao falhou: " + e.message] }; }
        diag.verificacao = ver;
        if (!ver.ok) { diag.ok = false; diag.sincronizado = false; }
        diag.resumo = (ver.ok ? "OK: " : "ATENCAO: ") + (ver.base ? ver.base.total + " registros / " + ver.base.dias + " dias, ate " + ver.base.ultimaData : "base ilegivel") +
          " | pagina " + (ver.pagina ? ver.pagina.total + " registros (gerado " + ver.pagina.geradoEm + ")" : "ilegivel") +
          (ver.problemas.length ? " | " + ver.problemas.join(" ; ") : " | tudo sincronizado");
        diag.total = diag.base.total;
        diag.dias = diag.base.dias;
        return new Response(JSON.stringify(diag), { headers: Object.assign({ "Content-Type": "application/json" }, CORS) });
      }

      // risco de alagamento (previsao a partir da chuva; nao e registro confirmado)
      if (url.pathname === "/risco") {
        try {
          const risco = await calcularRiscoGeral(env);
          return new Response(JSON.stringify(Object.assign({ ok: true }, risco)), {
            headers: Object.assign({ "Content-Type": "application/json", "Cache-Control": "public, max-age=300" }, CORS)
          });
        } catch (e) {
          return new Response(JSON.stringify({ ok: false, erro: String(e && e.message), locais: [] }), {
            status: 503, headers: Object.assign({ "Content-Type": "application/json" }, CORS)
          });
        }
      }

      // verificacao manual (e usada pelo cron)
      if (url.pathname === "/verificar") {
        const ver = await verificarPublicacao(env);
        return new Response(JSON.stringify(ver), { status: ver.ok ? 200 : 500, headers: Object.assign({ "Content-Type": "application/json" }, CORS) });
      }

      // atualizacao
      if (url.pathname === "/atualizar" && request.method === "POST") {
        const token = request.headers.get("x-token") || url.searchParams.get("token") || "";
        if (!env.TOKEN_ATUALIZACAO) {
          return new Response(JSON.stringify({ erro: "TOKEN_ATUALIZACAO nao configurado no Worker" }), { status: 500, headers: CORS });
        }
        if (token !== env.TOKEN_ATUALIZACAO) {
          return new Response(JSON.stringify({ erro: "Senha invalida" }), { status: 401, headers: CORS });
        }
        if (!env.GITHUB_TOKEN) {
          return new Response(JSON.stringify({ erro: "GITHUB_TOKEN nao configurado no Worker" }), { status: 500, headers: CORS });
        }
        let dias = 3;
        let datasExatas = null;
        let log_corpo = null;
        try {
          const corpo = await request.json();
          if (corpo && corpo.dias) dias = Math.max(1, Math.min(60, Number(corpo.dias)));
          if (corpo && corpo.dataInicio) {
            // intervalo FECHADO entre dataInicio e dataFim (padrao: hoje), limite de 30 dias
            const paraBR = (v) => {
              const s = String(v).trim();
              const iso = s.match(/^(\d{4})-(\d{2})-(\d{2})$/);
              return iso ? iso[3] + "/" + iso[2] + "/" + iso[1] : s;
            };
            const fim = paraBR(corpo.dataFim || hojeBR());
            const ini = paraBR(corpo.dataInicio);
            const conv = (br) => { const p = br.split("/"); return new Date(Date.UTC(+p[2], +p[1] - 1, +p[0], 12)); };
            const di = conv(ini), df = conv(fim);
            if (isNaN(di) || isNaN(df) || df < di) {
              return new Response(JSON.stringify({ erro: "Intervalo de datas invalido" }), { status: 400, headers: CORS });
            }
            const n = Math.round((df - di) / 86400000) + 1;
            if (n > 30) {
              return new Response(JSON.stringify({ erro: "Intervalo maximo de 30 dias" }), { status: 400, headers: CORS });
            }
            datasExatas = datasAte(fim, n);   // do mais antigo para o mais recente
          }
        } catch (e) { log_corpo = String((e && e.message) || e); }

        const res = await atualizar(env, dias, null, datasExatas);
        if (res instanceof Response) return res;
        if (log_corpo) res.avisoCorpo = log_corpo;
        return new Response(JSON.stringify(res), { headers: Object.assign({ "Content-Type": "application/json" }, CORS) });
      }

      return new Response(JSON.stringify({ erro: "Rota nao encontrada" }), { status: 404, headers: CORS });
    } catch (e) {
      return new Response(JSON.stringify({ erro: String(e && e.message) }), { status: 500, headers: CORS });
    }
  }
};
