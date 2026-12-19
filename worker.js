const FALLBACK_BOT_TOKEN = "9208515883:AAG-M7PZtoLbh9D8J_lhRB2szQGPcCh1DaU";
const FALLBACK_ADMIN_ID = 2065836523;
const FALLBACK_DB_CHANNEL_ID = -1005943539048;
const FALLBACK_BOT_USERNAME = "Elva728_bot";
const FALLBACK_GATE_URL = "https://webcrypto29-debug.github.io/Elva-Bot/";

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type"
};

const ID_REGEX = /^[a-f0-9]{8,32}$/;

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

    if (url.pathname === "/meta" && request.method === "GET") {
      return handleMeta(url, env);
    }

    if (url.pathname === "/unlock" && request.method === "POST") {
      return handleUnlock(request, env);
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

function extractTokenId(raw) {
  const clean = String(raw || "").trim();
  return ID_REGEX.test(clean) ? clean : "";
}

async function handleUpdate(update, env, workerOrigin) {
  const cb = update.callback_query;
  if (cb) return handleCallback(cb, env);

  const msg = update.message || update.edited_message;
  if (!msg) return { skipped: "no_message" };

  const chatId = msg.chat.id;
  const userId = msg.from?.id;
  const text = (msg.text || "").trim();
  const adminId = Number(env.ADMIN_ID || FALLBACK_ADMIN_ID);
  const gateBase = env.GATE_URL || FALLBACK_GATE_URL;

  if (msg.web_app_data?.data) {
    return handleWebAppData(msg.web_app_data.data, chatId, env);
  }

  if (userId !== adminId) {
    if (text.startsWith("/start")) {
      const parts = text.split(/\s+/);
      const payloadParam = (parts[1] || "").trim();

      if (payloadParam.startsWith("dl_")) {
        const id = extractTokenId(payloadParam.slice(3));
        if (!id) {
          return { invalidLink: await tgCall(env, "sendMessage", { chat_id: chatId, text: "Invalid or expired link." }) };
        }

        const raw = env.STATS_KV ? await env.STATS_KV.get(`tok:${id}`) : null;
        if (!raw) {
          return { expiredLink: await tgCall(env, "sendMessage", { chat_id: chatId, text: "This link has expired." }) };
        }

        const parsed = JSON.parse(raw);
        const gateLink = buildShortGateLink(parsed.gateUrl || gateBase, id);

        return {
          gatePrompt: await tgCall(env, "sendMessage", {
            chat_id: chatId,
            text: `File: ${parsed.name || "Protected File"}\n\nTap below to watch the ad and unlock inside Telegram.`,
            reply_markup: {
              inline_keyboard: [[{ text: "Unlock & Get File", web_app: { url: gateLink } }]]
            }
          })
        };
      }

      if (payloadParam.startsWith("unlock_")) {
        const id = extractTokenId(payloadParam.slice(7));
        if (!id) {
          return { invalidUnlock: await tgCall(env, "sendMessage", { chat_id: chatId, text: "Invalid unlock token." }) };
        }

        const unlockedFlag = env.STATS_KV ? await env.STATS_KV.get(`unlocked:${id}`) : null;
        if (!unlockedFlag) {
          const gateLink = buildShortGateLink(gateBase, id);
          return {
            notUnlocked: await tgCall(env, "sendMessage", {
              chat_id: chatId,
              text: "Complete the ad step first to unlock your file.",
              reply_markup: {
                inline_keyboard: [[{ text: "Unlock & Get File", web_app: { url: gateLink } }]]
              }
            })
          };
        }

        const result = await deliverToChat(env, id, chatId);
        if (result.ok) {
          await env.STATS_KV.delete(`unlocked:${id}`);
          return {
            unlockedDelivery: await tgCall(env, "sendMessage", {
              chat_id: chatId,
              text: `Delivered: ${result.title} (${result.delivered} file${result.delivered > 1 ? "s" : ""}).`
            })
          };
        }

        return {
          unlockedError: await tgCall(env, "sendMessage", {
            chat_id: chatId,
            text: `Delivery failed: ${result.error}`
          })
        };
      }

      return {
        nonAdminStart: await tgCall(env, "sendMessage", {
          chat_id: chatId,
          text: "Welcome to Elva File Bot. Open your official gate link to unlock files."
        })
      };
    }
    return { skipped: "non_admin" };
  }

  // Admin Commands
  if (text.startsWith("/start")) {
    return {
      startReply: await tgCall(env, "sendMessage", {
        chat_id: chatId,
        text:
          "Elva File Gate Bot (Admin)\n\n" +
          "1. /genlink (single) or /batch (multiple)\n" +
          "2. Enter a name\n" +
          "3. Send file(s) — short link ready",
        reply_markup: {
          inline_keyboard: [
            [
              { text: "Generate Link", callback_data: "cmd_genlink" },
              { text: "Batch Mode", callback_data: "cmd_batch" }
            ],
            [
              { text: "Stats", callback_data: "cmd_stats" },
              { text: "Cancel", callback_data: "cmd_cancel" }
            ]
          ]
        }
      })
    };
  }

  if (text === "/cancel") {
    await clearAdminSession(env, userId);
    return { cancelReply: await tgCall(env, "sendMessage", { chat_id: chatId, text: "Operation cancelled." }) };
  }

  if (text === "/stats") {
    const stats = await getStats(env);
    return {
      statsReply: await tgCall(env, "sendMessage", {
        chat_id: chatId,
        text: `System Stats\n• Links Created: ${stats.linksCreated}\n• Deliveries: ${stats.deliveries}\n• Unique Users: ${stats.uniqueUsers}`
      })
    };
  }

  if (text.startsWith("/genlink")) {
    const inlineName = text.replace(/^\/genlink\s*/i, "").trim();
    if (inlineName && !/^\d+$/.test(inlineName)) {
      await setAdminSession(env, userId, {
        step: "waiting_files",
        mode: "single",
        name: inlineName,
        gateUrl: gateBase,
        ids: []
      });
      return {
        promptFiles: await tgCall(env, "sendMessage", {
          chat_id: chatId,
          text: `Name saved: ${inlineName}\nNow send or forward the file.`
        })
      };
    }

    await setAdminSession(env, userId, { step: "waiting_name", mode: "single", gateUrl: gateBase, ids: [] });
    return {
      promptName: await tgCall(env, "sendMessage", {
        chat_id: chatId,
        text: "Enter a name for this link (e.g., Notes PDF). Send /cancel to abort."
      })
    };
  }

  if (text.startsWith("/batch")) {
    const customName = text.replace(/^\/batch\s*/i, "").trim() || "Batch Files";
    await setAdminSession(env, userId, {
      step: "waiting_files",
      mode: "batch",
      name: customName,
      gateUrl: gateBase,
      ids: []
    });
    return {
      batchStart: await tgCall(env, "sendMessage", {
        chat_id: chatId,
        text: `Batch Mode: ${customName}\nSend all files, then send /done.`
      })
    };
  }

  const session = await getAdminSession(env, userId);
  if (!session) return { skipped: "no_session" };

  if (session.step === "waiting_name") {
    if (!text || text.startsWith("/")) {
      return { invalidName: await tgCall(env, "sendMessage", { chat_id: chatId, text: "Enter a valid name or /cancel." }) };
    }
    session.step = "waiting_files";
    session.name = text.slice(0, 80);
    await setAdminSession(env, userId, session);
    return {
      nameSaved: await tgCall(env, "sendMessage", {
        chat_id: chatId,
        text: `Name saved: ${session.name}\nNow send or forward the file.`
      })
    };
  }

  if (session.step === "waiting_files") {
    if (text === "/done") {
      if (!session.ids.length) {
        return { emptyBatch: await tgCall(env, "sendMessage", { chat_id: chatId, text: "No files added yet. Send files or /cancel." }) };
      }
      return finalizeAdminLink(env, userId, chatId, workerOrigin, session);
    }

    const stored = await storeMessageInDbChannel(env, chatId, msg.message_id);
    if (!stored.ok) {
      return { storeError: await tgCall(env, "sendMessage", { chat_id: chatId, text: `DB channel save failed: ${stored.error}` }) };
    }

    session.ids.push(stored.dbMessageId);
    await setAdminSession(env, userId, session);

    if (session.mode === "single") {
      return finalizeAdminLink(env, userId, chatId, workerOrigin, session);
    }

    return {
      queued: await tgCall(env, "sendMessage", {
        chat_id: chatId,
        text: `Added (${session.ids.length} files). Send more or /done.`
      })
    };
  }

  return { skipped: "unhandled_admin_message" };
}

async function handleWebAppData(rawData, chatId, env) {
  let parsed;
  try {
    parsed = JSON.parse(rawData);
  } catch {
    return { invalidWebAppData: true };
  }

  const id = extractTokenId(parsed?.sig || parsed?.id);
  if (parsed?.action !== "claim_file" || !id) {
    return { invalidClaim: true };
  }

  const unlockedFlag = env.STATS_KV ? await env.STATS_KV.get(`unlocked:${id}`) : null;
  if (!unlockedFlag) {
    return { notUnlocked: await tgCall(env, "sendMessage", { chat_id: chatId, text: "Complete the ad first." }) };
  }

  const result = await deliverToChat(env, id, chatId);
  if (result.ok) {
    await env.STATS_KV.delete(`unlocked:${id}`);
    return {
      webAppDelivered: await tgCall(env, "sendMessage", {
        chat_id: chatId,
        text: `Delivered: ${result.title} (${result.delivered} file${result.delivered > 1 ? "s" : ""}).`
      })
    };
  }

  return { webAppError: await tgCall(env, "sendMessage", { chat_id: chatId, text: `Delivery failed: ${result.error}` }) };
}

async function handleCallback(cb, env) {
  const data = cb.data || "";
  const chatId = cb.message?.chat?.id;
  const userId = cb.from?.id;
  const adminId = Number(env.ADMIN_ID || FALLBACK_ADMIN_ID);

  await tgCall(env, "answerCallbackQuery", { callback_query_id: cb.id });
  if (!chatId || userId !== adminId) return { skipped: "callback_non_admin" };

  if (data === "cmd_genlink") {
    await setAdminSession(env, userId, { step: "waiting_name", mode: "single", gateUrl: env.GATE_URL || FALLBACK_GATE_URL, ids: [] });
    return { cbGenlink: await tgCall(env, "sendMessage", { chat_id: chatId, text: "Enter link name:" }) };
  }
  if (data === "cmd_batch") {
    await setAdminSession(env, userId, { step: "waiting_files", mode: "batch", name: "Batch Files", gateUrl: env.GATE_URL || FALLBACK_GATE_URL, ids: [] });
    return { cbBatch: await tgCall(env, "sendMessage", { chat_id: chatId, text: "Send files, then type /done." }) };
  }
  if (data === "cmd_stats") {
    const stats = await getStats(env);
    return {
      cbStats: await tgCall(env, "sendMessage", {
        chat_id: chatId,
        text: `System Stats\n• Links Created: ${stats.linksCreated}\n• Deliveries: ${stats.deliveries}\n• Unique Users: ${stats.uniqueUsers}`
      })
    };
  }
  if (data === "cmd_cancel") {
    await clearAdminSession(env, userId);
    return { cbCancel: await tgCall(env, "sendMessage", { chat_id: chatId, text: "Process cancelled." }) };
  }
  return { skipped: "unknown_callback" };
}

async function storeMessageInDbChannel(env, fromChatId, messageId) {
  const dbChannelId = Number(env.DB_CHANNEL_ID || FALLBACK_DB_CHANNEL_ID);
  const res = await tgCall(env, "copyMessage", {
    chat_id: dbChannelId,
    from_chat_id: fromChatId,
    message_id: messageId
  });
  if (res.ok && res.result?.message_id) {
    return { ok: true, dbMessageId: res.result.message_id };
  }

  const fwd = await tgCall(env, "forwardMessage", {
    chat_id: dbChannelId,
    from_chat_id: fromChatId,
    message_id: messageId
  });
  if (fwd.ok && fwd.result?.message_id) {
    return { ok: true, dbMessageId: fwd.result.message_id };
  }

  return { ok: false, error: fwd.description || res.description || "DB channel save failed" };
}

async function finalizeAdminLink(env, userId, chatId, workerOrigin, session) {
  const gateUrl = session.gateUrl || env.GATE_URL || FALLBACK_GATE_URL;
  const payload = {
    type: session.ids.length > 1 ? "batch" : "single",
    name: session.name || "Protected File",
    ids: session.ids,
    api: workerOrigin,
    gateUrl
  };
  const id = await createShortPayloadId(env, payload);
  await clearAdminSession(env, userId);
  await incrementStat(env, "linksCreated");

  const shortGateLink = buildShortGateLink(gateUrl, id);
  const botUsername = String(env.BOT_USERNAME || FALLBACK_BOT_USERNAME).replace(/^@/, "");
  const botDeepLink = `https://t.me/${botUsername}?start=dl_${id}`;

  return {
    linkReady: await tgCall(env, "sendMessage", {
      chat_id: chatId,
      text:
        `Link Ready (ID: ${id})\n\n` +
        `• Name: ${payload.name}\n` +
        `• Files: ${payload.ids.length}\n\n` +
        `Gate Link:\n${shortGateLink}\n\n` +
        `Bot Link:\n${botDeepLink}`,
      reply_markup: {
        inline_keyboard: [[{ text: "Open Mini App Gate", web_app: { url: shortGateLink } }]]
      }
    })
  };
}

async function handleMeta(url, env) {
  const id = extractTokenId(url.searchParams.get("id") || url.searchParams.get("sig"));
  if (!id) return jsonResponse({ ok: false, error: "Invalid id" }, 400);
  if (!env.STATS_KV) return jsonResponse({ ok: false, error: "STATS_KV binding missing" }, 500);

  const raw = await env.STATS_KV.get(`tok:${id}`);
  if (!raw) return jsonResponse({ ok: false, error: "Link expired or already claimed" }, 404);

  const parsed = JSON.parse(raw);
  return jsonResponse({
    ok: true,
    id,
    name: parsed.name || "Protected File",
    count: Array.isArray(parsed.ids) ? parsed.ids.length : 1,
    botUsername: String(env.BOT_USERNAME || FALLBACK_BOT_USERNAME).replace(/^@/, "")
  });
}

async function handleUnlock(request, env) {
  let body;
  try {
    body = await request.json();
  } catch {
    return jsonResponse({ ok: false, error: "Invalid request body" }, 400);
  }

  const id = extractTokenId(body.id || body.sig);
  if (!id) return jsonResponse({ ok: false, error: "Invalid id" }, 400);
  if (!env.STATS_KV) return jsonResponse({ ok: false, error: "STATS_KV binding missing" }, 500);

  const raw = await env.STATS_KV.get(`tok:${id}`);
  if (!raw) return jsonResponse({ ok: false, error: "Link expired or already claimed" }, 404);

  await env.STATS_KV.put(`unlocked:${id}`, "1", { expirationTtl: 900 });
  const botUsername = String(env.BOT_USERNAME || FALLBACK_BOT_USERNAME).replace(/^@/, "");
  return jsonResponse({ ok: true, botUrl: `https://t.me/${botUsername}?start=unlock_${id}` });
}

async function handleDeliver(request, env) {
  let body;
  try {
    body = await request.json();
  } catch {
    return jsonResponse({ ok: false, error: "Invalid request body" }, 400);
  }

  const id = extractTokenId(body.id || body.sig);
  const userChatId = Number(body.chat_id || 0);
  if (!id || !Number.isSafeInteger(userChatId) || userChatId <= 0) {
    return jsonResponse({ ok: false, error: "Invalid id or chat_id" }, 400);
  }

  const unlockedFlag = env.STATS_KV ? await env.STATS_KV.get(`unlocked:${id}`) : null;
  if (!unlockedFlag) {
    return jsonResponse({ ok: false, error: "Complete the ad step first" }, 403);
  }

  const result = await deliverToChat(env, id, userChatId);
  if (!result.ok) {
    return jsonResponse({ ok: false, error: result.error, details: result.details }, result.status || 400);
  }

  await env.STATS_KV.delete(`unlocked:${id}`);
  return jsonResponse({
    ok: true,
    name: result.title,
    delivered: result.delivered,
    partial: result.partial,
    failed: result.failed
  });
}

async function deliverToChat(env, id, userChatId) {
  if (!env.STATS_KV) return { ok: false, status: 500, error: "STATS_KV binding missing" };

  const rateKey = `rl:${userChatId}`;
  if (await env.STATS_KV.get(rateKey)) {
    return { ok: false, status: 429, error: "Too many requests. Wait a few seconds." };
  }
  await env.STATS_KV.put(rateKey, "1", { expirationTtl: 5 });

  const rawPayload = await env.STATS_KV.get(`tok:${id}`);
  if (!rawPayload) return { ok: false, status: 404, error: "Invalid or expired link" };

  const payload = JSON.parse(rawPayload);
  const ids = Array.isArray(payload.ids) ? payload.ids : [];
  const title = payload.name || "Protected File";
  const dbChannelId = Number(env.DB_CHANNEL_ID || FALLBACK_DB_CHANNEL_ID);

  if (!ids.length) {
    return { ok: false, status: 400, error: "No file IDs stored for this link" };
  }

  let delivered = 0;
  const errors = [];

  for (const messageId of ids) {
    let res = await tgCall(env, "copyMessage", {
      chat_id: userChatId,
      from_chat_id: dbChannelId,
      message_id: messageId
    });

    if (!res.ok) {
      const fwd = await tgCall(env, "forwardMessage", {
        chat_id: userChatId,
        from_chat_id: dbChannelId,
        message_id: messageId
      });
      if (fwd.ok) {
        delivered++;
        await sleep(60);
        continue;
      }
      errors.push({
        messageId,
        copyError: res.description || "copyMessage failed",
        forwardError: fwd.description || "forwardMessage failed"
      });
      if (res.parameters?.retry_after) {
        await sleep(Math.min(res.parameters.retry_after * 1000, 3000));
      }
    } else {
      delivered++;
    }
    await sleep(60);
  }

  if (delivered === 0) {
    const firstErr = errors[0];
    const msg = firstErr
      ? `copy: ${firstErr.copyError} | forward: ${firstErr.forwardError}`
      : "Telegram delivery failed";
    return { ok: false, status: 502, error: msg, details: errors };
  }

  await incrementStat(env, "deliveries");
  await trackUniqueUser(env, userChatId);

  return { ok: true, title, delivered, partial: delivered < ids.length, failed: errors.length };
}

function buildShortGateLink(gateUrl, id) {
  const base = (gateUrl || FALLBACK_GATE_URL).replace(/\/+$/, "");
  const sep = base.includes("?") ? "&" : "?";
  return `${base}${sep}id=${encodeURIComponent(id)}`;
}

async function createShortPayloadId(env, payload) {
  const id = crypto.randomUUID().replace(/-/g, "").slice(0, 12);
  if (env.STATS_KV) {
    await env.STATS_KV.put(`tok:${id}`, JSON.stringify(payload), { expirationTtl: 86400 });
  }
  return id;
}

async function getAdminSession(env, userId) {
  if (!env.STATS_KV) return null;
  const raw = await env.STATS_KV.get(`sess:${userId}`);
  return raw ? JSON.parse(raw) : null;
}
async function setAdminSession(env, userId, session) {
  if (!env.STATS_KV) return;
  await env.STATS_KV.put(`sess:${userId}`, JSON.stringify(session), { expirationTtl: 1800 });
}
async function clearAdminSession(env, userId) {
  if (!env.STATS_KV) return;
  await env.STATS_KV.delete(`sess:${userId}`);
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
