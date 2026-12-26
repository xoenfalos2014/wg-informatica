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

      // Lê as licenças da variável de ambiente WG_LICENCAS na Netlify
      const licencas = JSON.parse(process.env.WG_LICENCAS || "{}");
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

    // Rota: /api/ncm?search=arroz  ou  /api/ncm?codigo=10063021
    if (rawPath === "ncm") {
      const codigo = (query.codigo || "").replace(/\D/g, "");
      const search = (query.search || "").trim();

      const targetUrl = codigo
        ? `https://brasilapi.com.br/api/ncm/v1/${codigo}`
        : `https://brasilapi.com.br/api/ncm/v1${search ? `?search=${encodeURIComponent(search)}` : ""}`;

      return await fetchWithCache(targetUrl, headers);
    }

    // Rota de teste: /api/status
    if (rawPath === "status" || rawPath === "") {
      return {
        statusCode: 200,
        headers,
        body: JSON.stringify({
          ok: true,
          servico: "WG Trib Fiscal - Proxy",
          rotas: [
            "/api/validar-licenca?chave=WG-2026-0001",
            "/api/ncm?search=termo",
            "/api/ncm?codigo=00000000"
          ]
        })
      };
    }

    return {
      statusCode: 404,
      headers,
      body: JSON.stringify({ erro: "Rota não encontrada." })
    };
  } catch (err) {
    return {
      statusCode: 502,
      headers,
      body: JSON.stringify({
        erro: "Falha ao processar requisição.",
        detalhe: err.message
      })
    };
  }
};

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
