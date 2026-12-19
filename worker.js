const FALLBACK_BOT_TOKEN = "9208515883:AAG-M7PZtoLbh9D8J_lhRB2szQGPcCh1DaU";
const FALLBACK_ADMIN_ID = 2065836523;
const FALLBACK_DB_CHANNEL_ID = -1005943539048;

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
      const secretHeader = request.headers.get("X-Telegram-Bot-Api-Secret-Token");
      if (env.WEBHOOK_SECRET && secretHeader !== env.WEBHOOK_SECRET) {
        return jsonResponse({ ok: false, error: "Unauthorized" }, 401);
      }

      let update;
      try {
        update = await request.json();
      } catch {
        return jsonResponse({ ok: false, error: "Invalid JSON" }, 400);
      }

      const debugResult = await handleUpdate(update, env, url.origin);
      return jsonResponse({ ok: true, debug: debugResult });
    }

    if (url.pathname === "/deliver" && request.method === "POST") {
      return handleDeliver(request, env);
    }

    if (url.pathname === "/health") {
      return jsonResponse({
        ok: true,
        kv: Boolean(env.STATS_KV),
        hasBotTokenSecret: Boolean(env.BOT_TOKEN),
        hasWebhookSecret: Boolean(env.WEBHOOK_SECRET)
      });
    }

    return new Response("Worker is running.", { status: 200 });
  }
};

async function handleUpdate(update, env, workerOrigin) {
  const msg = update.message || update.edited_message;
  if (!msg || !msg.text) return { skipped: "no_text" };

  const chatId = msg.chat.id;
  const userId = msg.from?.id;
  const text = msg.text.trim();
  const adminId = Number(env.ADMIN_ID || FALLBACK_ADMIN_ID);

  if (userId !== adminId) {
    if (text.startsWith("/start")) {
      const res = await tgCall(env, "sendMessage", {
        chat_id: chatId,
        text: "This bot is restricted to admin link generation."
      });
      return { nonAdminStart: res };
    }
    return { skipped: "non_admin" };
  }

  if (text.startsWith("/start")) {
    const res = await tgCall(env, "sendMessage", {
      chat_id: chatId,
      text:
        "Bot active.\n" +
        "Commands:\n" +
        "• /genlink <message_id> [gate_url]\n" +
        "• /batch <start_id> <end_id> [gate_url]\n" +
        "• /stats"
    });
    return { startReply: res };
  }

  if (text === "/stats") {
    const stats = await getStats(env);
    const res = await tgCall(env, "sendMessage", {
      chat_id: chatId,
      text:
        `📊 *Stats*\n` +
        `• Links created: ${stats.linksCreated}\n` +
        `• Deliveries: ${stats.deliveries}\n` +
        `• Unique users: ${stats.uniqueUsers}`,
      parse_mode: "Markdown"
    });
    return { statsReply: res };
  }

  if (text.startsWith("/genlink")) {
    const parts = text.split(/\s+/);
    const msgId = Number(parts[1]);
    const gateUrl = parts[2] || env.GATE_URL || "";

    if (!Number.isInteger(msgId) || msgId <= 0) {
      const res = await tgCall(env, "sendMessage", {
        chat_id: chatId,
        text: "Usage: `/genlink <message_id> <github_pages_url>`"
      });
      return { usageReply: res };
    }

    const token = await createPayloadToken(env, { type: "single", ids: [msgId] });
    const finalLink = buildGateLink(gateUrl, workerOrigin, token);
    await incrementStat(env, "linksCreated");

    const res = await tgCall(env, "sendMessage", {
      chat_id: chatId,
      text: `✅ Link Ready:\n${finalLink}`
    });
    return { genlinkReply: res };
  }

  if (text.startsWith("/batch")) {
    const parts = text.split(/\s+/);
    const startId = Number(parts[1]);
    const endId = Number(parts[2]);
    const gateUrl = parts[3] || env.GATE_URL || "";

    if (
      !Number.isInteger(startId) ||
      !Number.isInteger(endId) ||
      startId <= 0 ||
      endId < startId ||
      endId - startId > 50
    ) {
      const res = await tgCall(env, "sendMessage", {
        chat_id: chatId,
        text: "Usage: `/batch <start_id> <end_id> <github_pages_url>` (max 51 messages)"
      });
      return { usageReply: res };
    }

    const ids = [];
    for (let i = startId; i <= endId; i++) ids.push(i);

    const token = await createPayloadToken(env, { type: "batch", ids });
    const finalLink = buildGateLink(gateUrl, workerOrigin, token);
    await incrementStat(env, "linksCreated");

    const res = await tgCall(env, "sendMessage", {
      chat_id: chatId,
      text: `✅ Batch Link (${ids.length} files):\n${finalLink}`
    });
    return { batchReply: res };
  }

  return { skipped: "unhandled_command" };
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

  if (!/^[a-f0-9]{32}$/.test(sig) || !Number.isSafeInteger(userChatId) || userChatId <= 0) {
    return jsonResponse({ ok: false, error: "Invalid sig or chat_id" }, 400);
  }

  if (!env.STATS_KV) {
    return jsonResponse({ ok: false, error: "STATS_KV binding missing" }, 500);
  }

  const rateKey = `rl:${userChatId}`;
  if (await env.STATS_KV.get(rateKey)) {
    return jsonResponse({ ok: false, error: "Too many requests. Wait a moment." }, 429);
  }
  await env.STATS_KV.put(rateKey, "1", { expirationTtl: 15 });

  const adProofKey = `adok:${sig}:${userChatId}`;
  const adVerifiedServer = Boolean(await env.STATS_KV.get(adProofKey));
  if (env.REQUIRE_SERVER_AD_PROOF === "true" && !adVerifiedServer) {
    return jsonResponse({ ok: false, error: "Ad completion not verified by server" }, 403);
  }

  const rawPayload = await env.STATS_KV.get(`tok:${sig}`);
  if (!rawPayload) {
    return jsonResponse({ ok: false, error: "Invalid or expired token" }, 404);
  }

  const payload = JSON.parse(rawPayload);
  const ids = Array.isArray(payload.ids) ? payload.ids : [];
  const dbChannelId = Number(env.DB_CHANNEL_ID || FALLBACK_DB_CHANNEL_ID);

  await env.STATS_KV.delete(`tok:${sig}`);

  let delivered = 0;
  const errors = [];

  for (const messageId of ids) {
    const res = await tgCall(env, "copyMessage", {
      chat_id: userChatId,
      from_chat_id: dbChannelId,
      message_id: messageId
    });

    if (res.ok) {
      delivered++;
    } else {
      errors.push({ messageId, detail: res.description || "copyMessage failed" });
      if (res.parameters?.retry_after) {
        await sleep(Math.min(res.parameters.retry_after * 1000, 3000));
      }
    }
    await sleep(60);
  }

  if (delivered === 0) {
    await env.STATS_KV.put(`tok:${sig}`, rawPayload, { expirationTtl: 3600 });
    return jsonResponse(
      { ok: false, error: "Telegram copyMessage failed", details: errors },
      502
    );
  }

  await incrementStat(env, "deliveries");
  await trackUniqueUser(env, userChatId);

  return jsonResponse({
    ok: true,
    delivered,
    partial: delivered < ids.length,
    failed: errors.length
  });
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
  const listed = await env.STATS_KV.list({ prefix: "usr:" });
  return { linksCreated, deliveries, uniqueUsers: listed.keys.length };
}

async function incrementStat(env, key) {
  if (!env.STATS_KV) return;
  const current = Number((await env.STATS_KV.get(`stat:${key}`)) || 0);
  await env.STATS_KV.put(`stat:${key}`, String(current + 1));
}

async function trackUniqueUser(env, userId) {
  if (!env.STATS_KV) return;
  await env.STATS_KV.put(`usr:${userId}`, "1");
}

async function tgCall(env, method, payload) {
  const token = env.BOT_TOKEN || FALLBACK_BOT_TOKEN;
  const resp = await fetch(`https://api.telegram.org/bot${token}/${method}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload)
  });
  return resp.json();
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function jsonResponse(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json", ...CORS_HEADERS }
  });
}
