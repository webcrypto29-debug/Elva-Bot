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
      const dbChannelId = Number(env.DB_CHANNEL_ID || FALLBACK_DB_CHANNEL_ID);
      const chatCheck = await tgCall(env, "getChat", { chat_id: dbChannelId });
      return jsonResponse({
        ok: true,
        kv: Boolean(env.STATS_KV),
        dbChannelId,
        dbChannelReachable: Boolean(chatCheck.ok),
        dbChannelError: chatCheck.ok ? null : chatCheck.description
      });
    }

    return new Response("Worker is running.", { status: 200 });
  }
};

function extractTokenId(raw) {
  const clean = String(raw || "").trim();
  return ID_REGEX.test(clean) ? clean : "";
}

function safeJsonParse(raw, fallback = null) {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

function extractMediaDescriptor(msg) {
  if (msg.document?.file_id) {
    return { kind: "document", file_id: msg.document.file_id, caption: msg.caption || "" };
  }
  if (msg.video?.file_id) {
    return { kind: "video", file_id: msg.video.file_id, caption: msg.caption || "" };
  }
  if (msg.audio?.file_id) {
    return { kind: "audio", file_id: msg.audio.file_id, caption: msg.caption || "" };
  }
  if (Array.isArray(msg.photo) && msg.photo.length > 0) {
    const best = msg.photo[msg.photo.length - 1];
    return { kind: "photo", file_id: best.file_id, caption: msg.caption || "" };
  }
  return null;
}

async function registerKnownUser(env, chatId) {
  if (!env.STATS_KV || !chatId) return;
  await env.STATS_KV.put(`user:${chatId}`, "1");
}

async function backupPayloadToDbChannel(env, id, payload) {
  const dbChannelId = Number(env.DB_CHANNEL_ID || FALLBACK_DB_CHANNEL_ID);
  const compact = JSON.stringify({
    id,
    type: payload.type || "single",
    name: payload.name || "Protected File",
    items: payload.items || [],
    gateUrl: payload.gateUrl || FALLBACK_GATE_URL
  });

  const res = await tgCall(env, "sendMessage", {
    chat_id: dbChannelId,
    text: `ELVA_BAK:${id}\n${compact}`
  });

  return res.ok ? res.result?.message_id || null : null;
}

async function getTokenPayload(env, id) {
  if (!env.STATS_KV || !id) return null;
  const raw = await env.STATS_KV.get(`tok:${id}`);
  if (!raw) return null;
  return safeJsonParse(raw, null);
}

async function incrementCounter(env, key) {
  if (!env.STATS_KV) return 0;
  const current = Number((await env.STATS_KV.get(key)) || 0);
  const next = current + 1;
  await env.STATS_KV.put(key, String(next));
  return next;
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

  await registerKnownUser(env, chatId);

  if (userId !== adminId) {
    if (text.startsWith("/start")) {
      const parts = text.split(/\s+/);
      const payloadParam = (parts[1] || "").trim();

      if (payloadParam.startsWith("dl_")) {
        const id = extractTokenId(payloadParam.slice(3));
        if (!id) {
          return { invalidLink: await tgCall(env, "sendMessage", { chat_id: chatId, text: "Invalid or expired link." }) };
        }
        const parsed = await getTokenPayload(env, id);
        if (!parsed) {
          return { expiredLink: await tgCall(env, "sendMessage", { chat_id: chatId, text: "This link has expired." }) };
        }

        const clicks = await incrementCounter(env, `clicks:${id}`);
        await appendStatsIndex(env, id);

        const views = Number((env.STATS_KV && (await env.STATS_KV.get(`views:${id}`))) || 0);
        const gateLink = buildGateLink(parsed.gateUrl || gateBase, id, chatId, workerOrigin);
        return {
          gatePrompt: await tgCall(env, "sendMessage", {
            chat_id: chatId,
            text:
              `File: ${parsed.name || "Protected File"}\n` +
              `Clicks: ${clicks} | Views: ${views}\n\n` +
              `Tap below to watch the ad and get your file:`,
            reply_markup: {
              inline_keyboard: [[{ text: "Open Gate & Watch Ad", url: gateLink }]]
            }
          })
        };
      }

      return {
        nonAdminStart: await tgCall(env, "sendMessage", {
          chat_id: chatId,
          text: "Welcome to Elva File Bot. Open your official file link to unlock files."
        })
      };
    }
    return { skipped: "non_admin" };
  }

  if (text.startsWith("/start")) {
    return {
      startReply: await tgCall(env, "sendMessage", {
        chat_id: chatId,
        text:
          "Elva File Gate Bot (Admin)\n" +
          "• /genlink <name> — Single file link\n" +
          "• /batch <name> — Multiple files link (end with /done)\n" +
          "• /stats — Clicks & view counts per file/batch\n" +
          "• /revive <id> <msgId1> [msgId2...] — Restore old link ID\n" +
          "• /cancel — Cancel current flow"
      })
    };
  }

  if (text === "/cancel") {
    await clearAdminSession(env, userId);
    return { cancelReply: await tgCall(env, "sendMessage", { chat_id: chatId, text: "Cancelled." }) };
  }

  if (text === "/stats") {
    return handleAdminStats(env, chatId);
  }

  if (text.startsWith("/revive ")) {
    const parts = text.split(/\s+/);
    const id = extractTokenId(parts[1]);
    const msgIds = parts.slice(2).map(Number).filter((n) => Number.isInteger(n) && n > 0);
    if (!id || !msgIds.length || !env.STATS_KV) {
      return {
        reviveErr: await tgCall(env, "sendMessage", {
          chat_id: chatId,
          text: "Usage: /revive <id> <dbMsgId1> [dbMsgId2...]"
        })
      };
    }
    const existing = (await getTokenPayload(env, id)) || {};
    const payload = {
      type: msgIds.length > 1 ? "batch" : "single",
      name: existing.name || `Recovered ${id}`,
      items: msgIds.map((dbMessageId) => ({ dbMessageId, media: null })),
      api: workerOrigin,
      gateUrl: existing.gateUrl || gateBase
    };
    const bakMsgId = await backupPayloadToDbChannel(env, id, payload);
    payload.bakMsgId = bakMsgId;

    await env.STATS_KV.put(`tok:${id}`, JSON.stringify(payload));
    await appendStatsIndex(env, id);

    return {
      revived: await tgCall(env, "sendMessage", {
        chat_id: chatId,
        text: `Revived (Permanent): ${buildBotStartLink(env, id)}${bakMsgId ? `\nDB Backup Msg ID: ${bakMsgId}` : ""}`
      })
    };
  }

  if (text.startsWith("/genlink")) {
    const inlineName = text.replace(/^\/genlink\s*/i, "").trim();
    if (inlineName && !/^\d+$/.test(inlineName)) {
      await setAdminSession(env, userId, { step: "waiting_files", mode: "single", name: inlineName, gateUrl: gateBase, items: [] });
      return { promptFiles: await tgCall(env, "sendMessage", { chat_id: chatId, text: `Name saved: ${inlineName}\nSend the file.` }) };
    }
    await setAdminSession(env, userId, { step: "waiting_name", mode: "single", gateUrl: gateBase, items: [] });
    return { promptName: await tgCall(env, "sendMessage", { chat_id: chatId, text: "Enter a name for this link." }) };
  }

  if (text.startsWith("/batch")) {
    const customName = text.replace(/^\/batch\s*/i, "").trim() || "Batch Files";
    await setAdminSession(env, userId, { step: "waiting_files", mode: "batch", name: customName, gateUrl: gateBase, items: [] });
    return { batchStart: await tgCall(env, "sendMessage", { chat_id: chatId, text: `Batch: ${customName}\nSend files, then /done.` }) };
  }

  const session = await getAdminSession(env, userId);
  if (!session) return { skipped: "no_session" };

  if (session.step === "waiting_name") {
    if (!text || text.startsWith("/")) {
      return { invalidName: await tgCall(env, "sendMessage", { chat_id: chatId, text: "Enter a valid name." }) };
    }
    session.step = "waiting_files";
    session.name = text.slice(0, 80);
    await setAdminSession(env, userId, session);
    return { nameSaved: await tgCall(env, "sendMessage", { chat_id: chatId, text: `Name saved: ${session.name}\nNow send the file.` }) };
  }

  if (session.step === "waiting_files") {
    if (text === "/done") {
      if (!session.items.length) {
        return { emptyBatch: await tgCall(env, "sendMessage", { chat_id: chatId, text: "No files added yet." }) };
      }
      return finalizeAdminLink(env, userId, chatId, workerOrigin, session);
    }

    if (text.startsWith("/")) {
      return { ignoredCommand: await tgCall(env, "sendMessage", { chat_id: chatId, text: "Send a file, /done, or /cancel." }) };
    }

    const media = extractMediaDescriptor(msg);
    const stored = await storeMessageInDbChannel(env, chatId, msg.message_id);
    if (!stored.ok && !media) {
      return { storeError: await tgCall(env, "sendMessage", { chat_id: chatId, text: `Save failed: ${stored.error}` }) };
    }

    session.items.push({
      dbMessageId: stored.ok ? stored.dbMessageId : null,
      media
    });
    await setAdminSession(env, userId, session);

    if (session.mode === "single") {
      return finalizeAdminLink(env, userId, chatId, workerOrigin, session);
    }
    return { queued: await tgCall(env, "sendMessage", { chat_id: chatId, text: `Added (${session.items.length}). Send more or /done.` }) };
  }

  return { skipped: "unhandled" };
}

async function handleAdminStats(env, chatId) {
  if (!env.STATS_KV) {
    return tgCall(env, "sendMessage", { chat_id: chatId, text: "STATS_KV not bound." });
  }

  const indexRaw = await env.STATS_KV.get("stats:index");
  const ids = safeJsonParse(indexRaw, []);

  if (!Array.isArray(ids) || !ids.length) {
    return tgCall(env, "sendMessage", { chat_id: chatId, text: "Abhi koi stats record nahi hai." });
  }

  const rows = [];
  let totalClicks = 0;
  let totalViews = 0;

  for (const id of ids.slice(-50)) {
    const parsed = await getTokenPayload(env, id);
    const clicks = Number((await env.STATS_KV.get(`clicks:${id}`)) || 0);
    const views = Number((await env.STATS_KV.get(`views:${id}`)) || 0);
    totalClicks += clicks;
    totalViews += views;

    const name = parsed?.name || "Recovered / Backup Missing";
    const type = parsed?.type || "file";
    const dropped = Math.max(0, clicks - views);
    rows.push({ id, name, type, clicks, views, dropped });
  }

  rows.sort((a, b) => b.clicks - a.clicks || b.views - a.views);
  const lines = [
    `📊 Elva Stats (Clicks: ${totalClicks} | Views: ${totalViews})`,
    ""
  ];
  for (const r of rows.slice(0, 20)) {
    lines.push(
      `• ${r.id} [${r.type}] — ${r.clicks} clicks, ${r.views} views (drop: ${r.dropped}) | ${r.name}`
    );
  }
  return tgCall(env, "sendMessage", { chat_id: chatId, text: lines.join("\n") });
}

async function appendStatsIndex(env, id) {
  if (!env.STATS_KV) return;
  const raw = await env.STATS_KV.get("stats:index");
  const list = safeJsonParse(raw, []);
  if (!Array.isArray(list)) return;
  if (!list.includes(id)) {
    list.push(id);
    if (list.length > 200) list.splice(0, list.length - 200);
    await env.STATS_KV.put("stats:index", JSON.stringify(list));
  }
}

async function handleCallback(cb, env) {
  await tgCall(env, "answerCallbackQuery", { callback_query_id: cb.id });
  return { ok: true };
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
  return { ok: false, error: res.description || "copyMessage failed" };
}

function buildBotStartLink(env, id) {
  const botUsername = String(env.BOT_USERNAME || FALLBACK_BOT_USERNAME).replace(/^@/, "");
  return `https://t.me/${botUsername}?start=dl_${encodeURIComponent(id)}`;
}

function buildGateLink(gateUrl, id, chatId, apiOrigin) {
  const base = (gateUrl || FALLBACK_GATE_URL).replace(/\/+$/, "");
  const sep = base.includes("?") ? "&" : "?";
  const uidPart = chatId ? `&uid=${encodeURIComponent(String(chatId))}` : "";
  const apiPart = apiOrigin ? `&api=${encodeURIComponent(apiOrigin)}` : "";
  return `${base}${sep}id=${encodeURIComponent(id)}${uidPart}${apiPart}`;
}

async function finalizeAdminLink(env, userId, chatId, workerOrigin, session) {
  const gateUrl = session.gateUrl || env.GATE_URL || FALLBACK_GATE_URL;
  const payload = {
    type: session.items.length > 1 ? "batch" : "single",
    name: session.name || "Protected File",
    items: session.items,
    api: workerOrigin,
    gateUrl
  };
  const id = await createShortPayloadId(env, payload);
  await clearAdminSession(env, userId);

  const shareLink = buildBotStartLink(env, id);

  return {
    linkReady: await tgCall(env, "sendMessage", {
      chat_id: chatId,
      text:
        `Link Ready (ID: ${id} • Permanent + DB Backup)\n` +
        `Name: ${payload.name}\n` +
        `Files: ${payload.items.length}\n\n` +
        `Share Link:\n${shareLink}`
    })
  };
}

async function handleMeta(url, env) {
  const id = extractTokenId(url.searchParams.get("id") || url.searchParams.get("sig") || url.searchParams.get("tgWebAppStartParam"));
  if (!id) return jsonResponse({ ok: false, error: "Invalid id" }, 400);
  if (!env.STATS_KV) return jsonResponse({ ok: false, error: "STATS_KV binding missing" }, 500);

  const parsed = await getTokenPayload(env, id);
  if (!parsed) return jsonResponse({ ok: false, error: "Link expired" }, 404);

  const count = Array.isArray(parsed.items) ? parsed.items.length : (parsed.ids?.length || 1);
  const clicks = Number((await env.STATS_KV.get(`clicks:${id}`)) || 0);
  const views = Number((await env.STATS_KV.get(`views:${id}`)) || 0);
  return jsonResponse({ ok: true, id, name: parsed.name || "Protected File", count, clicks, views });
}

async function handleUnlock(request, env) {
  let body;
  try { body = await request.json(); } catch { return jsonResponse({ ok: false, error: "Invalid JSON" }, 400); }
  const id = extractTokenId(body.id || body.sig);
  const chatId = Number(body.chat_id || 0);
  if (!id || !env.STATS_KV) return jsonResponse({ ok: false, error: "Invalid request or KV missing" }, 400);

  const parsed = await getTokenPayload(env, id);
  if (!parsed) return jsonResponse({ ok: false, error: "Link expired" }, 404);

  const key = chatId > 0 ? `unlocked:${id}:${chatId}` : `unlocked:${id}`;
  await env.STATS_KV.put(key, "1", { expirationTtl: 900 });
  return jsonResponse({ ok: true });
}

async function handleDeliver(request, env) {
  let body;
  try { body = await request.json(); } catch { return jsonResponse({ ok: false, error: "Invalid JSON" }, 400); }

  const id = extractTokenId(body.id || body.sig);
  const userChatId = Number(body.chat_id || 0);
  if (!id || !Number.isSafeInteger(userChatId) || userChatId <= 0) {
    return jsonResponse({ ok: false, error: "Open the link from the bot first." }, 400);
  }

  const userKey = `unlocked:${id}:${userChatId}`;
  const legacyKey = `unlocked:${id}`;
  const unlockedFlag = env.STATS_KV
    ? ((await env.STATS_KV.get(userKey)) || (await env.STATS_KV.get(legacyKey)))
    : null;

  if (!unlockedFlag) {
    return jsonResponse({ ok: false, error: "Complete the ad step first" }, 403);
  }

  const result = await deliverToChat(env, id, userChatId);
  if (!result.ok) {
    return jsonResponse({ ok: false, error: result.error, details: result.details }, result.status || 400);
  }

  await env.STATS_KV.delete(userKey);
  await env.STATS_KV.delete(legacyKey);
  const nextViews = await incrementCounter(env, `views:${id}`);
  await appendStatsIndex(env, id);

  return jsonResponse({ ok: true, name: result.title, delivered: result.delivered, views: nextViews });
}

async function sendMediaByFileId(env, chatId, media) {
  if (!media?.file_id) return { ok: false, description: "No file_id" };
  const methodMap = {
    document: ["sendDocument", "document"],
    video: ["sendVideo", "video"],
    audio: ["sendAudio", "audio"],
    photo: ["sendPhoto", "photo"]
  };
  const pair = methodMap[media.kind];
  if (!pair) return { ok: false, description: "Unsupported media kind" };

  return tgCall(env, pair[0], {
    chat_id: chatId,
    [pair[1]]: media.file_id,
    caption: media.caption || undefined
  });
}

async function deliverToChat(env, id, userChatId) {
  if (!env.STATS_KV) return { ok: false, status: 500, error: "STATS_KV binding missing" };

  const payload = await getTokenPayload(env, id);
  if (!payload) return { ok: false, status: 404, error: "Invalid or expired link" };

  const title = payload.name || "Protected File";
  const dbChannelId = Number(env.DB_CHANNEL_ID || FALLBACK_DB_CHANNEL_ID);

  const items = Array.isArray(payload.items) && payload.items.length
    ? payload.items
    : (payload.ids || []).map((msgId) => ({ dbMessageId: msgId, media: null }));

  if (!items.length) {
    return { ok: false, status: 400, error: "No files stored for this link" };
  }

  let delivered = 0;
  const errors = [];

  for (const item of items) {
    let sent = false;

    if (item.dbMessageId) {
      const copied = await tgCall(env, "copyMessage", {
        chat_id: userChatId,
        from_chat_id: dbChannelId,
        message_id: item.dbMessageId
      });
      if (copied.ok) {
        delivered++;
        sent = true;
      } else {
        errors.push({ step: "copyMessage", error: copied.description });
      }
    }

    if (!sent && item.media?.file_id) {
      const direct = await sendMediaByFileId(env, userChatId, item.media);
      if (direct.ok) {
        delivered++;
        sent = true;
      } else {
        errors.push({ step: "sendMedia", error: direct.description });
      }
    }

    await sleep(60);
  }

  if (delivered === 0) {
    return {
      ok: false,
      status: 502,
      error: errors.map((e) => `${e.step}: ${e.error}`).join(" | ") || "Delivery failed",
      details: errors
    };
  }

  return { ok: true, title, delivered };
}

async function createShortPayloadId(env, payload) {
  const id = crypto.randomUUID().replace(/-/g, "").slice(0, 12);
  const bakMsgId = await backupPayloadToDbChannel(env, id, payload);
  const finalPayload = { ...payload, bakMsgId };

  if (env.STATS_KV) {
    await env.STATS_KV.put(`tok:${id}`, JSON.stringify(finalPayload));
    await env.STATS_KV.put(`clicks:${id}`, "0");
    await env.STATS_KV.put(`views:${id}`, "0");
    await appendStatsIndex(env, id);
  }
  return id;
}

async function getAdminSession(env, userId) {
  if (!env.STATS_KV) return null;
  const raw = await env.STATS_KV.get(`sess:${userId}`);
  return safeJsonParse(raw, null);
}
async function setAdminSession(env, userId, session) {
  if (!env.STATS_KV) return;
  await env.STATS_KV.put(`sess:${userId}`, JSON.stringify(session), { expirationTtl: 1800 });
}
async function clearAdminSession(env, userId) {
  if (!env.STATS_KV) return;
  await env.STATS_KV.delete(`sess:${userId}`);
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
