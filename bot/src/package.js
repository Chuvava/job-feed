/**
 * 👍 Подаюсь → "apply package": which CV to send, literal ATS keyword match (like jobfeed/cvmatch.py),
 * the rate to type into the form, a short note to the recruiter and the direct apply link.
 *
 * Personal data (CV keywords, rates, note template) is NOT in this public repo: it comes from the
 * Worker secret PROFILE = contents of bot/profile.local.json (gitignored), see jobfeed/cvprofile.py.
 */
import KEYWORDS from "./keywords.json";

const BROWSER_HEADERS = {
  "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36",
  "Accept-Language": "en-US,en;q=0.9",
};
const CURRENCY = { pln: 1, eur: 4.25, usd: 3.7, chf: 4.5, gbp: 4.9 };
const GENERIC = new Set(["Test automation", "Agile", "Scrum", "Jira", "Git", "Manual testing", "REST API", "SQL"]);   // too plain for the note
// manual-role wording that never says "manual" (EN + PL); only used to pick the CV, not as an ATS keyword
const MANUAL_HINTS = /test cases?|test scenarios|test documentation|exploratory|przypadk\p{L}* testow|scenariusz\p{L}* testow|dokumentacj\p{L}* testow|testowani\p{L}* (systemów|aplikacji|oprogramowania)|zgłaszani\p{L}* błędów/iu;
const HOURS = { h: 1, hour: 1, day: 8, mo: 168, month: 168, yr: 2016, year: 2016 };

/** Same rule as cvmatch.present: whole word, case-insensitive, any alias. Returns the canonical name or null. */
function present(text, keyword) {
  for (const spelling of keyword.split("|").map((s) => s.trim()).filter(Boolean)) {
    const re = new RegExp(`(?<![\\w#+.])${spelling.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![\\w#+])`, "i");
    if (re.test(text)) return keyword.split("|")[0].trim();
  }
  return null;
}

const stripHtml = (s) =>
  String(s || "").replace(/<[^>]+>/g, " ").replace(/&nbsp;/g, " ").replace(/&amp;/g, "&").replace(/\s+/g, " ").trim();
const lastPathPart = (url) => new URL(url).pathname.replace(/\/+$/, "").split("/").pop();

/** Full vacancy text and the direct apply link; falls back to the card text when the board doesn't answer. */
async function vacancy(job) {
  try {
    const host = new URL(job.url).hostname;
    if (host.includes("justjoin.it")) {
      const o = await (await fetch(`https://justjoin.it/api/candidate-api/offers/${lastPathPart(job.url)}`, { headers: BROWSER_HEADERS })).json();
      const skills = [...(o.requiredSkills || []), ...(o.niceToHaveSkills || [])].map((s) => s.name).join(", ");
      return { text: `${o.title} ${skills} ${stripHtml(o.body)}`, applyUrl: o.applyUrl || job.url };
    }
    if (host.includes("nofluffjobs.com")) {
      const p = await (await fetch(`https://nofluffjobs.com/api/posting/${lastPathPart(job.url)}`, { headers: BROWSER_HEADERS })).json();
      const req = p.requirements || {};
      const skills = [...(req.musts || []), ...(req.nices || [])].map((m) => m.value).join(", ");
      const external = p.apply?.option === "url" && /^https?:/.test(p.company?.url || "") ? p.company.url : "";
      return {
        text: `${p.title} ${skills} ${stripHtml(p.details?.description)} ${stripHtml(req.description)}`,
        applyUrl: external || job.url,
      };
    }
    const html = await (await fetch(job.url, { headers: { ...BROWSER_HEADERS, Accept: "text/html" } })).text();
    const li = html.match(/show-more-less-html__markup[^>]*>([\s\S]*?)<\/div>/);
    return { text: `${job.title} ${stripHtml(li ? li[1] : html).slice(0, 20000)}`, applyUrl: job.url };
  } catch (e) {
    console.error("vacancy fetch failed", e.stack || e);
    return { text: "", applyUrl: job.url };
  }
}

/** Top of the salary range as typed on the card ("18 480–25 200 PLN/mo b2b; …"), B2B part preferred. */
function topOfRange(salary) {
  const parts = String(salary || "").split(";").filter((p) => p.trim());
  const b2b = parts.filter((p) => /b2b/i.test(p));
  let best = null;
  for (const part of b2b.length ? b2b : parts) {
    const m = part.match(/([\d\s  .,]+)[–-]([\d\s  .,]+)\s*([A-Za-z]{3})\s*\/\s*([A-Za-z]+)/);
    if (!m) continue;
    const top = Number(m[2].replace(/[^\d]/g, ""));
    const unit = HOURS[m[4].toLowerCase()];
    if (!top || !unit) continue;
    const perHour = (top * (CURRENCY[m[3].toLowerCase()] || 1)) / unit;
    if (!best || perHour > best.perHour) {
      best = { top, currency: m[3].toUpperCase(), unit: m[4].toLowerCase(), perHour, b2b: b2b.length > 0 };
    }
  }
  return best;
}

function rateAnswer(job, profile) {
  const r = topOfRange(job.salary);
  if (!r) return job.noB2b ? profile.uop_ask : `${profile.default_rate} (вилки нет)`;
  const fmt = (n) => Math.round(n).toLocaleString("ru-RU").replace(/\s/g, " ");
  let s = `${fmt(r.top)} ${r.currency}/${r.unit} — верх вилки`;
  if (r.unit !== "h") s += ` (≈ ${fmt(r.perHour)} PLN/h)`;
  if (!r.b2b) s += ", UoP brutto";
  if (r.perHour < profile.min_rate) s += ` ⚠️ ниже минимума ${profile.min_rate} PLN/h`;
  return s;
}

export async function buildPackage(job, env) {
  let profile;
  try {
    profile = JSON.parse(env.PROFILE || "");
  } catch {
    return { error: "нет секрета PROFILE (bot/profile.local.json)" };
  }
  const { text, applyUrl } = await vacancy(job);
  const full = `${job.title} ${job.skills || ""} ${text}`;
  const wanted = [...new Set(KEYWORDS.map((k) => present(full, k)).filter(Boolean))];

  // score each CV variant the way an ATS would: share of the vacancy's keywords literally in the CV
  const scored = profile.cvs.map((cv) => {
    const has = new Set(cv.keywords);
    const hit = wanted.filter((k) => has.has(k));
    return { label: cv.label, hit, score: wanted.length ? Math.round((100 * hit.length) / wanted.length) : null };
  });
  // CV variants share most keywords, so the choice follows the vacancy's emphasis (cvs[].prefer / avoid);
  // no signal → the first (default) CV
  const emphasis = profile.cvs.map((cv) =>
    (cv.avoid || []).some((k) => wanted.includes(k)) ? -1 : (cv.prefer || []).filter((k) => wanted.includes(k)).length);
  let pick = emphasis.indexOf(Math.max(...emphasis));
  if (emphasis[pick] <= 0) {
    // no stack signal: a vacancy about test cases/documentation with no automation at all is a manual role
    const manual = profile.cvs.findIndex((cv) => (cv.prefer || []).includes("Manual testing"));
    pick = manual >= 0 && emphasis[manual] === 0 && MANUAL_HINTS.test(full) ? manual : 0;
  }
  const best = scored[pick];
  const chosen = profile.cvs[pick];
  const signals = (chosen.prefer || []).filter((k) => wanted.includes(k));
  const reason = signals.length ? `в вакансии ${signals.slice(0, 4).join(", ")}`
    : pick > 0 ? "ручное тестирование, автоматизации в вакансии нет" : "стек не выражен — CV по умолчанию";

  // what is missing from the CV, split by what the user really has (cv-match profile.md → profile.local.json)
  const never = new Set(profile.never || []);
  const canAdd = new Set(profile.can_add || []);
  const missing = wanted.filter((k) => !best.hit.includes(k));
  const noExperience = missing.filter((k) => never.has(k));
  const addable = missing.filter((k) => canAdd.has(k));
  const unknown = missing.filter((k) => !never.has(k) && !canAdd.has(k));
  const gaps = [...addable, ...unknown];
  const potential = wanted.length ? Math.round((100 * (best.hit.length + addable.length)) / wanted.length) : null;

  const note = (profile.note || "")
    .replaceAll("{title}", job.title || "this role")
    .replaceAll("{company}", job.company || "your company")
    .replaceAll("{skills}", best.hit.filter((k) => !GENERIC.has(k)).slice(0, 5).join(", ") || "Selenium and API testing");

  return { cv: best.label, reason, best, gaps, addable, unknown, potential, noExperience, total: wanted.length,
           rate: rateAnswer(job, profile), notice: profile.notice, note, applyUrl, fetched: !!text };
}

export function packageHtml(job, p, row) {
  const e = (s) => String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
  const pct = (s) => (s.score == null ? "?" : `${s.score}%`);
  // history lines are already HTML (worker.js trackerHistory): verdict first, then rows of the same company
  const lines = [
    `📦 <b>${e(job.company || "?")}</b> — ${e(job.title)} · строка ${row}`,
    ...(p.history || []),
    "",
    `📄 CV: <b>${e(p.cv)}</b> — ${e(p.reason)}`,
  ];
  if (!p.fetched) lines.push("⚠️ текст вакансии не скачался — оценка только по карточке");
  let ats = `📊 ATS ${pct(p.best)} (${p.best.hit.length} из ${p.total} ключевых слов)`;
  if (p.addable.length) ats += ` → до <b>${p.potential}%</b>, если добавить: ${e(p.addable.join(", "))}`;
  lines.push(ats);
  if (p.best.hit.length) lines.push(`✅ есть: ${e(p.best.hit.join(", "))}`);
  if (p.unknown.length) lines.push(`❓ уточнить, было ли: ${e(p.unknown.join(", "))}`);
  if (p.noExperience.length) lines.push(`⛔ нет опыта (не добавлять): ${e(p.noExperience.join(", "))}`);
  lines.push(`💰 В форму: ${e(p.rate)}`);
  if (p.notice) lines.push(`⏱ ${e(p.notice)}`);
  if (p.note) lines.push("", "📝 Сообщение рекрутеру (тап — скопировать):", `<code>${e(p.note)}</code>`);
  lines.push("", `🔗 <a href="${e(p.applyUrl)}">Подать отклик</a>`);
  return lines.join("\n");
}
