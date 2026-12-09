/**
 * Telegram webhook for @chuvava_job_bot.
 *  - Buttons under feed cards: 👍 Подаюсь / ✅ Подался / 🗑, then CV choice after "Подался"; 🎯 (referral first) is under the package.
 *    👍 = tracker row «Подать отклик» + apply package (package.js); 19:00 Warsaw reminder of what is still not applied.
 *  - A message with a vacancy link (e.g. shared from the LinkedIn app) → saved to the tracker + card.
 * Tracker writes go to the Apps Script web app (sheet-webapp.gs).
 *
 * Secrets: TELEGRAM_TOKEN, CHAT_ID, WEBHOOK_SECRET, SHEET_URL, SHEET_SECRET, GITHUB_TOKEN, PROFILE
 */
import { buildPackage, packageHtml } from "./package.js";

const REMINDER_HOUR = 19;   // Warsaw: list of 👍 offers not applied yet

const CV_LABELS = ["C# classic", "Java classic"];
const SOURCE_BY_ICON = { "🟣": "justjoin", "🟢": "nofluff", "🔵": "linkedin" };
const WORKPLACE = { remote: "🏠 remote", hybrid: "🔀 hybrid", office: "🏢 office" };
const BROWSER_HEADERS = {
  "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36",
  "Accept-Language": "en-US,en;q=0.9",
};

export default {
  async fetch(request, env, ctx) {
    if (request.method !== "POST") return new Response("job-feed bot");
    if (request.headers.get("X-Telegram-Bot-Api-Secret-Token") !== env.WEBHOOK_SECRET) {
      return new Response("forbidden", { status: 403 });
    }
    const update = await request.json();
    // Answer Telegram at once; slow work (sheet, lookups) continues in the background
    ctx.waitUntil(handle(update, env).catch((e) => console.error("update failed", e.stack || e)));
    return new Response("ok");
  },
  // Hourly cron (wrangler.toml) starts the feed workflow. A failed dispatch (expired token) is reported
  // in the chat at 9 and 15 Warsaw time instead of failing silently.
  async scheduled(event, env, ctx) {
    const hour = Number(new Date().toLocaleString("en-GB", { timeZone: "Europe/Warsaw", hour: "2-digit", hour12: false }));
    if (hour === REMINDER_HOUR) ctx.waitUntil(remindQueue(env).catch((e) => console.error("reminder failed", e.stack || e)));
    const r = await fetch("https://api.github.com/repos/Chuvava/job-feed/actions/workflows/feed.yml/dispatches", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${env.GITHUB_TOKEN}`,
        Accept: "application/vnd.github+json",
        "User-Agent": "job-feed-bot",
      },
      body: JSON.stringify({ ref: "main" }),
    });
    if (r.ok) return;
    console.error("dispatch failed", r.status, await r.text());
    if (hour === 9 || hour === 15) {
      await send(env, `⚠️ Лента не запускается: GitHub ответил ${r.status}. ` +
        (r.status === 401 ? "Токен истёк — обнови GITHUB_TOKEN (bot/: npx wrangler@4 secret put GITHUB_TOKEN)." : ""));
    }
  },
};

async function handle(update, env) {
  if (update.callback_query) return onButton(update.callback_query, env);
  if (update.message) return onMessage(update.message, env);
}

// ---------- buttons ----------

async function onButton(cb, env) {
  const msg = cb.message;
  if (!msg || String(msg.chat.id) !== String(env.CHAT_ID)) {
    return tg(env, "answerCallbackQuery", { callback_query_id: cb.id, text: "Not your bot" });
  }
  const data = cb.data || "";
  if (data === "noop") return tg(env, "answerCallbackQuery", { callback_query_id: cb.id });

  if (data === "hide") {
    const r = await tg(env, "deleteMessage", { chat_id: msg.chat.id, message_id: msg.message_id });
    // remembered in the sheet so the feed won't offer it again (sheet() never throws)
    const hidden = parseCard(msg);
    if (hidden.url) await sheet(env, { action: "hide", job: hidden });
    return tg(env, "answerCallbackQuery", {
      callback_query_id: cb.id,
      text: r.ok ? "" : "Telegram не даёт удалить сообщения старше 48 ч — удали вручную",
    });
  }

  if (data.startsWith("ap:")) return onApplyRow(cb, env, Number(data.slice(3)));
  if (/^(rt|ro|cvr):/.test(data)) return onRateButton(cb, env, data);
  if (data.startsWith("cvt:")) {
    // tailoring needs the local .docx CVs: the request waits in the tracker until "CV из бота" in Claude
    const row = Number(data.slice(4));
    const now = ((msg.text || "").match(/📊 ATS (\d+%)/) || [])[1];
    const upTo = ((msg.text || "").match(/→ до (\d+%)/) || [])[1];
    const res = await sheet(env, { action: "note", row, text: `📝 нужен CV под вакансию${now ? ` (ATS ${now}${upTo ? " → " + upTo : ""})` : ""}` });
    if (res.error) return tg(env, "answerCallbackQuery", { callback_query_id: cb.id, text: `Ошибка таблицы: ${res.error}`, show_alert: true });
    await tg(env, "editMessageReplyMarkup", {
      chat_id: msg.chat.id, message_id: msg.message_id,
      reply_markup: { inline_keyboard: (msg.reply_markup?.inline_keyboard || []).map((r) =>
        r.map((b) => (b.callback_data === data ? { text: "📝 В очереди — скажи в Claude «CV из бота»", callback_data: "noop" } : b))) },
    });
    return tg(env, "answerCallbackQuery", { callback_query_id: cb.id, text: "Записал. В чате с Claude: «CV из бота»", show_alert: true });
  }

  // 🎯 lives under the package, which is a reply to the card: the vacancy is read from that card
  const isPackage = /💰 В форму: /.test(msg.text || "");
  const job = parseCard(isPackage && msg.reply_to_message ? msg.reply_to_message : msg);
  if (data === "go" && job.url) return onGo(cb, env, job);
  if (!job.url) {
    return tg(env, "answerCallbackQuery", { callback_query_id: cb.id, text: "Не нашёл ссылку в карточке", show_alert: true });
  }

  let res, buttons, toast;
  if (data === "save") {
    res = await sheet(env, { action: "save", job });
    toast = res.existed ? `Уже в трекере, строка ${res.row}` : `Сохранено, строка ${res.row}`;
    buttons = savedButtons(res.row);
  } else if (data === "applied") {
    res = await sheet(env, { action: "applied", job });
    toast = `Отклик записан, строка ${res.row}. Какое CV?`;
    buttons = appliedButtons(res.row);
  } else if (data === "target") {
    res = await sheet(env, { action: "target", job });
    toast = `🎯 Цель, строка ${res.row}. План с рефералом — в столбце «Тактика»`;
    buttons = isPackage
      ? { inline_keyboard: (msg.reply_markup?.inline_keyboard || []).map((r) =>
          r.map((b) => (b.callback_data === "target" ? { text: "🎯 Сначала реферал", callback_data: "noop" } : b))) }
      : {
          inline_keyboard: [
            [{ text: `🎯 Цель · строка ${res.row}`, callback_data: "noop" }],
            [{ text: "✅ Подался", callback_data: "applied" }, { text: "🗑", callback_data: "hide" }],
          ],
        };
  } else if (data.startsWith("cv:")) {
    const cv = data.slice(3);
    res = await sheet(env, { action: "cv", job, cv });
    toast = `CV: ${cv}`;
    buttons = { inline_keyboard: [[{ text: `✅ Отклик · строка ${res.row} · ${cv}`, callback_data: "noop" }]] };
  } else {
    return tg(env, "answerCallbackQuery", { callback_query_id: cb.id });
  }

  if (res.error) {
    return tg(env, "answerCallbackQuery", { callback_query_id: cb.id, text: `Ошибка таблицы: ${res.error}`, show_alert: true });
  }
  await tg(env, "editMessageReplyMarkup", { chat_id: msg.chat.id, message_id: msg.message_id, reply_markup: buttons });
  if (data === "target" && job.company) await send(env, referralLinks(job.company));
  return tg(env, "answerCallbackQuery", { callback_query_id: cb.id, text: toast });
}

// 👍 Подаюсь: tracker row with next step «Подать отклик» + the package as a reply to the card
async function onGo(cb, env, job) {
  const msg = cb.message;
  await tg(env, "answerCallbackQuery", { callback_query_id: cb.id, text: "Собираю пакет…" });
  const [pkg, known] = await Promise.all([buildPackage(job, env), sheet(env, { action: "list" })]);
  const history = trackerHistory(job, known, pkg.cv);   // read before "plan" adds this vacancy's own row
  const res = await sheet(env, { action: "plan", job, cv: pkg.cv || "" });
  if (res.error) return send(env, `Не смог записать в таблицу: ${escapeHtml(res.error)}`);
  if (res.stage) {
    // already applied (or further): nothing changes in the tracker, just say so
    return tg(env, "sendMessage", {
      chat_id: env.CHAT_ID, text: [...history, "", "В трекере ничего не менял."].join("\n"), parse_mode: "HTML",
      reply_parameters: { message_id: msg.message_id, allow_sending_without_reply: true },
    });
  }
  pkg.history = history;
  await tg(env, "editMessageReplyMarkup", {
    chat_id: msg.chat.id,
    message_id: msg.message_id,
    reply_markup: {
      inline_keyboard: [
        [{ text: `👍 В очереди · строка ${res.row}`, callback_data: "noop" }],
        [{ text: "✅ Подался", callback_data: "applied" }, { text: "🗑", callback_data: "hide" }],
      ],
    },
  });
  if (pkg.error) return send(env, `⚠️ Пакет не собрал: ${escapeHtml(pkg.error)}. Строка ${res.row} в трекере есть.`);
  return tg(env, "sendMessage", {
    chat_id: env.CHAT_ID,
    text: packageHtml(job, pkg, res.row),
    parse_mode: "HTML",
    link_preview_options: { is_disabled: true },
    reply_parameters: { message_id: msg.message_id, allow_sending_without_reply: true },
    reply_markup: { inline_keyboard: [
      [{ text: `✅ Подался · ${pkg.cv}`, callback_data: `ap:${res.row}` }, { text: "🎯 Сначала реферал", callback_data: "target" }],
      ...(pkg.addable?.length || pkg.unknown?.length
        ? [[{ text: `📝 CV под вакансию${pkg.addable.length ? ` (до ${pkg.potential}%)` : ""}`, callback_data: `cvt:${res.row}` }]] : []),
    ] },
  });
}

const normCompany = (s) =>
  String(s || "").split(/\s[—–·(|]|\s-\s/)[0].toLowerCase()   // tracker cells may carry notes after " — "
    .replace(/\b(sp\.? ?z ?o\.? ?o\.?|s\.a\.?|sp\.? ?k\.?|spółka|polska|poland|group|inc\.?|ltd\.?|gmbh)(?![\p{L}\p{N}])/gu, "")
    .replace(/[^\p{L}\p{N}]+/gu, "");
const normUrl = (u) => String(u || "").trim().replace(/[?#].*$/, "").replace(/\/+$/, "").toLowerCase();

/** "Did I already apply there?" — other tracker rows of the same company, 🗑-hidden included. */
const ACTIVE = new Set(["Откликнулся", "Контакт", "HR", "Тестовое", "Техническое", "Финал", "Оффер"]);
const shortCompany = (s) => String(s || "").split(/\s[—–·(|]|\s-\s/)[0];

/** "Did I already apply there?" — a verdict line first, then rows of the same company and 🗑 history (HTML lines). */
function trackerHistory(job, known, cv) {
  if (!known || known.error || !known.rows) return ["⚠️ <b>Трекер не прочитался — дубли не проверены</b>"];
  const company = normCompany(job.company);
  const name = escapeHtml(job.company || "компанию");
  const url = normUrl(job.url);
  const sameUrl = known.rows.find((r) => normUrl(r.url) === url);
  const sameCompany = company
    ? known.rows.filter((r) => r !== sameUrl && normCompany(r.company) === company)
    : [];
  const hidden = (known.hidden || []).filter((h) => company && normCompany(h.company) === company);
  const row = (r) => `стр. ${r.row} «${escapeHtml(r.role)}» — ${escapeHtml(r.stage)}${r.cv ? ", CV " + escapeHtml(r.cv) : ""}`;

  let verdict;
  const active = sameCompany.filter((r) => ACTIVE.has(r.stage));
  if (sameUrl && sameUrl.stage === "Закрыто") {
    // the same posting is in the feed again: boards re-publish reopened recruitments under the same URL
    verdict = `♻️ <b>Вакансия снова открыта</b> — ты подавался, её закрывали (${row(sameUrl)}). ` +
      `Форму второй раз не надо: напиши рекрутеру из строки ${sameUrl.row}, что всё ещё заинтересован`;
  } else if (sameUrl && sameUrl.stage !== "Планирую отклик") {
    verdict = `⛔ <b>Уже подавался на эту вакансию</b> — ${row(sameUrl)}`;
  } else if (active.length) {
    verdict = `🟡 <b>Можно, но в ${name} уже есть отклик на другую роль</b> — подавай с тем же CV и упомяни прошлый отклик`;
  } else if (sameCompany.length) {
    verdict = `🟢 <b>Можно подаваться</b> — в ${name} подавался раньше, там всё закрыто`;
  } else {
    verdict = `🟢 <b>Можно подаваться</b> — в ${name} ещё не подавался`;
  }
  const lines = [verdict];
  if (sameUrl && sameUrl.stage === "Планирую отклик") lines.push(`📌 Эта вакансия уже была в очереди: стр. ${sameUrl.row}`);
  for (const r of sameCompany.slice(0, 5)) lines.push(`• ${escapeHtml(shortCompany(r.company))}: ${row(r)}`);
  // CV variants differ in timeline (Manual + Auto has GFT): one company should see one version
  const sentCvs = [...new Set(sameCompany.map((r) => r.cv).filter(Boolean))];
  if (cv && sentCvs.length && !sentCvs.includes(cv)) {
    lines.push(`⚠️ В ${name} уже отправлял ${escapeHtml(sentCvs.join(", "))}, а бот предлагает ${escapeHtml(cv)} — лучше то же, что раньше`);
  }
  if (hidden.length) lines.push(`🗑 Вакансии ${name} скрывал: ${hidden.length}`);
  return lines;
}

// ✅ under a package or the evening list: the row is known, the CV comes from the 👍 note in the sheet
async function onApplyRow(cb, env, row) {
  const msg = cb.message;
  const res = await sheet(env, { action: "appliedRow", row });
  if (res.error) {
    return tg(env, "answerCallbackQuery", { callback_query_id: cb.id, text: `Ошибка таблицы: ${res.error}`, show_alert: true });
  }
  const done = { text: `✅ Отклик · строка ${row}${res.cv ? " · " + res.cv : ""}`, callback_data: "noop" };
  const rows = (msg.reply_markup?.inline_keyboard || [])
    .map((r) => r.filter((b) => b.callback_data !== `ap:${row}`))
    .filter((r) => r.length);
  const isPackage = /💰 В форму: /.test(msg.text || "");
  let keyboard;
  if (isPackage) {
    // optional extras under the package, nothing to answer: most forms have no rate field at all
    const suggested = ((msg.text || "").match(/💰 В форму: ([^\n]+)/) || [])[1];
    keyboard = [[done], ...extraButtons(env, row, res.cv, suggested && suggested.split(" — ")[0].replace(/\s*\(.*\)$/, "").trim())];
  } else {
    keyboard = rows.length && rows.some((r) => r.some((b) => b.callback_data !== "noop")) ? rows : [[done]];
  }
  await tg(env, "editMessageReplyMarkup", { chat_id: msg.chat.id, message_id: msg.message_id, reply_markup: { inline_keyboard: keyboard } });
  return tg(env, "answerCallbackQuery", { callback_query_id: cb.id, text: done.text });
}

/** After ✅ under a package: the rate if the form had that field (column I "Указал: …"), or a different CV. */
function extraButtons(env, row, cv, suggested) {
  let labels = [];
  try {
    labels = JSON.parse(env.PROFILE || "{}").cvs.map((c) => c.label);
  } catch {}
  const rateRow = [
    ...(suggested && new TextEncoder().encode(`rt:${row}:${suggested}`).length <= 64
      ? [{ text: `💰 указал ${suggested}`, callback_data: `rt:${row}:${suggested}` }] : []),
    { text: "✏️ другая ставка", callback_data: `ro:${row}` },
  ];
  const cvRow = labels.filter((l) => l !== cv).map((l) => ({ text: `CV был ${l}`, callback_data: `cvr:${row}:${labels.indexOf(l)}` }));
  return [rateRow, ...(cvRow.length ? [cvRow] : [])];
}

async function onRateButton(cb, env, data) {
  const msg = cb.message;
  const [kind, rowStr, ...rest] = data.split(":");
  const row = Number(rowStr);
  const value = rest.join(":");
  const keyboard = msg.reply_markup?.inline_keyboard || [];
  const edit = (inline_keyboard) =>
    tg(env, "editMessageReplyMarkup", { chat_id: msg.chat.id, message_id: msg.message_id, reply_markup: { inline_keyboard } });
  // replace one row of the keyboard in place (done row / rate row / CV row)
  const replaceRow = (prefixes, button) =>
    keyboard.map((r) => (r.some((b) => prefixes.some((p) => b.callback_data?.startsWith(p))) ? [button] : r));
  let toast = "";
  if (kind === "ro") {
    await send(env, `Ставка для строки ${row} — напиши, например <code>130 PLN/h</code> или <code>22 000 PLN/mo</code>:`,
      { force_reply: true, input_field_placeholder: "130 PLN/h" });
  } else if (kind === "rt") {
    const res = await sheet(env, { action: "rate", row, rate: value });
    if (res.error) return tg(env, "answerCallbackQuery", { callback_query_id: cb.id, text: `Ошибка таблицы: ${res.error}`, show_alert: true });
    toast = `Записал: ${value}`;
    await edit(replaceRow(["rt:", "ro:"], { text: `💰 Указал: ${value}`, callback_data: "noop" }));
  } else if (kind === "cvr") {
    const label = JSON.parse(env.PROFILE || "{}").cvs?.[Number(value)]?.label;
    if (!label) return tg(env, "answerCallbackQuery", { callback_query_id: cb.id });
    const res = await sheet(env, { action: "cvRow", row, cv: label });
    if (res.error) return tg(env, "answerCallbackQuery", { callback_query_id: cb.id, text: `Ошибка таблицы: ${res.error}`, show_alert: true });
    toast = `CV: ${label}`;
    await edit(replaceRow(["cvr:"], { text: `📄 CV: ${label}`, callback_data: "noop" }));
  }
  return tg(env, "answerCallbackQuery", { callback_query_id: cb.id, text: toast });
}

async function remindQueue(env) {
  const res = await sheet(env, { action: "queue" });
  if (res.error) return console.error("queue failed", res.error);
  if (!res.rows?.length) return;
  const today = new Date().toLocaleDateString("sv-SE", { timeZone: "Europe/Warsaw" });
  const age = (d) => (d ? Math.round((Date.parse(today) - Date.parse(d)) / 864e5) : 0);
  const items = res.rows.sort((a, b) => (a.since || "").localeCompare(b.since || "")).slice(0, 20);
  const lines = items.map((r, i) => {
    const days = age(r.since);
    const link = r.url ? `<a href="${escapeHtml(r.url)}">${escapeHtml(r.role || "вакансия")}</a>` : escapeHtml(r.role);
    return `${i + 1}. ${link} — ${escapeHtml(r.company)}${days > 0 ? ` · ${days} дн.` : ""} (стр. ${r.row})`;
  });
  const buttons = [];
  for (let i = 0; i < items.length; i += 4) {
    buttons.push(items.slice(i, i + 4).map((r, j) => ({ text: `✅ ${i + j + 1}`, callback_data: `ap:${r.row}` })));
  }
  return send(env, [`⏰ <b>Решил подаваться, но ещё не подал: ${res.rows.length}</b>`, ...lines,
    "", "Подал — жми номер. Передумал — поменяй этап в трекере."].join("\n"), { inline_keyboard: buttons });
}

// 🎯 step 1: people to ask for a referral, 1st/2nd connections first. Searches only, nothing is sent.
function referralLinks(company) {
  const name = company
    .replace(/\b(sp\.? ?z ?o\.? ?o\.?|s\.a\.|sp\.k\.|polska|poland)/gi, "")
    .replace(/\s+/g, " ")
    .trim();
  const search = (q) =>
    "https://www.linkedin.com/search/results/people/?keywords=" + encodeURIComponent(q) +
    "&network=" + encodeURIComponent('["F","S"]');
  const link = (label, q) => `<a href="${search(q)}">${escapeHtml(label)}</a>`;
  return [
    `🔎 <b>Реферал в ${escapeHtml(name)}</b> — сначала 1-й и 2-й круг:`,
    `• ${link("QA / SDET", `${name} QA`)} · ${link("Test Automation", `${name} test automation`)}`,
    `• ${link("QA Lead / Engineering Manager", `${name} QA lead`)}`,
    `• ${link("Рекрутеры / TA", `${name} recruiter`)}`,
    `Нашёл человека — скажи мне в чате, напишу заметку (до 200 знаков).`,
  ].join("\n");
}

function savedButtons(row) {
  return {
    inline_keyboard: [
      [{ text: `⭐ В трекере · строка ${row}`, callback_data: "noop" }],
      [
        { text: "👍 Подаюсь", callback_data: "go" },
        { text: "✅ Подался", callback_data: "applied" },
        { text: "🗑", callback_data: "hide" },
      ],
    ],
  };
}

function appliedButtons(row) {
  return {
    inline_keyboard: [
      [{ text: `✅ Отклик · строка ${row}`, callback_data: "noop" }],
      CV_LABELS.map((cv) => ({ text: cv, callback_data: `cv:${cv}` })),
    ],
  };
}

/** Reads the job back from a card produced by jobfeed/telegram.py format_job (or by cardHtml below). */
function parseCard(msg) {
  const text = msg.text || "";
  const link = (msg.entities || []).find((e) => e.type === "text_link");
  const lines = text.split("\n").map((l) => l.trim()).filter(Boolean);
  const noB2b = lines[0]?.startsWith("⚠️");
  const body = noB2b ? lines.slice(1) : lines;
  const pick = (prefix) => body.find((l) => l.startsWith(prefix))?.slice(prefix.length).trim() || "";
  const sourceLine = body[body.length - 1] || "";
  return {
    url: link?.url || "",
    title: body[0] || "",
    company: pick("🏛"),
    where: body.find((l) => /^(🏠|🔀|🏢)/u.test(l)) || "",
    salary: pick("💰"),
    skills: pick("🧰"),
    source: SOURCE_BY_ICON[[...sourceLine][0]] || "ссылка",
    noB2b,
  };
}

// ---------- shared links ----------

async function onMessage(msg, env) {
  if (String(msg.chat.id) !== String(env.CHAT_ID)) return;
  const text = msg.text || msg.caption || "";
  // answer to "✏️ Другая": the bot's question carries the row number
  const rateFor = ((msg.reply_to_message?.text || "").match(/^Ставка для строки (\d+)/) || [])[1];
  if (rateFor && text.trim()) {
    const res = await sheet(env, { action: "rate", row: Number(rateFor), rate: text.trim().slice(0, 60) });
    return send(env, res.error ? `Не смог записать: ${escapeHtml(res.error)}` : `💰 Строка ${rateFor}: указал ${escapeHtml(text.trim())} — записал.`);
  }
  const url = (text.match(/https?:\/\/\S+/) || [])[0];
  if (!url) {
    return send(env, "Пришли ссылку на вакансию (JustJoin, NoFluff, LinkedIn или любой сайт) — сохраню её в трекер.");
  }
  let job;
  try {
    job = await lookup(url.replace(/[).,]+$/, ""));
  } catch (e) {
    job = { url, title: "", company: "", source: "ссылка" };
  }
  if (!job.company) job.company = guessCompanyFromShare(text);
  const res = await sheet(env, { action: "save", job });
  if (res.error) return send(env, `Не смог записать в таблицу: ${res.error}`);
  return send(env, cardHtml(job, res.existed ? "уже был в трекере" : "сохранено"), savedButtons(res.row));
}

/** LinkedIn app shares look like "Check out this job at Company: https://…" */
function guessCompanyFromShare(text) {
  const m = text.match(/job at (.+?):\s*https?:/i);
  return m ? m[1].trim() : "";
}

function cardHtml(job, status) {
  const e = escapeHtml;
  const icon = { justjoin: "🟣 JJ", nofluff: "🟢 NFJ", linkedin: "🔵 LinkedIn" }[job.source] || "🔗";
  const lines = [];
  if (job.noB2b) lines.push("⚠️ без B2B");
  lines.push(`<b>${e(job.title || "(название не определил)")}</b>`);
  lines.push(`🏛 ${e(job.company || "?")}`);
  if (job.where) lines.push(e(job.where));
  if (job.salary) lines.push(`💰 ${e(job.salary)}`);
  if (job.skills) lines.push(`🧰 ${e(job.skills)}`);
  lines.push(`${icon} · <a href="${e(job.url)}">open</a> · ${e(status)}`);
  return lines.join("\n");
}

async function lookup(url) {
  const host = new URL(url).hostname;
  if (host.includes("justjoin.it")) return justjoin(url);
  if (host.includes("nofluffjobs.com")) return nofluff(url);
  if (host.includes("linkedin.com")) return linkedin(url);
  return generic(url);
}

const money = (v) => (v == null ? "?" : Math.round(v).toLocaleString("ru-RU").replace(/ /g, " "));
const lastPathPart = (url) => new URL(url).pathname.replace(/\/+$/, "").split("/").pop();

async function justjoin(url) {
  const slug = lastPathPart(url);
  const o = await (await fetch(`https://justjoin.it/api/candidate-api/offers/${slug}`, { headers: BROWSER_HEADERS })).json();
  const units = { Hour: "h", Month: "mo", Day: "day", Year: "yr" };
  const types = o.employmentTypes || [];
  const salary = types
    .filter((t) => t.currencySource === "original" && (t.fromPerUnit != null || t.toPerUnit != null))
    .map((t) => `${money(t.fromPerUnit)}–${money(t.toPerUnit)} ${t.currency}/${units[t.unit] || t.unit} ${t.type}`)
    .join("; ");
  const contracts = [...new Set(types.map((t) => t.type).filter(Boolean))];
  const cities = [...new Set((o.locations || []).map((l) => l.city).filter(Boolean))].join(", ");
  return {
    url: `https://justjoin.it/job-offer/${slug}`,
    title: o.title,
    company: o.companyName,
    where: [WORKPLACE[o.workplaceType] || o.workplaceType, cities].filter(Boolean).join(" · "),
    salary,
    skills: (o.requiredSkills || []).map((s) => s.name).slice(0, 8).join(", "),
    source: "justjoin",
    noB2b: contracts.length > 0 && !contracts.includes("b2b") && !contracts.includes("any"),
  };
}

async function nofluff(url) {
  const id = lastPathPart(url);
  const p = await (await fetch(`https://nofluffjobs.com/api/posting/${id}`, { headers: BROWSER_HEADERS })).json();
  const sal = p.essentials?.originalSalary || {};
  const types = Object.entries(sal.types || {});
  const salary = types
    .filter(([, t]) => t.range)
    .map(([kind, t]) => `${money(t.range[0])}–${money(t.range[1])} ${sal.currency}/${(t.period || "").toLowerCase()} ${kind}`)
    .join("; ");
  const remoteDays = p.location?.remote;
  const workplace = remoteDays === 5 ? "remote" : remoteDays === 0 ? "office" : "hybrid";
  const cities = [...new Set((p.location?.places || []).map((pl) => pl.city).filter(Boolean))].join(", ");
  return {
    url: `https://nofluffjobs.com/pl/job/${id}`,
    title: p.title,
    company: p.company?.name,
    where: [WORKPLACE[workplace], cities].filter(Boolean).join(" · "),
    salary,
    skills: (p.requirements?.musts || []).map((m) => m.value).slice(0, 8).join(", "),
    source: "nofluff",
    noB2b: types.length > 0 && !types.some(([kind]) => kind === "b2b"),
  };
}

async function linkedin(url) {
  const id = (url.match(/(\d{8,})/) || [])[1];
  const clean = id ? `https://www.linkedin.com/jobs/view/${id}` : url;
  const html = await (await fetch(clean, { headers: { ...BROWSER_HEADERS, Accept: "text/html" } })).text();
  const grab = (re) => decodeEntities(((html.match(re) || [])[1] || "").replace(/<[^>]+>/g, "").trim());
  return {
    url: clean,
    title: grab(/class="[^"]*topcard__title[^"]*"[^>]*>([\s\S]*?)</) || grab(/<title>([\s\S]*?)<\/title>/),
    company: grab(/class="[^"]*topcard__org-name-link[^"]*"[^>]*>([\s\S]*?)<\/a>/),
    where: grab(/class="[^"]*topcard__flavor--bullet[^"]*"[^>]*>([\s\S]*?)</),
    source: "linkedin",
  };
}

async function generic(url) {
  const html = await (await fetch(url, { headers: { ...BROWSER_HEADERS, Accept: "text/html" } })).text();
  const og = (html.match(/property="og:title"\s+content="([^"]*)"/) || [])[1];
  const title = og || (html.match(/<title[^>]*>([\s\S]*?)<\/title>/) || [])[1] || "";
  return { url, title: decodeEntities(title.trim()), company: "", source: new URL(url).hostname };
}

// ---------- plumbing ----------

async function sheet(env, body) {
  try {
    const r = await fetch(env.SHEET_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ...body, secret: env.SHEET_SECRET }),
      redirect: "follow", // Apps Script answers via a 302 to googleusercontent.com
    });
    return await r.json();
  } catch (e) {
    return { error: String(e) };
  }
}

async function tg(env, method, body) {
  const r = await fetch(`https://api.telegram.org/bot${env.TELEGRAM_TOKEN}/${method}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  return r.json();
}

function send(env, html, buttons) {
  return tg(env, "sendMessage", {
    chat_id: env.CHAT_ID,
    text: html,
    parse_mode: "HTML",
    link_preview_options: { is_disabled: true },
    ...(buttons ? { reply_markup: buttons } : {}),
  });
}

function escapeHtml(s) {
  return String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

function decodeEntities(s) {
  return s.replace(/&amp;/g, "&").replace(/&#39;|&apos;/g, "'").replace(/&quot;/g, '"').replace(/&lt;/g, "<").replace(/&gt;/g, ">");
}
