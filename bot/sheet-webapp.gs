/**
 * Google Apps Script web app that writes bot actions into the "2026 New" tab.
 * Paste into the spreadsheet: Extensions → Apps Script, then Deploy → New deployment → Web app
 * (Execute as: Me, Who has access: Anyone). Set Script property SECRET (Project Settings → Script properties)
 * to the same value as the Worker's SHEET_SECRET.
 *
 * POST JSON: {secret, action: "save"|"applied"|"cv"|"target"|"plan", job: {url, title, company, where, salary, skills, source, noB2b}, cv}
 * "plan" (👍 Подаюсь): row with next step «Подать отклик», cv = recommended CV kept in the note.
 * "queue" returns {rows: [{row, company, role, url, since}]} planned but not applied; "appliedRow" {row} marks one applied.
 * Returns JSON: {row, existed} or {error}.
 * action "list" (used by the feed to mark offers already in the tracker) returns {rows: [{row, url, company, role, stage, cv}],
 *   hidden: [{url, company, role}]}; action "hide" appends the job to the "🗑 Скрыто" tab.
 */
const SPREADSHEET_ID = '1ApL9PkVKOzU47T550zH_spfzKoDVlBBnBaH9xAZIYqo';
const TAB = '2026 New';
const FIRST_DATA_ROW = 3;   // row 1 = headers, row 2 = fictional example
const LAST_ROW = 501;       // conditional formatting covers rows 2..501
const TZ = 'Europe/Warsaw';
const HIDDEN_TAB = '🗑 Скрыто';   // offers removed with 🗑 in the bot; the feed skips them later
// Columns (1-based): A Компания, B Роль, C Этап, D След. шаг, E Дата шага, F Посл. контакт,
// G Контакт, H Вакансия, I Условия, J Заметки, K Дата отклика, L Версия CV, M Приоритет, N Тактика
const COL = {company: 1, role: 2, stage: 3, next: 4, nextDate: 5, url: 8, terms: 9, notes: 10, applied: 11, cv: 12,
             priority: 13, tactic: 14};
const TARGET_TACTIC = [
  '1. Реферал: найти в LinkedIn QA/dev из компании-клиента и попросить рекомендацию (до отклика)',
  '2. Отклик: если за 1–2 дня реферала нет — податься самому',
  '3. Рекрутеру/TA компании в LinkedIn: 2–3 строки «подался на …, почему подхожу»',
  '4. Через 5–7 дней после отклика — вежливо спросить статус',
].join('\n');

function doPost(e) {
  try {
    const req = JSON.parse(e.postData.contents);
    if (req.secret !== PropertiesService.getScriptProperties().getProperty('SECRET')) {
      return json({error: 'forbidden'});
    }
    const lock = LockService.getScriptLock();   // two quick taps must not take the same empty row
    lock.waitLock(20000);
    try {
      const sheet = SpreadsheetApp.openById(SPREADSHEET_ID).getSheetByName(TAB);
      if (req.action === 'save') return json(save(sheet, req.job));
      if (req.action === 'applied') return json(applied(sheet, req.job));
      if (req.action === 'cv') return json(setCv(sheet, req.job, req.cv));
      if (req.action === 'target') return json(target(sheet, req.job));
      if (req.action === 'list') return json(list(sheet));
      if (req.action === 'plan') return json(plan(sheet, req.job, req.cv));
      if (req.action === 'queue') return json(queue(sheet));
      if (req.action === 'appliedRow') return json(markApplied(sheet, Number(req.row)));
      if (req.action === 'rate') return json(setRate(sheet, Number(req.row), String(req.rate || '')));
      if (req.action === 'cvRow') return json(setCvRow(sheet, Number(req.row), String(req.cv || '')));
      if (req.action === 'note') return json(addNote(sheet, Number(req.row), String(req.text || '')));
      if (req.action === 'hide') return json(hide(req.job));
      return json({error: 'unknown action ' + req.action});
    } finally {
      lock.releaseLock();
    }
  } catch (err) {
    return json({error: String(err)});
  }
}

function json(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(ContentService.MimeType.JSON);
}

function normUrl(url) {
  return String(url || '').trim().replace(/[?#].*$/, '').replace(/\/+$/, '').toLowerCase();
}

function findRow(sheet, url) {
  const target = normUrl(url);
  if (!target) return null;
  const urls = sheet.getRange(FIRST_DATA_ROW, COL.url, LAST_ROW - FIRST_DATA_ROW + 1, 1).getValues();
  for (let i = 0; i < urls.length; i++) {
    if (normUrl(urls[i][0]) === target) return FIRST_DATA_ROW + i;
  }
  return null;
}

function firstEmptyRow(sheet) {
  const companies = sheet.getRange(FIRST_DATA_ROW, COL.company, LAST_ROW - FIRST_DATA_ROW + 1, 1).getValues();
  let last = FIRST_DATA_ROW - 1;
  companies.forEach((r, i) => { if (String(r[0]).trim()) last = FIRST_DATA_ROW + i; });
  return last + 1;
}

function today() {
  // midnight in Warsaw, independent of the script project's own time zone
  return Utilities.parseDate(Utilities.formatDate(new Date(), TZ, 'yyyy-MM-dd'), TZ, 'yyyy-MM-dd');
}

function addDays(date, n) {
  const d = new Date(date);
  d.setDate(d.getDate() + n);
  return d;
}

function setDate(sheet, row, col, date) {
  // E/F/K are typed DATE columns of the sheet table: they format themselves and
  // refuse setNumberFormat ("Нельзя выбрать числовой формат … с заданным типом данных")
  sheet.getRange(row, col).setValue(date);
}

function logLine(text) {
  return Utilities.formatDate(new Date(), TZ, 'dd.MM') + ' — ' + text;
}

function prependNote(sheet, row, line) {
  const cell = sheet.getRange(row, COL.notes);
  const old = String(cell.getValue() || '');
  cell.setValue(old ? line + '\n' + old : line);
}

function createRow(sheet, job, stage) {
  const row = firstEmptyRow(sheet);
  if (row > LAST_ROW) throw new Error('tracker is full (row ' + LAST_ROW + ')');
  const terms = [job.salary, job.where, job.noB2b ? '⚠️ без B2B' : ''].filter(Boolean).join('\n');
  const note = logLine('сохранено из бота (' + (job.source || 'ссылка') + ').' +
                       (job.skills ? ' Стек: ' + job.skills + '.' : ''));
  sheet.getRange(row, COL.company, 1, 4).setValues([[job.company || '', job.title || '', stage, 'Решить, подаваться ли']]);
  sheet.getRange(row, COL.url).setValue(job.url || '');
  sheet.getRange(row, COL.terms).setValue(terms);
  sheet.getRange(row, COL.notes).setValue(note);
  setDate(sheet, row, COL.nextDate, addDays(today(), 2));
  return row;
}

function save(sheet, job) {
  const existing = findRow(sheet, job.url);
  if (existing) return {row: existing, existed: true};
  return {row: createRow(sheet, job, 'Планирую отклик'), existed: false};
}

const PLAN_STEP = 'Подать отклик';

function plan(sheet, job, cv) {
  let row = findRow(sheet, job.url);
  const existed = !!row;
  if (!row) row = createRow(sheet, job, 'Планирую отклик');
  if (sheet.getRange(row, COL.stage).getValue() !== 'Планирую отклик') return {row: row, existed: true, stage: sheet.getRange(row, COL.stage).getValue()};
  sheet.getRange(row, COL.next).setValue(PLAN_STEP);
  setDate(sheet, row, COL.nextDate, today());
  prependNote(sheet, row, logLine('👍 решил подаваться (бот).' + (cv ? ' 📦 CV: ' + cv + ';' : '')));
  return {row: row, existed: existed};
}

function queue(sheet) {
  const n = LAST_ROW - FIRST_DATA_ROW + 1;
  const values = sheet.getRange(FIRST_DATA_ROW, COL.company, n, COL.url).getValues();   // A..H
  const rows = [];
  values.forEach((v, i) => {
    if (v[COL.stage - 1] === 'Планирую отклик' && v[COL.next - 1] === PLAN_STEP) {
      const since = v[COL.nextDate - 1];
      rows.push({row: FIRST_DATA_ROW + i, company: String(v[0]), role: String(v[1]), url: String(v[COL.url - 1]),
                 since: since instanceof Date ? Utilities.formatDate(since, TZ, 'yyyy-MM-dd') : ''});
    }
  });
  return {rows: rows};
}

function applied(sheet, job) {
  let row = findRow(sheet, job.url);
  const existed = !!row;
  if (!row) row = createRow(sheet, job, 'Откликнулся');
  return Object.assign(markApplied(sheet, row), {existed: existed});
}

function markApplied(sheet, row) {
  if (!row || row < FIRST_DATA_ROW || row > LAST_ROW || !String(sheet.getRange(row, COL.company).getValue()).trim()) {
    return {error: 'row not found'};
  }
  sheet.getRange(row, COL.stage).setValue('Откликнулся');
  if (sheet.getRange(row, COL.priority).getValue() === '🎯') {
    // targets keep pushing: note to the recruiter now, status check in a week
    sheet.getRange(row, COL.next).setValue('Написать рекрутеру/TA; через 5–7 дней спросить статус');
    setDate(sheet, row, COL.nextDate, addDays(today(), 7));
  } else {
    sheet.getRange(row, COL.next).setValue('Ждать обратной связи');
    sheet.getRange(row, COL.nextDate).clearContent();   // a form application has nobody to remind
  }
  setDate(sheet, row, COL.applied, today());
  // the CV picked by 👍 goes to L unless one is already there
  const cvCell = sheet.getRange(row, COL.cv);
  const planned = String(sheet.getRange(row, COL.notes).getValue() || '').match(/📦 CV: ([^;\n]+)/);
  if (planned && !String(cvCell.getValue() || '').trim()) cvCell.setValue(planned[1].trim());
  prependNote(sheet, row, logLine('подался (кнопка в боте).'));
  return {row: row, existed: true, cv: String(cvCell.getValue() || '')};
}

function target(sheet, job) {
  let row = findRow(sheet, job.url);
  const existed = !!row;
  if (!row) row = createRow(sheet, job, 'Планирую отклик');
  sheet.getRange(row, COL.priority).setValue('🎯');
  const tactic = sheet.getRange(row, COL.tactic);
  if (!String(tactic.getValue() || '').trim()) tactic.setValue(TARGET_TACTIC);
  if (sheet.getRange(row, COL.stage).getValue() === 'Планирую отклик') {
    sheet.getRange(row, COL.next).setValue('Найти реферала в LinkedIn');
    setDate(sheet, row, COL.nextDate, addDays(today(), 2));
  }
  prependNote(sheet, row, logLine('🎯 отмечено целью (кнопка в боте).'));
  return {row: row, existed: existed};
}

function list(sheet) {
  const n = LAST_ROW - FIRST_DATA_ROW + 1;
  const values = sheet.getRange(FIRST_DATA_ROW, COL.company, n, COL.cv).getValues();   // A..L
  const rows = [];
  values.forEach((v, i) => {
    if (String(v[0]).trim()) {
      rows.push({row: FIRST_DATA_ROW + i, company: String(v[0]), role: String(v[1]), stage: String(v[2]), url: String(v[COL.url - 1]),
                 cv: String(v[COL.cv - 1])});
    }
  });
  const hiddenSheet = sheet.getParent().getSheetByName(HIDDEN_TAB);
  const hidden = [];
  if (hiddenSheet && hiddenSheet.getLastRow() > 1) {
    hiddenSheet.getRange(2, 1, hiddenSheet.getLastRow() - 1, 4).getValues().forEach((v) => {
      hidden.push({company: String(v[1]), role: String(v[2]), url: String(v[3])});
    });
  }
  return {rows: rows, hidden: hidden};
}

function hide(job) {
  const book = SpreadsheetApp.openById(SPREADSHEET_ID);
  let tab = book.getSheetByName(HIDDEN_TAB);
  if (!tab) {
    tab = book.insertSheet(HIDDEN_TAB);
    tab.appendRow(['Дата', 'Компания', 'Роль', 'Ссылка']);
    tab.setFrozenRows(1);
  }
  tab.appendRow([Utilities.formatDate(new Date(), TZ, 'yyyy-MM-dd'), job.company || '', job.title || '', job.url || '']);
  return {row: tab.getLastRow(), existed: false};
}

function setCv(sheet, job, cv) {
  const row = findRow(sheet, job.url);
  if (!row) return {error: 'row not found'};
  sheet.getRange(row, COL.cv).setValue(cv);
  return {row: row, existed: true};
}

function validRow(sheet, row) {
  return row >= FIRST_DATA_ROW && row <= LAST_ROW && String(sheet.getRange(row, COL.company).getValue()).trim();
}

// rate typed into the application form: one "Указал: …" line in I (replaced on change) + a note in J
function setRate(sheet, row, rate) {
  if (!validRow(sheet, row)) return {error: 'row not found'};
  const cell = sheet.getRange(row, COL.terms);
  const kept = String(cell.getValue() || '').split('\n').filter((l) => l && l.indexOf('Указал:') !== 0);
  cell.setValue(['Указал: ' + rate].concat(kept).join('\n'));
  prependNote(sheet, row, logLine('💰 в форме указал ' + rate + ' (бот).'));
  return {row: row, existed: true};
}

function setCvRow(sheet, row, cv) {
  if (!validRow(sheet, row)) return {error: 'row not found'};
  sheet.getRange(row, COL.cv).setValue(cv);
  return {row: row, existed: true};
}

// e.g. "📝 нужен CV под вакансию (ATS 67% → 83%)": Claude picks these rows up on "CV из бота"
function addNote(sheet, row, text) {
  if (!validRow(sheet, row) || !text) return {error: 'row not found'};
  prependNote(sheet, row, logLine(text));
  return {row: row, existed: true};
}
