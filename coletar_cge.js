#!/usr/bin/env node
/*
 * Coletor de Alagamentos CGE - Sao Paulo
 * Uso: node coletar_cge.js [dd/mm/aaaa|aaaa-mm-dd ...]
 * Sem argumentos: coleta o dia de hoje (fuso America/Sao_Paulo).
 *
 * Fluxo: baixa a pagina da CGE -> interpreta os pontos -> geocodifica
 * (Nominatim/OSM com cache; se o ambiente bloquear, usa a coordenada do bairro
 * ja conhecida na base) -> grava base_alagamentos.json e dados_alagamentos.js.
 *
 * Sem dependencias externas (apenas modulos nativos do Node).
 */
const https = require("https");
const fs = require("fs");
const path = require("path");

const DIR = __dirname;
const BASE_FILE = path.join(DIR, "base_alagamentos.json");
const CACHE_FILE = path.join(DIR, "geocache.json");
const DADOS_FILE = path.join(DIR, "dados_alagamentos.js");
const UA = "MapaAlagamentosSP/1.0 (coleta de dados publicos CGE)";
const CGE_URL = (d) =>
  "https://www.cgesp.org/v3/alagamentos.jsp?dataBusca=" +
  encodeURIComponent(d) + "&enviaBusca=Buscar";

const ABREV = {
  R: "Rua", AV: "Avenida", PTE: "Ponte", PC: "Praca", VD: "Viaduto",
  TN: "Tunel", EST: "Estrada", AL: "Alameda", MARG: "Marginal",
  RDV: "Rodovia", DR: "Doutor", GAL: "General", PRES: "Presidente",
  CONS: "Conselheiro", MAJ: "Major", CD: "Conde", CAP: "Capitao",
  ENG: "Engenheiro", PDE: "Padre"
};

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

function get(url, headers, timeout) {
  return new Promise((resolve, reject) => {
    const req = https.get(url, { headers: headers || { "User-Agent": UA }, timeout: timeout || 30000 }, (r) => {
      if (r.statusCode !== 200) {
        r.resume();
        return reject(new Error("HTTP " + r.statusCode + " em " + url));
      }
      let d = "";
      r.setEncoding("utf8");
      r.on("data", (c) => (d += c));
      r.on("end", () => resolve(d));
    });
    req.on("timeout", () => { req.destroy(); reject(new Error("Timeout em " + url)); });
    req.on("error", reject);
  });
}

function strip(s) {
  return String(s).replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
}

function expandAbrev(s) {
  if (!s) return "";
  return s.replace(/\b([A-Z]+)\b/g, (w) => ABREV[w] || w);
}

/* ---- interpretacao da pagina da CGE ---- */
function parseCGE(html, dataBR) {
  const h = html.replace(/\r/g, "");
  const iso = brParaIso(dataBR);
  const zonas = [...h.matchAll(/<h1 class="tit-bairros">([^<]+)<\/h1>/g)]
    .map((m) => ({ nome: m[1].trim(), idx: m.index }));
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
        // horario de fim pode estar vazio (ponto ainda ativo no momento do registro)
        const hm = linhasLoc[0].match(/De\s+(\d{1,2}:\d{2})(?:\s+a\s+(\d{1,2}:\d{2}))?/i);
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
          bairro: bairro,
          via: strip(linhasLoc[1] || ""),
          sentido: sentido,
          referencia: ref,
          lat: null, lon: null, precisao: "",
          fonte: "CGE / Prefeitura de São Paulo",
          link: CGE_URL(dataBR)
        });
      });
    });
  });
  const t = [...h.matchAll(/Transit[áa]veis = (\d+) pts/g)].map((m) => +m[1]);
  const n = [...h.matchAll(/Intransit[áa]veis = (\d+) pts/g)].map((m) => +m[1]);
  return {
    registros: regs,
    resumoSite: { ativosT: t[0] || 0, ativosI: n[0] || 0, inativosT: t[1] || 0, inativosI: n[1] || 0 }
  };
}

function brParaIso(d) {
  const m = d.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
  if (m) return m[3] + "-" + m[2].padStart(2, "0") + "-" + m[1].padStart(2, "0");
  const m2 = d.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (m2) return d;
  throw new Error("Data invalida: " + d);
}

/* ---- geocodificacao (Nominatim / OpenStreetMap) ---- */
function carregarJson(arquivo, padrao) {
  try { return JSON.parse(fs.readFileSync(arquivo, "utf8")); }
  catch (e) { return padrao; }
}

// coordenadas de bairro aprendidas na base (fallback quando o Nominatim nao responde)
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

async function geocode(r, cache) {
  const sp = ", Sao Paulo, Brasil";
  const via = expandAbrev(r.via), ref = expandAbrev(r.referencia);
  const tentativas = [];
  if (via && r.bairro) tentativas.push(via + ", " + r.bairro + sp);
  if (via) tentativas.push(via + sp);
  if (ref && r.bairro) tentativas.push(ref + ", " + r.bairro + sp);
  if (r.bairro) tentativas.push(r.bairro + sp);
  const pesos = ["via+bairro", "via", "referencia+bairro", "bairro"];
  for (let i = 0; i < tentativas.length; i++) {
    const q = tentativas[i];
    if (!cache[q]) {
      await sleep(1100); // limite do Nominatim: 1 req/segundo
      const url = "https://nominatim.openstreetmap.org/search?format=jsonv2&limit=1&countrycodes=br&accept-language=pt-BR&q=" + encodeURIComponent(q);
      try {
        const body = await get(url, { "User-Agent": UA, "Accept": "application/json" }, 15000);
        const arr = JSON.parse(body);
        cache[q] = arr && arr.length ? { lat: +arr[0].lat, lon: +arr[0].lon, display: arr[0].display_name } : { lat: null, lon: null };
      } catch (e) {
        console.warn("  geocode nao disponivel (" + q + "): " + e.message);
        return { lat: null, lon: null, precisao: "" }; // sem rede para o Nominatim: nao guarda cache negativo
      }
    }
    const g = cache[q];
    if (g.lat !== null && g.lat !== undefined) return { lat: g.lat, lon: g.lon, precisao: pesos[i] };
  }
  return { lat: null, lon: null, precisao: "" };
}

/* ---- fluxo principal ---- */
function hojeBR() {
  return new Intl.DateTimeFormat("pt-BR", { timeZone: "America/Sao_Paulo" }).format(new Date());
}

function chaveUnica(r) {
  return [r.data, r.horaInicio, r.via, r.referencia, r.sentido].join("|").toLowerCase();
}

async function main() {
  const datasBR = process.argv.slice(2).map((a) => (a.match(/^\d{4}-\d{2}-\d{2}$/)
    ? a.slice(8, 10) + "/" + a.slice(5, 7) + "/" + a.slice(0, 4)
    : a));
  if (!datasBR.length) datasBR.push(hojeBR());

  const base = carregarJson(BASE_FILE, []);
  const cache = carregarJson(CACHE_FILE, {});
  const bairros = centrosDeBairro(base);
  const novos = [];
  let falhas = 0;

  for (const d of datasBR) {
    console.log("=== Coletando " + d + " ===");
    let html;
    try { html = await get(CGE_URL(d), null, 45000); }
    catch (e) { console.error("Falha ao acessar a CGE: " + e.message); falhas++; continue; }

    const { registros, resumoSite } = parseCGE(html, d);
    const cT = registros.filter((r) => r.situacao === "transitavel").length;
    const cI = registros.filter((r) => r.situacao === "intransitavel").length;
    const esperadoT = resumoSite.ativosT + resumoSite.inativosT;
    const esperadoI = resumoSite.ativosI + resumoSite.inativosI;
    console.log("  lidos: " + registros.length + " pts (transitaveis " + cT + ", intransitaveis " + cI + ")");
    console.log("  resumo oficial do site: transitaveis " + esperadoT + ", intransitaveis " + esperadoI +
      (cT === esperadoT && cI === esperadoI ? "  [CONFERE]" : "  [DIVERGENCIA - conferir parse]"));

    for (const r of registros) {
      const g = await geocode(r, cache);
      r.lat = g.lat; r.lon = g.lon; r.precisao = g.precisao;
      if (r.lat == null && r.bairro && bairros[r.bairro.toUpperCase()]) {
        // fallback: centroide do bairro a partir dos pontos ja conhecidos
        r.lat = bairros[r.bairro.toUpperCase()].lat;
        r.lon = bairros[r.bairro.toUpperCase()].lon;
        r.precisao = "bairro";
      }
      if (r.lat == null) console.log("  sem coordenada: " + r.via + " (" + r.bairro + ")");
    }
    novos.push(...registros);
  }

  // mescla sem duplicar (atualiza coordenadas existentes se a nova for melhor)
  const mapa = new Map(base.map((r) => [chaveUnica(r), r]));
  let inseridos = 0, atualizados = 0;
  for (const r of novos) {
    const k = chaveUnica(r);
    const antigo = mapa.get(k);
    if (!antigo) { mapa.set(k, r); inseridos++; }
    else {
      // mesma fonte (CGE): atualiza os campos, preservando coordenada se a nova falhar
      if (r.lat == null && antigo.lat != null) { r.lat = antigo.lat; r.lon = antigo.lon; r.precisao = antigo.precisao; }
      Object.assign(antigo, r); atualizados++;
    }
  }
  const baseFinal = [...mapa.values()].sort((a, b) =>
    (b.data + " " + b.horaInicio).localeCompare(a.data + " " + a.horaInicio));

  fs.writeFileSync(BASE_FILE, JSON.stringify(baseFinal, null, 1), "utf8");
  fs.writeFileSync(CACHE_FILE, JSON.stringify(cache, null, 1), "utf8");
  const geradoEm = new Date().toLocaleString("pt-BR", { timeZone: "America/Sao_Paulo" });
  fs.writeFileSync(DADOS_FILE,
    "/* Gerado automaticamente por coletar_cge.js em " + geradoEm + " - nao editar a mao */\n" +
    "window.DADOS_ALAGAMENTOS = " + JSON.stringify({
      geradoEm: geradoEm,
      fonte: "CGE / Prefeitura de Sao Paulo (cgesp.org)",
      totalBase: baseFinal.length,
      registros: baseFinal
    }) + ";\n", "utf8");

  const semGeo = baseFinal.filter((r) => r.lat == null).length;
  console.log("\nBase: " + baseFinal.length + " registros (" + inseridos + " novos, " + atualizados + " atualizados)");
  console.log("Sem coordenada: " + semGeo);
  console.log("Arquivos: " + BASE_FILE + " | " + DADOS_FILE);
  if (falhas) process.exitCode = 2;
}

main().catch((e) => { console.error(e); process.exit(1); });
