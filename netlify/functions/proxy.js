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
          servico: "WG Motor Fiscal RTC - Proxy Zero Banco",
          rotas: [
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
        erro: "Falha ao consultar fonte oficial online.",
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
    headers: { "User-Agent": "WG-Motor-Fiscal-RTC/1.0" }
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