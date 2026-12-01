// Teste rapido: percorre arquivos de build-mapa e abre uma issue se encontrar problemas.
const fs = require("fs");
const path = require("path");

const RAIZ = __dirname;
const IGNORAR = ["node_modules", ".git", "geocache.json"];

function percorrer(dir, achados) {
  for (const item of fs.readdirSync(dir)) {
    if (IGNORAR.includes(item)) continue;
    const p = path.join(dir, item);
    const st = fs.statSync(p);
    if (st.isDirectory()) percorrer(p, achados);
    else achados.push(p);
  }
}

const arquivos = [];
percorrer(RAIZ, arquivos);
const relatos = [];

// 1) JSON valido
for (const f of arquivos.filter((x) => x.endsWith(".json"))) {
  try { JSON.parse(fs.readFileSync(f, "utf8")); }
  catch (e) { relatos.push("- JSON invalido em `" + path.relative(RAIZ, f) + "`: " + e.message); }
}

// 2) paginas HTML: scripts inline parseaveis e presenca dos arquivos referenciados via src/href local
for (const f of arquivos.filter((x) => x.endsWith(".html"))) {
  const html = fs.readFileSync(f, "utf8");
  const scripts = [...html.matchAll(/<script(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/gi)];
  scripts.forEach((m, i) => {
    try { new Function(m[1]); }
    catch (e) { relatos.push("- Script inline " + (i + 1) + " com erro em `" + path.relative(RAIZ, f) + "`: " + e.message); }
  });
  for (const m of html.matchAll(/\b(?:src|href)="([^"#:]+\.(?:js|html|css))"/gi)) {
    const alvo = path.join(path.dirname(f), m[1]);
    if (!fs.existsSync(alvo)) relatos.push("- Referencia ausente em `" + path.relative(RAIZ, f) + "`: " + m[1]);
  }
}

// 3) Node: sintaxe via new Function ja cobre JS classico; aqui apenas presenca de modulos nativos usados
for (const f of arquivos.filter((x) => x.endsWith(".js"))) {
  const src = fs.readFileSync(f, "utf8");
  const reqs = [...src.matchAll(/require\("([^"]+)"\)/g)].map((m) => m[1]);
  for (const r of reqs) {
    if (r.startsWith(".")) {
      if (!fs.existsSync(path.resolve(path.dirname(f), r))) relatos.push("- require local ausente em `" + path.relative(RAIZ, f) + "`: " + r);
    } else {
      try { require.resolve(r); } catch (e) { relatos.push("- modulo externo nao instalado em `" + path.relative(RAIZ, f) + "`: " + r); }
    }
  }
}

console.log(JSON.stringify({ arquivos: arquivos.length, problemas: relatos }, null, 2));
if (relatos.length) {
  console.log("::error:: Teste falhou com " + relatos.length + " problema(s)");
  process.exit(1);
}
console.log("Teste OK");
