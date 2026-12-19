const BOT_TOKEN = "9208515883:AAG-M7PZtoLbh9D8J_lhRB2szQGPcCh1DaU";
const ADMIN_ID = 2065836523;
const DB_CHANNEL_ID = -1005943539048;

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type"
};

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);

    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: CORS_HEADERS });
    }

    if (url.pathname === "/webhook" && request.method === "POST") {
      try {
        const update = await request.json();
        ctx.waitUntil(handleUpdate(update, env, url.origin));
      } catch (e) {
        return jsonResponse({ ok: false, error: "Invalid JSON" }, 400);
      }
      return jsonResponse({ ok: true });
    }

    if (url.pathname === "/deliver" && request.method === "POST") {
      return handleDeliver(request, env);
    }

    if (url.pathname === "/health") {
      return jsonResponse({ ok: true, kv: Boolean(env.STATS_KV) });
    }

    return new Response("Worker is running.", { status: 200 });
  }
};

async function handleUpdate(update, env, workerOrigin) {
  const msg = update.message || update.edited_message;
  if (!msg || !msg.text) return;

  const chatId = msg.chat.id;
  const userId = msg.from?.id;
  const text = msg.text.trim();

  if (userId !== ADMIN_ID) {
    if (text.startsWith("/start")) {
      await tgCall("sendMessage", {
        chat_id: chatId,
        text: "यह बॉट केवल एडमिन द्वारा लिंक जनरेट करने के लिए है।"
      });
    }
    return;
  }

  if (text === "/stats") {
    const stats = await getStats(env);
    await tgCall("sendMessage", {
      chat_id: chatId,
      text:
        `📊 *Stats*\n` +
        `• Links created: ${stats.linksCreated}\n` +
        `• Deliveries: ${stats.deliveries}\n` +
        `• Unique users: ${stats.uniqueUsers}`,
      parse_mode: "Markdown"
    });
    return;
  }

  if (text.startsWith("/genlink")) {
    const parts = text.split(/\s+/);
    const msgId = Number(parts[1]);
    const gateUrl = parts[2] || env.GATE_URL || "";

    if (!msgId) {
      await tgCall("sendMessage", {
        chat_id: chatId,
        text: "उपयोग: `/genlink <message_id> <github_pages_url>`"
      });
      return;
    }

    const token = await createPayloadToken(env, { type: "single", ids: [msgId] });
    const finalLink = buildGateLink(gateUrl, workerOrigin, token);
    await incrementStat(env, "linksCreated");

    await tgCall("sendMessage", {
      chat_id: chatId,
      text: `✅ Link Ready:\n${finalLink}`
    });
    return;
  }

  if (text.startsWith("/batch")) {
    const parts = text.split(/\s+/);
    const startId = Number(parts[1]);
    const endId = Number(parts[2]);
    const gateUrl = parts[3] || env.GATE_URL || "";

    if (!startId || !endId || endId < startId || endId - startId > 50) {
      await tgCall("sendMessage", {
        chat_id: chatId,
        text: "उपयोग: `/batch <start_id> <end_id> <github_pages_url>` (अधिकतम 51 मैसेज)"
      });
      return;
    }

    const ids = [];
    for (let i = startId; i <= endId; i++) ids.push(i);

    const token = await createPayloadToken(env, { type: "batch", ids });
    const finalLink = buildGateLink(gateUrl, workerOrigin, token);
    await incrementStat(env, "linksCreated");

    await tgCall("sendMessage", {
      chat_id: chatId,
      text: `✅ Batch Link (${ids.length} files):\n${finalLink}`
    });
  }
}

async function handleDeliver(request, env) {
  let body;
  try {
    body = await request.json();
  } catch {
    return jsonResponse({ ok: false, error: "Invalid request body" }, 400);
  }

  const sig = String(body.sig || "").trim();
  const userChatId = Number(body.chat_id || 0);
  const adVerified = Boolean(body.ad_verified);

  if (!sig || !userChatId || !adVerified) {
    return jsonResponse({ ok: false, error: "Missing sig, chat_id, or ad_verified" }, 400);
  }

  if (!env.STATS_KV) {
    return jsonResponse({ ok: false, error: "STATS_KV binding missing" }, 500);
  }

  const rawPayload = await env.STATS_KV.get(`tok:${sig}`);
  if (!rawPayload) {
    return jsonResponse({ ok: false, error: "Invalid or expired token" }, 404);
  }

  const payload = JSON.parse(rawPayload);
  const ids = Array.isArray(payload.ids) ? payload.ids : [];

  for (const messageId of ids) {
    const res = await tgCall("copyMessage", {
      chat_id: userChatId,
      from_chat_id: DB_CHANNEL_ID,
      message_id: messageId
    });
    if (!res.ok) {
      return jsonResponse(
        { ok: false, error: "Telegram copyMessage failed", detail: res.description },
        502
      );
    }
  }

  await incrementStat(env, "deliveries");
  await trackUniqueUser(env, userChatId);

  return jsonResponse({ ok: true, delivered: ids.length });
}

function buildGateLink(gateUrl, workerOrigin, sig) {
  const base = gateUrl || workerOrigin;
  const sep = base.includes("?") ? "&" : "?";
  return `${base}${sep}sig=${encodeURIComponent(sig)}&api=${encodeURIComponent(workerOrigin)}`;
}

async function createPayloadToken(env, payload) {
  const sig = crypto.randomUUID().replace(/-/g, "");
  if (env.STATS_KV) {
    await env.STATS_KV.put(`tok:${sig}`, JSON.stringify(payload), { expirationTtl: 86400 });
  }
  return sig;
}

async function getStats(env) {
  if (!env.STATS_KV) return { linksCreated: 0, deliveries: 0, uniqueUsers: 0 };
  const linksCreated = Number((await env.STATS_KV.get("stat:linksCreated")) || 0);
  const deliveries = Number((await env.STATS_KV.get("stat:deliveries")) || 0);
  const usersRaw = await env.STATS_KV.get("stat:users");
  const users = usersRaw ? JSON.parse(usersRaw) : [];
  return { linksCreated, deliveries, uniqueUsers: users.length };
}

async function incrementStat(env, key) {
  if (!env.STATS_KV) return;
  const current = Number((await env.STATS_KV.get(`stat:${key}`)) || 0);
  await env.STATS_KV.put(`stat:${key}`, String(current + 1));
}

async function trackUniqueUser(env, userId) {
  if (!env.STATS_KV) return;
  const usersRaw = await env.STATS_KV.get("stat:users");
  const set = new Set(usersRaw ? JSON.parse(usersRaw) : []);
  set.add(userId);
  await env.STATS_KV.put("stat:users", JSON.stringify([...set].slice(-5000)));
}

async function tgCall(method, payload) {
  const resp = await fetch(`https://api.telegram.org/bot${BOT_TOKEN}/${method}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload)
  });
  return resp.json();
}

function jsonResponse(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json", ...CORS_HEADERS }
  });
}
