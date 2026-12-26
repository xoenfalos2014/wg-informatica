// Cache simples em memória (24h) para acelerar consultas e dar estabilidade
const cache = new Map();
const CACHE_TTL_MS = 24 * 60 * 60 * 1000;

exports.handler = async (event) => {
  const headers = {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Headers": "Content-Type",
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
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

    // Rota: /api/telegram (Webhook do Bot @WgTrib_bot)
    if (rawPath === "telegram") {
      if (event.httpMethod !== "POST") {
        return { statusCode: 200, headers, body: JSON.stringify({ ok: true, bot: "WgTrib_bot ativo" }) };
      }

      const update = JSON.parse(event.body || "{}");
      const msg = update.message || update.edited_message;
      if (!msg || !msg.text) {
        return { statusCode: 200, headers, body: JSON.stringify({ ok: true }) };
      }

      const chatId = msg.chat.id;
      const texto = msg.text.trim();
      const [cmdRaw, ...args] = texto.split(/\s+/);
      const cmd = (cmdRaw || "").toLowerCase().split("@")[0];
      const argTexto = args.join(" ").trim();

      let resposta = "";

      if (cmd === "/start" || cmd === "/ajuda") {
        resposta = [
          "👋 *Bem-vindo ao WG Trib Fiscal Bot!*",
          "",
          "Comandos disponíveis:",
          "• `/ncm 10063021` — Busca NCM por código",
          "• `/ncm arroz` — Pesquisa NCM por nome",
          "• `/calc 100` — Calcula CBS/IBS sobre o valor",
          "• `/calc 100 60` — Calcula com redução de 60%",
          "• `/licenca WG-2026-0001` — Consulta status da chave"
        ].join("\n");
      } else if (cmd === "/licenca") {
        const chave = argTexto.toUpperCase();
        if (!chave) {
          resposta = "Informe a chave. Ex: `/licenca WG-2026-0001`";
        } else {
          const licencas = await carregarLicencas();
          const info = licencas[chave];
          if (!info) {
            resposta = `❌ Chave \`${chave}\` não encontrada.`;
          } else if (info.ativo === false) {
            resposta = `⛔ Licença \`${chave}\` (${info.cliente}) está *bloqueada*.`;
          } else {
            const expira = info.validade
              ? (info.validade.includes("T") ? new Date(info.validade).getTime() : new Date(`${info.validade}T23:59:59-03:00`).getTime())
              : null;
            const vencida = expira && !Number.isNaN(expira) && Date.now() > expira;
            resposta = vencida
              ? `⚠️ Licença \`${chave}\` (${info.cliente}) *vencida* em ${info.validade}.`
              : `✅ *Licença Ativa!*\nCliente: ${info.cliente}\nValidade: ${info.validade || "Indeterminada"}`;
          }
        }
      } else if (cmd === "/ncm") {
        if (!argTexto) {
          resposta = "Informe o código ou nome. Ex: `/ncm 10063021` ou `/ncm arroz`";
        } else {
          const apenasNum = argTexto.replace(/\D/g, "");
          const urlNcm = apenasNum.length === 8
            ? `https://brasilapi.com.br/api/ncm/v1/${encodeURIComponent(apenasNum)}`
            : `https://brasilapi.com.br/api/ncm/v1?search=${encodeURIComponent(argTexto)}`;
          const resNcm = await fetchWithCache(urlNcm, headers);
          if (resNcm.statusCode !== 200) {
            resposta = `❌ Nenhum NCM encontrado para *${argTexto}*.`;
          } else {
            const dados = JSON.parse(resNcm.body);
            const lista = (Array.isArray(dados) ? dados : [dados]).slice(0, 5);
            if (!lista.length) {
              resposta = `❌ Nenhum NCM encontrado para *${argTexto}*.`;
            } else {
              resposta = "🔎 *Resultados NCM:*\n\n" + lista
                .map(i => `• \`${i.codigo || "-"}\`\n  ${i.descricao || "-"}`)
                .join("\n\n");
            }
          }
        }
      } else if (cmd === "/calc") {
        const valor = parseFloat((args[0] || "").replace(",", "."));
        const reducao = Math.min(100, Math.max(0, parseFloat((args[1] || "0").replace(",", ".")) || 0));
        if (Number.isNaN(valor) || valor <= 0) {
          resposta = "Use: `/calc 100` ou `/calc 100 60` (valor e redução %)";
        } else {
          const fator = 1 - reducao / 100;
          const cbs = valor * 0.088 * fator;
          const ibsUf = valor * 0.177 * fator;
          const total = cbs + ibsUf;
          const brl = (v) => v.toLocaleString("pt-BR", { style: "currency", currency: "BRL" });
          resposta = [
            `🧮 *Simulação IBS/CBS*`,
            `Base: ${brl(valor)} | Redução: ${reducao}%`,
            `• CBS (8,80%): *${brl(cbs)}*`,
            `• IBS UF (17,70%): *${brl(ibsUf)}*`,
            `• *Total de Tributos:* *${brl(total)}*`
          ].join("\n");
        }
      } else {
        resposta = "Comando não reconhecido. Envie `/ajuda` para ver os comandos.";
      }

      await enviarMensagemTelegram(chatId, resposta);
      return { statusCode: 200, headers, body: JSON.stringify({ ok: true }) };
    }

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

    // Rota: /api/telegram (Webhook do Bot do Telegram para clientes)
    if (rawPath === "telegram" && event.httpMethod === "POST") {
      const botToken = process.env.TELEGRAM_BOT_TOKEN;
      if (!botToken) {
        return { statusCode: 200, headers, body: JSON.stringify({ ok: false, erro: "TELEGRAM_BOT_TOKEN não configurado." }) };
      }

      const update = JSON.parse(event.body || "{}");
      const msg = update.message;
      if (!msg || !msg.text || !msg.chat || !msg.chat.id) {
        return { statusCode: 200, headers, body: JSON.stringify({ ok: true }) };
      }

      const chatId = msg.chat.id;
      const texto = msg.text.trim();
      const resposta = await processarComandoTelegram(texto);
      await enviarMensagemTelegram(botToken, chatId, resposta);

      return { statusCode: 200, headers, body: JSON.stringify({ ok: true }) };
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

async function enviarMensagemTelegram(chatId, text) {
  const token = process.env.TELEGRAM_BOT_TOKEN;
  if (!token) return;
  await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      chat_id: chatId,
      text,
      parse_mode: "Markdown"
    })
  });
}
