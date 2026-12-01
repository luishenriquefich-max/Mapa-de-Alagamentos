#!/usr/bin/env node
/*
 * Servidor do Mapa de Alagamentos de Sao Paulo
 * - Serve a pagina map.html (Leaflet) e os dados public/dados_alagamentos.js
 * - API autenticada para ATUALIZAR a base sob solicitacao (POST /api/atualizar)
 *
 * Variaveis de ambiente aceitas:
 *   PORT                porta (padrao 3000; o NoCode costuma injetar a porta)
 *   TOKEN_ATUALIZACAO   senha para o botao "Atualizar dados" (padrao: gerada abaixo)
 *   DIAS_ATUALIZACAO    quantos dias para tras verificar ao atualizar (padrao 14)
 *   GITHUB_TOKEN        token do GitHub + GITHUB_REPO (ex.: usuario/mapa-alagamentos-sp)
 *                       -> opcional: grava a base de volta no repositorio
 */
const http = require("http");
const https = require("https");
const fs = require("fs");
const path = require("path");
const { execFileSync } = require("child_process");

const DIR = __dirname;
const PUB = path.join(DIR, "public");
const BASE_FILE = path.join(PUB, "base.json");
const DADOS_FILE = path.join(PUB, "dados_alagamentos.js");
const CACHE_FILE = path.join(DIR, "geocache.json");
const COLETOR = path.join(DIR, "coletar_cge.js");

const PORT = Number(process.env.PORT) || 3000;
const DIAS = Number(process.env.DIAS_ATUALIZACAO) || 14;
const TOKEN_PADRAO = "alag-sp-" + require("crypto").randomBytes(4).toString("hex");
const TOKEN = process.env.TOKEN_ATUALIZACAO || TOKEN_PADRAO;
const GH_TOKEN = process.env.GITHUB_TOKEN || "";
const GH_REPO = process.env.GITHUB_REPO || "";
const BRANCH = process.env.GITHUB_BRANCH || "main";

if (!process.env.TOKEN_ATUALIZACAO) {
  console.log("[AVISO] TOKEN_ATUALIZACAO nao definido. Senha provisoria desta sessao: " + TOKEN_PADRAO);
  console.log("[AVISO] Defina a variavel TOKEN_ATUALIZACAO no NoCode para uma senha fixa.");
}

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".png": "image/png",
  ".svg": "image/svg+xml",
  ".ico": "image/x-icon"
};

let atualizando = false;

/* ---------- coleta ---------- */
function hojeBR() {
  const p = new Intl.DateTimeFormat("pt-BR", { timeZone: "America/Sao_Paulo" }).format(new Date());
  return p; // dd/mm/aaaa
}
function ddmmaaaMenos(dias) {
  const hoje = new Date(); // instante atual; converte no fuso de SP via Intl
  const iso = new Intl.DateTimeFormat("en-CA", { timeZone: "America/Sao_Paulo" }).format(hoje); // aaaa-mm-dd
  const [a, m, d] = iso.split("-").map(Number);
  const dt = new Date(Date.UTC(a, m - 1, d));
  dt.setUTCDate(dt.getUTCDate() - dias);
 const dd = String(dt.getUTCDate()).padStart(2, "0");
  const mm = String(dt.getUTCMonth() + 1).padStart(2, "0");
  return dd + "/" + mm + "/" + dt.getUTCFullYear();
}
function coletar(datasBR) {
  return execFileSync(process.execPath, [COLETOR].concat(datasBR), {
    cwd: DIR,
    env: Object.assign({}, process.env, { HTTPS_PROXY: "", HTTP_PROXY: "", https_proxy: "", http_proxy: "" }),
    encoding: "utf8",
    timeout: 15 * 60000,
    maxBuffer: 32 * 1024 * 1024
  });
}

/* ---------- opcional: gravar a base no GitHub ---------- */
function putGitHub(arquivoLocal, caminhoRepo, mensagem) {
  return new Promise((resolve, reject) => {
    if (!GH_TOKEN || !GH_REPO) return resolve("ignorado (GITHUB_TOKEN/GITHUB_REPO ausentes)");
    const conteudo = Buffer.from(fs.readFileSync(arquivoLocal)).toString("base64");
    const api = "/repos/" + GH_REPO + "/contents/" + caminhoRepo;
    const hdr = {
      Authorization: "Bearer " + GH_TOKEN,
      "User-Agent": "mapa-alagamentos-sp",
      Accept: "application/vnd.github+json"
    };
    const pegarSha = () => new Promise((res) => {
      https.get({ hostname: "api.github.com", path: api + "?ref=" + BRANCH, headers: hdr }, (r) => {
        let d = ""; r.on("data", (c) => (d += c)); r.on("end", () => {
          try { res(JSON.parse(d).sha || null); } catch (e) { res(null); }
        });
      }).on("error", () => res(null));
    });
    pegarSha().then((sha) => {
      const body = JSON.stringify({ message: mensagem, content: conteudo, branch: BRANCH, sha: sha || undefined });
      const req = https.request({ hostname: "api.github.com", path: api, method: "PUT",
        headers: Object.assign({ "Content-Type": "application/json", "Content-Length": Buffer.byteLength(body) }, hdr) },
        (r) => { let d = ""; r.on("data", (c) => (d += c)); r.on("end", () => {
          if (r.statusCode >= 200 && r.statusCode < 300) resolve("enviado ao GitHub");
          else reject(new Error("GitHub " + r.statusCode + ": " + d.slice(0, 300)));
        }); });
      req.on("error", reject);
      req.write(body); req.end();
    });
  });
}

/* ---------- utilidades HTTP ---------- */
function json(res, code, obj) {
  const b = JSON.stringify(obj);
  res.writeHead(code, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
  res.end(b);
}
function servir(arquivo, res) {
  fs.readFile(arquivo, (err, buf) => {
    if (err) { res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" }); res.end("Nao encontrado"); return; }
    const ext = path.extname(arquivo).toLowerCase();
    const tipo = MIME[ext] || "application/octet-stream";
    const cache = ext === ".html" || ext === ".js" ? "no-cache" : "public, max-age=3600";
    res.writeHead(200, { "Content-Type": tipo, "Cache-Control": cache, "Access-Control-Allow-Origin": "*" });
    res.end(buf);
  });
}
function corpo(req) {
  return new Promise((resolve, reject) => {
    let d = "";
    req.on("data", (c) => { d += c; if (d.length > 1e6) req.destroy(); });
    req.on("end", () => { try { resolve(d ? JSON.parse(d) : {}); } catch (e) { reject(e); } });
    req.on("error", reject);
  });
}

/* ---------- servidor ---------- */
const srv = http.createServer(async (req, res) => {
  const url = new URL(req.url, "http://localhost");
  const rota = url.pathname;

  if (rota === "/health" || rota === "/healthz") return json(res, 200, { ok: true, atualizando: atualizando });

  if (rota === "/api/status") {
    let total = 0, geradoEm = null, dias = 0;
    try {
      const b = JSON.parse(fs.readFileSync(BASE_FILE, "utf8"));
      total = b.length;
      dias = new Set(b.map((r) => r.data)).size;
      geradoEm = fs.statSync(DADOS_FILE).mtime.toLocaleString("pt-BR", { timeZone: "America/Sao_Paulo" });
    } catch (e) { /* base ainda nao existe */ }
    return json(res, 200, { total: total, dias: dias, geradoEm: geradoEm, atualizando: atualizando, tokenPadrao: !process.env.TOKEN_ATUALIZACAO });
  }

  if (rota === "/api/atualizar") {
    if (req.method !== "POST") return json(res, 405, { erro: "Use POST" });
    const token = req.headers["x-token"] || url.searchParams.get("token") || "";
    if (token !== TOKEN) return json(res, 401, { erro: "Senha invalida" });
    if (atualizando) return json(res, 409, { erro: "Ja existe uma atualizacao em andamento. Aguarde o termino." });
    atualizando = true;
    const de = ddmmaaaMenos(DIAS), ate = hojeBR();
    const datas = [];
    const [dA, mA, aA] = de.split("/").map(Number);
    const [dB, mB, aB] = ate.split("/").map(Number);
    for (let t = Date.UTC(aA, mA - 1, dA); t <= Date.UTC(aB, mB - 1, dB); t += 86400000) {
      const x = new Date(t);
      datas.push(String(x.getUTCDate()).padStart(2, "0") + "/" + String(x.getUTCMonth() + 1).padStart(2, "0") + "/" + x.getUTCFullYear());
    }
    console.log("[atualizar] verificando " + datas.length + " dias: " + de + " a " + ate);
    let log = "";
    try {
      log = coletar(datas);
      console.log(log.trim());
      // regrava os arquivos na base do servidor
      fs.copyFileSync(path.join(DIR, "dados_alagamentos.js"), DADOS_FILE);
      fs.copyFileSync(path.join(DIR, "base_alagamentos.json"), BASE_FILE);
      let gh = "nao configurado";
      try {
        gh = await putGitHub(DADOS_FILE, "public/dados_alagamentos.js", "Atualizacao automatica do mapa: " + ate);
        await putGitHub(BASE_FILE, "public/base.json", "Atualizacao automatica da base: " + ate);
      } catch (e) { gh = "falhou: " + e.message; }
      const b = JSON.parse(fs.readFileSync(BASE_FILE, "utf8"));
      atualizando = false;
      return json(res, 200, {
        ok: true,
        periodo: de + " a " + ate,
        diasVerificados: datas.length,
        totalRegistros: b.length,
        diasComChuva: new Set(b.map((r) => r.data)).size,
        github: gh,
        log: log.trim().split(/\r?\n/).slice(-40).join("\n")
      });
    } catch (e) {
      atualizando = false;
      return json(res, 500, { erro: "Falha na atualizacao: " + (e.stdout || e.message), log: log });
    }
  }

  // paginas
  if (rota === "/" || rota === "/index.html" || rota === "/map.html") return servir(path.join(PUB, "map.html"), res);
  if (rota === "/admin" || rota === "/admin.html") return servir(path.join(PUB, "admin.html"), res);

  // arquivos estaticos
  const alvo = path.join(PUB, path.normalize(rota).replace(/^([/\\])+/, ""));
  if (!alvo.startsWith(PUB)) { res.writeHead(403); return res.end("Proibido"); }
  servir(alvo, res);
});

srv.listen(PORT, "0.0.0.0", () => {
  console.log("Mapa de Alagamentos SP rodando na porta " + PORT);
  console.log("Pagina: /   |   Atualizacao: /admin");
});
