// Cache simples em memória (24h) para acelerar consultas e dar estabilidade
const cache = new Map();
const CACHE_TTL_MS = 24 * 60 * 60 * 1000;

exports.handler = async (event) => {
  const headers = {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Headers": "Content-Type",
    "Access-Control-Allow-Methods": "GET, OPTIONS",
    "Content-Type": "application/json; charset=utf-8"
  };

  if (event.httpMethod === "OPTIONS") {
    return { statusCode: 204, headers, body: "" };
  }

  try {
    const rawPath = (event.path || "")
      .replace(/^\/\.netlify\/functions\/proxy\/?/, "")
      .replace(/^\/api\/?/, "")
      .replace(/\/$/, "");

    const query = event.queryStringParameters || {};

    // Rota: /api/validar-licenca?chave=WG-2026-0001
    if (rawPath === "validar-licenca") {
      const chave = (query.chave || "").trim().toUpperCase();
      if (!chave) {
        return {
          statusCode: 400,
          headers,
          body: JSON.stringify({ ok: false, erro: "Informe a chave de licença." })
        };
      }

      // Lê as licenças da planilha Google Sheets (ou variável WG_LICENCAS como backup)
      const licencas = await carregarLicencas();
      const info = licencas[chave];

      if (!info) {
        return {
          statusCode: 401,
          headers,
          body: JSON.stringify({ ok: false, erro: "Chave de licença não encontrada." })
        };
      }

      if (info.ativo === false) {
        return {
          statusCode: 403,
          headers,
          body: JSON.stringify({ ok: false, erro: "Licença bloqueada. Entre em contato com a WG Informática." })
        };
      }

      if (info.validade) {
        // Suporta data simples ("YYYY-MM-DD") ou data+hora ("YYYY-MM-DDTHH:mm:ss-03:00")
        const temHora = info.validade.includes("T");
        const expiraEm = temHora
          ? new Date(info.validade).getTime()
          : new Date(`${info.validade}T23:59:59-03:00`).getTime();

        if (!Number.isNaN(expiraEm) && Date.now() > expiraEm) {
          return {
            statusCode: 403,
            headers,
            body: JSON.stringify({ ok: false, erro: `Licença vencida em ${info.validade}. Renove sua anuidade.` })
          };
        }
      }

      return {
        statusCode: 200,
        headers,
        body: JSON.stringify({
          ok: true,
          cliente: info.cliente || "Cliente",
          validade: info.validade || "Indeterminada"
        })
      };
    }

    // Rota: /api/ncm?codigo=... ou /api/ncm?search=...
    if (rawPath === "ncm") {
      if (query.codigo) {
        const codigo = encodeURIComponent(query.codigo.replace(/\D/g, ""));
        return await fetchWithCache(`https://brasilapi.com.br/api/ncm/v1/${codigo}`, headers);
      }
      if (query.search) {
        const termo = encodeURIComponent(query.search.trim());
        return await fetchWithCache(`https://brasilapi.com.br/api/ncm/v1?search=${termo}`, headers);
      }
      return {
        statusCode: 400,
        headers,
        body: JSON.stringify({ erro: "Informe codigo ou search." })
      };
    }

    return {
      statusCode: 404,
      headers,
      body: JSON.stringify({ erro: "Rota não encontrada." })
    };
  } catch (err) {
    return {
      statusCode: 500,
      headers,
      body: JSON.stringify({ ok: false, erro: String(err) })
    };
  }
};

async function carregarLicencas() {
  // 1) Fonte principal em tempo real: Google Apps Script (JSON limpo, sem cache de CSV)
  const appsScriptUrl =
    process.env.WG_APPS_SCRIPT_URL ||
    "https://script.google.com/macros/s/AKfycbyoDXQJVQHGcLd7yG4r9wQLjAwiRx2-HMbiUqLaiRrQSMKSaS8DMBuZI1W9-brXdyzbrw/exec";

  try {
    const respApi = await fetch(appsScriptUrl, {
      headers: { "User-Agent": "WG-Trib-Fiscal/1.0" },
      redirect: "follow"
    });
    if (respApi.ok) {
      const dados = await respApi.json();
      if (dados && dados.ok && dados.licencas) {
        return dados.licencas;
      }
    }
  } catch (e) {
    // Se falhar, tenta o CSV abaixo
  }

  // 2) Backup: CSV público da planilha Google Sheets
  const sheetsUrl =
    process.env.WG_SHEETS_CSV_URL ||
    "https://docs.google.com/spreadsheets/d/17VfJfB95-7KnObK8YGAD39lITVkSGHLT4pjtYRhEmug/export?format=csv";

  try {
    const resp = await fetch(sheetsUrl, {
      headers: { "User-Agent": "WG-Trib-Fiscal/1.0" },
      redirect: "follow"
    });
    if (resp.ok) {
      const csv = await resp.text();
      return parseCSVLicencas(csv);
    }
  } catch (e) {
    // Se falhar, usa WG_LICENCAS como fallback abaixo
  }

  return JSON.parse(process.env.WG_LICENCAS || "{}");
}

function parseCSVLicencas(csvText) {
  const map = {};
  const linhas = csvText
    .replace(/\r\n/g, "\n")
    .replace(/\r/g, "\n")
    .split("\n")
    .map(l => l.trim())
    .filter(Boolean);

  // Ignora a primeira linha (cabeçalho: chave,cliente,validade,ativo)
  for (let i = 1; i < linhas.length; i++) {
    const linha = linhas[i];
    const separador = linha.includes(";") ? ";" : ",";
    const cols = linha.split(separador).map(c => c.replace(/^"|"$/g, "").trim());
    const [chaveRaw, cliente, validade, ativoRaw] = cols;
    if (!chaveRaw) continue;

    const ativoStr = (ativoRaw || "SIM").toUpperCase();
    const ativo = !["NAO", "NÃO", "FALSE", "0", "BLOQUEADO", "INATIVO"].includes(ativoStr);

    map[chaveRaw.toUpperCase()] = {
      cliente: cliente || "Cliente",
      validade: validade || "",
      ativo
    };
  }
  return map;
}

async function fetchWithCache(url, headers) {
  const agora = Date.now();
  const emCache = cache.get(url);

  if (emCache && agora - emCache.timestamp < CACHE_TTL_MS) {
    return {
      statusCode: 200,
      headers: { ...headers, "X-Cache": "HIT" },
      body: emCache.body
    };
  }

  const response = await fetch(url, {
    headers: { "User-Agent": "WG-Trib-Fiscal/1.0" }
  });

  const body = await response.text();

  if (response.ok) {
    cache.set(url, { timestamp: agora, body });
  }

  return {
    statusCode: response.status,
    headers: { ...headers, "X-Cache": "MISS" },
    body
  };
}
