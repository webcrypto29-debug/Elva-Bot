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

async function handleUpdate(update, env, workerOrigin) {
  const cb = update.callback_query;
  if (cb) {
    return handleCallback(cb, env);
  }

  const msg = update.message || update.edited_message;
  if (!msg) return { skipped: "no_message" };

  const chatId = msg.chat.id;
  const userId = msg.from?.id;
  const text = (msg.text || "").trim();
  const adminId = Number(env.ADMIN_ID || FALLBACK_ADMIN_ID);
  const gateBase = env.GATE_URL || FALLBACK_GATE_URL;

  // Handle Telegram WebApp sendData payload (for any user)
  if (msg.web_app_data?.data) {
    return handleWebAppData(msg.web_app_data.data, chatId, env);
  }

  // Normal User Flow (Strictly Start -> Telegram WebApp Gate -> Unlocked Delivery)
  if (userId !== adminId) {
    if (text.startsWith("/start")) {
      const parts = text.split(/\s+/);
      const payloadParam = (parts[1] || "").trim();

      if (payloadParam.startsWith("dl_")) {
        const sig = payloadParam.slice(3);
        if (!/^[a-f0-9]{32}$/.test(sig)) {
          return {
            invalidLink: await tgCall(env, "sendMessage", {
              chat_id: chatId,
              text: "Invalid or expired link."
            })
          };
        }

        const raw = env.STATS_KV ? await env.STATS_KV.get(`tok:${sig}`) : null;
        if (!raw) {
          return {
            expiredLink: await tgCall(env, "sendMessage", {
              chat_id: chatId,
              text: "This link has expired or was already claimed."
            })
          };
        }

        const parsed = JSON.parse(raw);
        const title = parsed.name || "Protected File";
        const gateLink = buildGateLink(gateBase, workerOrigin, sig, title);

        return {
          gatePrompt: await tgCall(env, "sendMessage", {
            chat_id: chatId,
            text: `File: ${title}\n\nTap below to watch the ad and unlock your file inside Telegram.`,
            reply_markup: {
              inline_keyboard: [
                [{ text: "Open & Unlock File", web_app: { url: gateLink } }]
              ]
            }
          })
        };
      }

      if (payloadParam.startsWith("unlock_")) {
        const sig = payloadParam.slice(7);
        if (!/^[a-f0-9]{32}$/.test(sig)) {
          return {
            invalidUnlock: await tgCall(env, "sendMessage", {
              chat_id: chatId,
              text: "Invalid unlock token."
            })
          };
        }

        const unlockedFlag = env.STATS_KV ? await env.STATS_KV.get(`unlocked:${sig}`) : null;
        if (!unlockedFlag) {
          const gateLink = buildGateLink(gateBase, workerOrigin, sig, "Protected File");
          return {
            notUnlocked: await tgCall(env, "sendMessage", {
              chat_id: chatId,
              text: "Complete the ad step first to unlock your file.",
              reply_markup: {
                inline_keyboard: [
                  [{ text: "Open & Unlock File", web_app: { url: gateLink } }]
                ]
              }
            })
          };
        }

        await env.STATS_KV.delete(`unlocked:${sig}`);
        const result = await deliverToChat(env, sig, chatId);
        if (result.ok) {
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
          "1. Tap Generate Link (or /genlink)\n" +
          "2. Enter a link name\n" +
          "3. Send/forward the file, video, or message",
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
    return {
      cancelReply: await tgCall(env, "sendMessage", {
        chat_id: chatId,
        text: "Operation cancelled."
      })
    };
  }

  if (text === "/stats") {
    const stats = await getStats(env);
    return {
      statsReply: await tgCall(env, "sendMessage", {
        chat_id: chatId,
        text:
          `System Stats\n` +
          `• Links Created: ${stats.linksCreated}\n` +
          `• Deliveries: ${stats.deliveries}\n` +
          `• Unique Users: ${stats.uniqueUsers}`
      })
    };
  }

  if (text.startsWith("/genlink")) {
    const parts = text.split(/\s+/);
    const inlineName = text.replace(/^\/genlink\s*/i, "").trim();
    const maybeGate = parts.find((p) => p.startsWith("http"));
    const cleanName = maybeGate ? inlineName.replace(maybeGate, "").trim() : inlineName;

    if (cleanName && !/^\d+$/.test(cleanName)) {
      await setAdminSession(env, userId, {
        step: "waiting_files",
        mode: "single",
        name: cleanName,
        gateUrl: maybeGate || gateBase,
        ids: []
      });
      return {
        promptFiles: await tgCall(env, "sendMessage", {
          chat_id: chatId,
          text: `Name saved: ${cleanName}\nNow send or forward the file, video, document, or message.`
        })
      };
    }

    await setAdminSession(env, userId, {
      step: "waiting_name",
      mode: "single",
      gateUrl: gateBase,
      ids: []
    });
    return {
      promptName: await tgCall(env, "sendMessage", {
        chat_id: chatId,
        text: "Enter a name for this link (e.g., Notes PDF or Episode 01). Send /cancel to abort."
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
        text: `Batch Mode: ${customName}\nSend all files one by one, then send /done.`
      })
    };
  }

  const session = await getAdminSession(env, userId);
  if (!session) return { skipped: "no_session" };

  if (session.step === "waiting_name") {
    if (!text || text.startsWith("/")) {
      return {
        invalidName: await tgCall(env, "sendMessage", {
          chat_id: chatId,
          text: "Please enter a valid name or send /cancel."
        })
      };
    }

    session.step = "waiting_files";
    session.name = text.slice(0, 80);
    await setAdminSession(env, userId, session);

    return {
      nameSaved: await tgCall(env, "sendMessage", {
        chat_id: chatId,
        text: `Name saved: ${session.name}\nNow send or forward the file, video, photo, document, or message.`
      })
    };
  }

  if (session.step === "waiting_files") {
    if (text === "/done") {
      if (!session.ids.length) {
        return {
          emptyBatch: await tgCall(env, "sendMessage", {
            chat_id: chatId,
            text: "No files added yet. Send at least 1 file or /cancel."
          })
        };
      }
      return finalizeAdminLink(env, userId, chatId, workerOrigin, session);
    }

    const stored = await storeMessageInDbChannel(env, chatId, msg.message_id);
    if (!stored.ok) {
      return {
        storeError: await tgCall(env, "sendMessage", {
          chat_id: chatId,
          text: `DB channel save failed: ${stored.error}`
        })
      };
    }

    session.ids.push(stored.dbMessageId);
    await setAdminSession(env, userId, session);

    if (session.mode === "single") {
      return finalizeAdminLink(env, userId, chatId, workerOrigin, session);
    }

    return {
      queued: await tgCall(env, "sendMessage", {
        chat_id: chatId,
        text: `Added (${session.ids.length} files). Send more or type /done.`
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

  if (parsed?.action !== "claim_file" || !/^[a-f0-9]{32}$/.test(String(parsed.sig || ""))) {
    return { invalidClaim: true };
  }

  const sig = String(parsed.sig);
  const unlockedFlag = env.STATS_KV ? await env.STATS_KV.get(`unlocked:${sig}`) : null;
  if (!unlockedFlag) {
    return {
      notUnlocked: await tgCall(env, "sendMessage", {
        chat_id: chatId,
        text: "Please complete the ad step first before claiming the file."
      })
    };
  }

  await env.STATS_KV.delete(`unlocked:${sig}`);
  const result = await deliverToChat(env, sig, chatId);
  if (result.ok) {
    return {
      webAppDelivered: await tgCall(env, "sendMessage", {
        chat_id: chatId,
        text: `Delivered: ${result.title} (${result.delivered} file${result.delivered > 1 ? "s" : ""}).`
      })
    };
  }

  return {
    webAppError: await tgCall(env, "sendMessage", {
      chat_id: chatId,
      text: `Delivery failed: ${result.error}`
    })
  };
}

async function handleCallback(cb, env) {
  const data = cb.data || "";
  const chatId = cb.message?.chat?.id;
  const userId = cb.from?.id;
  const adminId = Number(env.ADMIN_ID || FALLBACK_ADMIN_ID);

  await tgCall(env, "answerCallbackQuery", { callback_query_id: cb.id });
  if (!chatId || userId !== adminId) return { skipped: "callback_non_admin" };

  if (data === "cmd_genlink") {
    await setAdminSession(env, userId, {
      step: "waiting_name",
      mode: "single",
      gateUrl: env.GATE_URL || FALLBACK_GATE_URL,
      ids: []
    });
    return {
      cbGenlink: await tgCall(env, "sendMessage", {
        chat_id: chatId,
        text: "Enter the name for this link (e.g., Notes PDF):"
      })
    };
  }

  if (data === "cmd_batch") {
    await setAdminSession(env, userId, {
      step: "waiting_files",
      mode: "batch",
      name: "Batch Files",
      gateUrl: env.GATE_URL || FALLBACK_GATE_URL,
      ids: []
    });
    return {
      cbBatch: await tgCall(env, "sendMessage", {
        chat_id: chatId,
        text: "Send all files and type /done when finished."
      })
    };
  }

  if (data === "cmd_stats") {
    const stats = await getStats(env);
    return {
      cbStats: await tgCall(env, "sendMessage", {
        chat_id: chatId,
        text:
          `System Stats\n` +
          `• Links Created: ${stats.linksCreated}\n` +
          `• Deliveries: ${stats.deliveries}\n` +
          `• Unique Users: ${stats.uniqueUsers}`
      })
    };
  }

  if (data === "cmd_cancel") {
    await clearAdminSession(env, userId);
    return {
      cbCancel: await tgCall(env, "sendMessage", {
        chat_id: chatId,
        text: "Process cancelled."
      })
    };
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
  if (!res.ok || !res.result?.message_id) {
    return { ok: false, error: res.description || "copyMessage failed" };
  }
  return { ok: true, dbMessageId: res.result.message_id };
}

async function finalizeAdminLink(env, userId, chatId, workerOrigin, session) {
  const payload = {
    type: session.ids.length > 1 ? "batch" : "single",
    name: session.name || "Protected File",
    ids: session.ids
  };
  const sig = await createPayloadToken(env, payload);
  await clearAdminSession(env, userId);
  await incrementStat(env, "linksCreated");

  const gateUrl = session.gateUrl || env.GATE_URL || FALLBACK_GATE_URL;
  const gateLink = buildGateLink(gateUrl, workerOrigin, sig, payload.name);

  return {
    linkReady: await tgCall(env, "sendMessage", {
      chat_id: chatId,
      text:
        `Link Ready\n\n` +
        `• Name: ${payload.name}\n` +
        `• Files: ${payload.ids.length}\n\n` +
        `Shareable Gate Link:\n${gateLink}`,
      reply_markup: {
        inline_keyboard: [
          [{ text: "Open & Unlock (In Telegram)", web_app: { url: gateLink } }]
        ]
      }
    })
  };
}

async function handleMeta(url, env) {
  const sig = (url.searchParams.get("sig") || "").trim();
  if (!/^[a-f0-9]{32}$/.test(sig)) {
    return jsonResponse({ ok: false, error: "Invalid sig" }, 400);
  }
  if (!env.STATS_KV) {
    return jsonResponse({ ok: false, error: "STATS_KV binding missing" }, 500);
  }
  const raw = await env.STATS_KV.get(`tok:${sig}`);
  if (!raw) {
    return jsonResponse({ ok: false, error: "Link expired or already claimed" }, 404);
  }
  const parsed = JSON.parse(raw);
  return jsonResponse({
    ok: true,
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

  const sig = String(body.sig || "").trim();
  if (!/^[a-f0-9]{32}$/.test(sig)) {
    return jsonResponse({ ok: false, error: "Invalid sig" }, 400);
  }
  if (!env.STATS_KV) {
    return jsonResponse({ ok: false, error: "STATS_KV binding missing" }, 500);
  }

  const raw = await env.STATS_KV.get(`tok:${sig}`);
  if (!raw) {
    return jsonResponse({ ok: false, error: "Link expired or already claimed" }, 404);
  }

  await env.STATS_KV.put(`unlocked:${sig}`, "1", { expirationTtl: 900 });
  const botUsername = String(env.BOT_USERNAME || FALLBACK_BOT_USERNAME).replace(/^@/, "");
  return jsonResponse({
    ok: true,
    botUrl: `https://t.me/${botUsername}?start=unlock_${sig}`
  });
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

  const unlockedFlag = env.STATS_KV ? await env.STATS_KV.get(`unlocked:${sig}`) : null;
  if (!unlockedFlag) {
    return jsonResponse({ ok: false, error: "Complete the ad step first" }, 403);
  }

  await env.STATS_KV.delete(`unlocked:${sig}`);
  const result = await deliverToChat(env, sig, userChatId);
  if (!result.ok) {
    return jsonResponse({ ok: false, error: result.error, details: result.details }, result.status || 400);
  }

  return jsonResponse({
    ok: true,
    name: result.title,
    delivered: result.delivered,
    partial: result.partial,
    failed: result.failed
  });
}

async function deliverToChat(env, sig, userChatId) {
  if (!/^[a-f0-9]{32}$/.test(sig)) {
    return { ok: false, status: 400, error: "Invalid token" };
  }
  if (!env.STATS_KV) {
    return { ok: false, status: 500, error: "STATS_KV binding missing" };
  }

  const rateKey = `rl:${userChatId}`;
  if (await env.STATS_KV.get(rateKey)) {
    return { ok: false, status: 429, error: "Too many requests. Wait a few seconds." };
  }
  await env.STATS_KV.put(rateKey, "1", { expirationTtl: 10 });

  const rawPayload = await env.STATS_KV.get(`tok:${sig}`);
  if (!rawPayload) {
    return { ok: false, status: 404, error: "Invalid or expired link" };
  }

  const payload = JSON.parse(rawPayload);
  const ids = Array.isArray(payload.ids) ? payload.ids : [];
  const title = payload.name || "Protected File";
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
    return { ok: false, status: 502, error: "Telegram copyMessage failed", details: errors };
  }

  await incrementStat(env, "deliveries");
  await trackUniqueUser(env, userChatId);

  return {
    ok: true,
    title,
    delivered,
    partial: delivered < ids.length,
    failed: errors.length
  };
}

function buildGateLink(gateUrl, workerOrigin, sig, title) {
  const base = gateUrl || workerOrigin;
  const sep = base.includes("?") ? "&" : "?";
  return (
    `${base}${sep}sig=${encodeURIComponent(sig)}` +
    `&api=${encodeURIComponent(workerOrigin)}` +
    `&name=${encodeURIComponent(title)}`
  );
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
