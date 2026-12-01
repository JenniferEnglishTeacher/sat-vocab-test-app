/**
 * SAT Vocab App — backend (Google Apps Script, bound to the "SAT Vocab App" Google Sheet)
 * Handles: student code login, device limit, progress sync, quiz log, teacher overview.
 * Deploy: Deploy > New deployment > Web app > Execute as: Me > Who has access: Anyone.
 */
const APP_KEY = 'PASTE_APP_KEY_HERE';            // content key: the app cannot open the word banks without it
const TEACHER_PASS = 'PASTE_TEACHER_PASSWORD';   // password for teacher.html
const DEFAULT_MAX_DEVICES = 3;                   // phones/tablets allowed per student code
const CHUNK = 40000;                             // a sheet cell holds at most 50,000 characters

const S_HEAD = ['Code', 'Name', 'Class', 'Active', 'MaxDevices', 'Devices', 'LastSeen', 'Note'];
const P_HEAD = ['Code', 'Name', 'Updated', 'Known', 'Level1', 'Level2', 'Level3', 'Streak', 'CardsToday', 'QuizCount', 'State'];
const Q_HEAD = ['Time', 'Code', 'Name', 'Class', 'Bank', 'Unit', 'Mode', 'Correct', 'Total', 'Percent', 'Wrong words', 'Seconds'];

function onOpen() {
  SpreadsheetApp.getUi().createMenu('SAT App')
    .addItem('1. 初始化工作表 Set up sheets', 'setup')
    .addItem('2. 新增學生 Add students', 'addStudents')
    .addItem('3. 重建學生練習紀錄分頁 Rebuild student log tabs', 'rebuildLogs')
    .addToUi();
}

function sheet_(name, head) {
  const ss = SpreadsheetApp.getActive();
  let sh = ss.getSheetByName(name);
  if (!sh) { sh = ss.insertSheet(name); }
  if (sh.getLastRow() === 0) {
    sh.getRange(1, 1, 1, head.length).setValues([head]).setFontWeight('bold');
    sh.setFrozenRows(1);
  }
  return sh;
}

function setup() {
  sheet_('Students', S_HEAD); sheet_('Progress', P_HEAD); sheet_('QuizLog', Q_HEAD);
  SpreadsheetApp.getActive().toast('Students / Progress / QuizLog 已建立');
}

function newCode_(taken) {
  const abc = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';   // no 0/O/1/I
  for (;;) {
    let c = '';
    for (let i = 0; i < 6; i++) c += abc.charAt(Math.floor(Math.random() * abc.length));
    if (!taken[c]) { taken[c] = 1; return c; }
  }
}

/** Menu: type names (one per line or separated by commas); each gets a private code. */
function addStudents() {
  const ui = SpreadsheetApp.getUi();
  const r1 = ui.prompt('新增學生', '輸入學生姓名，用逗號分隔（例：王小明, 林小華）', ui.ButtonSet.OK_CANCEL);
  if (r1.getSelectedButton() !== ui.Button.OK) return;
  const r2 = ui.prompt('班級 / 組別', '輸入班級名稱（可留空）', ui.ButtonSet.OK_CANCEL);
  if (r2.getSelectedButton() !== ui.Button.OK) return;
  const names = r1.getResponseText().split(/[,，、\n]+/).map(function (s) { return s.trim(); }).filter(String);
  if (!names.length) return;
  const sh = sheet_('Students', S_HEAD);
  const taken = {};
  sh.getDataRange().getValues().slice(1).forEach(function (r) { taken[String(r[0]).toUpperCase()] = 1; });
  const rows = names.map(function (n) { return [newCode_(taken), n, r2.getResponseText().trim(), true, DEFAULT_MAX_DEVICES, '', '', '']; });
  sh.getRange(sh.getLastRow() + 1, 1, rows.length, S_HEAD.length).setValues(rows);
  ui.alert('已新增 ' + rows.length + ' 位學生。把 Code 欄的代碼各自交給學生。');
}

function out_(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(ContentService.MimeType.JSON);
}

function doGet() { return out_({ ok: true, app: 'sat-vocab-app' }); }

function doPost(e) {
  let req;
  try { req = JSON.parse(e.postData.contents); } catch (err) { return out_({ ok: false, error: 'bad_request' }); }
  const lock = LockService.getScriptLock();
  try {
    lock.waitLock(20000);
    if (req.action === 'login') return out_(login_(req));
    if (req.action === 'sync') return out_(sync_(req));
    if (req.action === 'teacher') return out_(teacher_(req));
    return out_({ ok: false, error: 'bad_action' });
  } catch (err) {
    return out_({ ok: false, error: 'server', detail: String(err) });
  } finally {
    try { lock.releaseLock(); } catch (err2) {}
  }
}

/** Finds the student row and checks the code is active and this device is allowed. */
function student_(req, register) {
  const code = String(req.code || '').trim().toUpperCase();
  const device = String(req.device || '').slice(0, 40);
  if (!code || !device) return { error: 'invalid' };
  const sh = sheet_('Students', S_HEAD);
  const rows = sh.getDataRange().getValues();
  for (let i = 1; i < rows.length; i++) {
    if (String(rows[i][0]).trim().toUpperCase() !== code) continue;
    const active = rows[i][3] === true || String(rows[i][3]).toUpperCase() === 'TRUE';
    if (!active) return { error: 'inactive' };
    const max = Number(rows[i][4]) || DEFAULT_MAX_DEVICES;
    const devices = String(rows[i][5] || '').split(',').filter(String);
    if (devices.indexOf(device) < 0) {
      if (!register) return { error: 'device' };
      if (devices.length >= max) return { error: 'devices' };
      devices.push(device);
      sh.getRange(i + 1, 6).setValue(devices.join(','));
    }
    sh.getRange(i + 1, 7).setValue(new Date());
    return { row: i + 1, code: code, name: String(rows[i][1]), cls: String(rows[i][2]) };
  }
  return { error: 'invalid' };
}

function progressRow_(code) {
  const sh = sheet_('Progress', P_HEAD);
  const codes = sh.getRange(1, 1, Math.max(sh.getLastRow(), 1), 1).getValues();
  for (let i = 1; i < codes.length; i++) if (String(codes[i][0]) === code) return { sh: sh, row: i + 1 };
  return { sh: sh, row: 0 };
}

function readState_(code) {
  const p = progressRow_(code);
  if (!p.row) return '';
  const width = p.sh.getLastColumn();
  if (width < P_HEAD.length) return '';
  return p.sh.getRange(p.row, P_HEAD.length, 1, width - P_HEAD.length + 1).getValues()[0].join('');
}

function login_(req) {
  const st = student_(req, true);
  if (st.error) return { ok: false, error: st.error };
  return { ok: true, name: st.name, cls: st.cls, key: APP_KEY, state: readState_(st.code), now: Date.now() };
}

function sync_(req) {
  const st = student_(req, false);
  if (st.error) return { ok: false, error: st.error };
  const quizzes = req.quizzes || [];
  if (quizzes.length) {
    const q = sheet_('QuizLog', Q_HEAD);
    const rows = quizzes.slice(0, 200).map(function (z) {
      const total = Number(z.total) || 0, correct = Number(z.correct) || 0;
      return [new Date(Number(z.ts) || Date.now()), st.code, st.name, st.cls, String(z.bank || ''), String(z.unit || ''), String(z.mode || ''),
        correct, total, total ? Math.round(correct / total * 100) : 0, (z.wrong || []).join(', '), Number(z.secs) || 0];
    });
    q.getRange(q.getLastRow() + 1, 1, rows.length, Q_HEAD.length).setValues(rows);
  }
  if (typeof req.state === 'string') {
    try { logPractice_(st, readState_(st.code), req.state, quizzes); } catch (err) { console.error('log: ' + err); }
    const p = progressRow_(st.code);
    const s = req.summary || {};
    const row = p.row || p.sh.getLastRow() + 1;
    const prevCount = p.row ? Number(p.sh.getRange(row, 10).getValue()) || 0 : 0;
    const chunks = [];
    for (let i = 0; i < req.state.length; i += CHUNK) chunks.push(req.state.substr(i, CHUNK));
    if (!chunks.length) chunks.push('');
    const line = [st.code, st.name, new Date(), s.known || 0, s.l1 || 0, s.l2 || 0, s.l3 || 0, s.streak || 0, s.cardsToday || 0,
      prevCount + quizzes.length].concat(chunks);
    const width = Math.max(p.sh.getLastColumn(), line.length);
    while (line.length < width) line.push('');
    p.sh.getRange(row, 1, 1, line.length).setValues([line]);
  }
  return { ok: true, now: Date.now() };
}

/* ---------- per-student practice log tabs ----------
 * One tab per student (named after the student). Every sync compares the record the app sends with the one already
 * saved; each word whose change time (index 7) is newer was practised now. Quiz words are attached to their quiz
 * (time window), the rest are grouped into flashcard sessions (a gap of 30+ minutes starts a new session).
 * Newest rows on top. */
const LOG_HEAD = ['日期 Date', '時間 Time', '活動 Activity', '單字數 Words', '成績 Score', '已經會了 Known', '不會 1', '不會 2', '不會 3', '錯的字 Wrong'];
const LOG_GAP = 30 * 60 * 1000;

function stamp_(x) { return Number(x[7]) || 0; }
function words_(str) { try { const o = JSON.parse(str || '{}'); return (o && o.w) || {}; } catch (e) { return null; } }

function logSheet_(st) {
  const ss = SpreadsheetApp.getActive();
  const title = st.name + ' · ' + st.code;
  let name = st.name || st.code, sh = ss.getSheetByName(name);
  if (sh && String(sh.getRange(1, 1).getValue()) !== title) { name = name + ' ' + st.code; sh = ss.getSheetByName(name); }
  if (!sh) {
    sh = ss.insertSheet(name);
    sh.getRange(1, 1).setValue(title).setFontWeight('bold').setFontSize(12);
    sh.getRange(1, 3).setValue('最新的在最上面 Newest first').setFontColor('#888888');
    sh.getRange(2, 1, 1, LOG_HEAD.length).setValues([LOG_HEAD]).setFontWeight('bold').setBackground('#eef3fb');
    sh.setFrozenRows(2);
    [110, 95, 260, 70, 90, 240, 200, 200, 200, 220].forEach(function (w, i) { sh.setColumnWidth(i + 1, w); });
    sh.getRange('F:J').setWrap(true);
  }
  return sh;
}

function fmt_(ms, f) { return Utilities.formatDate(new Date(ms), Session.getScriptTimeZone(), f); }
function byLevel_(list) {
  const b = [[], [], [], []];
  list.forEach(function (c) { if (c.lv >= 0 && c.lv <= 3) b[c.lv].push(c.k); });
  return b.map(function (a) { return a.join(', '); });
}

/** Builds log rows from word changes and quiz records. changes: {k, lv, t(ms), quiz(bool), noTime(bool)} */
function logRows_(changes, quizzes) {
  const rows = [];
  const left = changes.slice();
  quizzes.forEach(function (q) {
    const end = Number(q.ts) || Date.now(), secs = Number(q.secs) || 0, start = end - secs * 1000;
    const mine = [];
    for (let i = left.length - 1; i >= 0; i--) {
      const c = left[i];
      if (c.quiz && !c.noTime && c.t >= start - 120000 && c.t <= end + 120000) { mine.push(c); left.splice(i, 1); }
    }
    const total = Number(q.total) || 0, correct = Number(q.correct) || 0;
    const what = ['測驗 Quiz', String(q.bank || ''), q.unit ? 'Unit ' + q.unit : '', String(q.mode || '')].filter(String).join(' · ');
    const lv = byLevel_(mine);
    rows.push({ t: start, r: [fmt_(start, 'yyyy/MM/dd (EEE)'), fmt_(start, 'HH:mm') + (secs ? '–' + fmt_(end, 'HH:mm') : ''), what, total,
      correct + '/' + total + (total ? ' (' + Math.round(correct / total * 100) + '%)' : ''), lv[0], lv[1], lv[2], lv[3], (q.wrong || []).join(', ')] });
  });
  // remaining words → sessions
  const timed = left.filter(function (c) { return !c.noTime; }).sort(function (a, b) { return a.t - b.t; });
  const groups = [];
  timed.forEach(function (c) {
    const g = groups[groups.length - 1];
    if (g && !g.noTime && c.t - g.last <= LOG_GAP) { g.list.push(c); g.last = c.t; } else groups.push({ first: c.t, last: c.t, list: [c] });
  });
  const days = {};
  left.filter(function (c) { return c.noTime; }).forEach(function (c) {
    const d = fmt_(c.t, 'yyyy/MM/dd'); (days[d] = days[d] || { first: c.t, last: c.t, noTime: true, list: [] }).list.push(c);
  });
  Object.keys(days).forEach(function (d) { groups.push(days[d]); });
  groups.forEach(function (g) {
    const lv = byLevel_(g.list), anyQuiz = g.list.some(function (c) { return c.quiz; });
    const time = g.noTime ? '(時間不明)' : fmt_(g.first, 'HH:mm') + (g.last - g.first >= 60000 ? '–' + fmt_(g.last, 'HH:mm') : '');
    rows.push({ t: g.first, r: [fmt_(g.first, 'yyyy/MM/dd (EEE)'), time, anyQuiz ? '練習 Flashcards + quiz' : '閃卡 Flashcards',
      g.list.length, '', lv[0], lv[1], lv[2], lv[3], ''] });
  });
  return rows.sort(function (a, b) { return b.t - a.t; }).map(function (x) { return x.r; });
}

function writeLog_(sh, rows) {
  if (!rows.length) return;
  sh.insertRowsAfter(2, rows.length);
  sh.getRange(3, 1, rows.length, LOG_HEAD.length).setValues(rows).setFontWeight('normal').setBackground(null);
  rows.forEach(function (r, i) { if (String(r[2]).indexOf('測驗') === 0) sh.getRange(3 + i, 3, 1, 3).setFontColor('#1a5fb4'); });
}

/** Called from sync_: logs what changed between the saved record and the new one. */
function logPractice_(st, oldStr, newStr, quizzes) {
  const nw = words_(newStr), ow = words_(oldStr) || {};
  if (!nw) return;
  const changes = [];
  Object.keys(nw).forEach(function (k) {
    const x = nw[k], o = ow[k];
    if (!Array.isArray(x) || !stamp_(x)) return;
    if (o && stamp_(o) >= stamp_(x)) return;
    changes.push({ k: k, lv: Number(x[0]), t: stamp_(x) * 1000, quiz: (Number(x[6]) || 0) > (o ? Number(o[6]) || 0 : 0) });
  });
  if (!changes.length && !quizzes.length) return;
  writeLog_(logSheet_(st), logRows_(changes, quizzes));
}

/** Menu: (re)build every student's log tab from the saved records + QuizLog. Older history only keeps each word's latest practice. */
function rebuildLogs() {
  const ss = SpreadsheetApp.getActive();
  const studs = {};
  sheet_('Students', S_HEAD).getDataRange().getValues().slice(1).forEach(function (r) {
    if (r[0]) studs[String(r[0]).trim().toUpperCase()] = { code: String(r[0]).trim().toUpperCase(), name: String(r[1]), cls: String(r[2]) };
  });
  const quizBy = {};
  sheet_('QuizLog', Q_HEAD).getDataRange().getValues().slice(1).forEach(function (r) {
    if (!r[1]) return;
    const secs = Number(r[11]) || 0;
    (quizBy[String(r[1])] = quizBy[String(r[1])] || []).push({ ts: new Date(r[0]).getTime(), secs: secs, bank: r[4], unit: r[5], mode: r[6],
      correct: r[7], total: r[8], wrong: String(r[10] || '').split(/,\s*/).filter(String) });
  });
  let n = 0;
  Object.keys(studs).forEach(function (code) {
    const st = studs[code], w = words_(readState_(code)) || {};
    const changes = [];
    Object.keys(w).forEach(function (k) {
      const x = w[k]; if (!Array.isArray(x)) return;
      const t = stamp_(x) ? stamp_(x) * 1000 : (Number(x[5]) || 0) * 864e5;
      if (!t) return;
      changes.push({ k: k, lv: Number(x[0]), t: t, quiz: (Number(x[6]) || 0) > 0, noTime: !stamp_(x) });
    });
    const quizzes = quizBy[code] || [];
    if (!changes.length && !quizzes.length) return;
    const old = logSheet_(st);
    const keep = old.getName();
    ss.deleteSheet(old);                       // start the tab clean, then rebuild it
    const sh = logSheet_(st);
    if (sh.getName() !== keep) sh.setName(keep);
    writeLog_(sh, logRows_(changes, quizzes));
    n++;
  });
  ss.toast('已建立 / 更新 ' + n + ' 位學生的練習紀錄分頁');
}

function teacher_(req) {
  if (String(req.pass || '') !== TEACHER_PASS) return { ok: false, error: 'pass' };
  const students = sheet_('Students', S_HEAD).getDataRange().getValues().slice(1).filter(function (r) { return r[0]; });
  const prog = {};
  sheet_('Progress', P_HEAD).getDataRange().getValues().slice(1).forEach(function (r) {
    prog[String(r[0])] = { updated: r[2] ? new Date(r[2]).getTime() : 0, known: r[3], l1: r[4], l2: r[5], l3: r[6], streak: r[7], cardsToday: r[8], quizCount: r[9] };
  });
  const q = sheet_('QuizLog', Q_HEAD);
  const last = q.getLastRow();
  const take = Math.min(Math.max(last - 1, 0), 1500);
  const log = take ? q.getRange(last - take + 1, 1, take, Q_HEAD.length).getValues() : [];
  return {
    ok: true, now: Date.now(),
    students: students.map(function (r) {
      const code = String(r[0]).trim().toUpperCase();
      return { code: code, name: String(r[1]), cls: String(r[2]), active: r[3] === true || String(r[3]).toUpperCase() === 'TRUE',
        devices: String(r[5] || '').split(',').filter(String).length, lastSeen: r[6] ? new Date(r[6]).getTime() : 0, p: prog[code] || null };
    }),
    quizzes: log.map(function (r) {
      return { ts: new Date(r[0]).getTime(), code: String(r[1]), name: String(r[2]), cls: String(r[3]), bank: String(r[4]), unit: String(r[5]),
        mode: String(r[6]), correct: r[7], total: r[8], wrong: String(r[10] || '') };
    }).reverse()
  };
}
