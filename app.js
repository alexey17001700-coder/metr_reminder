/* ===== Счётчики: напоминания + подача показаний ===== */
const LS = 'metr_reminder_v1';
const MONTHS = ['января','февраля','марта','апреля','мая','июня','июля','августа','сентября','октября','ноября','декабря'];

const TYPES = {
  water:    { name: 'Вода',        unit: 'м³', zones: ['ХВС','ГВС'] },
  electric: { name: 'Электричество',unit: 'кВт·ч', zones: ['Однотарифный'] },
  gas:      { name: 'Газ',         unit: 'м³', zones: ['Газ'] },
  heat:     { name: 'Тепло',       unit: 'Гкал', zones: ['Тепло'] }
};

let DB = load();
let notified = {};   // 'meterId-YYYY-MM' -> true

/* ---------- хранилище ---------- */
function defaults() {
  return {
    meters: [],
    readings: [],
    settings: {
      tg: { enabled: false, token: '', chatId: '' },
      wh: { enabled: false, url: '', method: 'POST', auth: '' },
      remindDays: 1,
      sound: true
    }
  };
}
function load() {
  try {
    const raw = localStorage.getItem(LS);
    if (!raw) return defaults();
    const d = JSON.parse(raw);
    const def = defaults();
    d.settings = Object.assign(def.settings, d.settings || {});
    d.settings.tg = Object.assign(def.settings.tg, d.settings.tg || {});
    d.settings.wh = Object.assign(def.settings.wh, d.settings.wh || {});
    d.meters = d.meters || []; d.readings = d.readings || [];
    return d;
  } catch (e) { return defaults(); }
}
function save() { localStorage.setItem(LS, JSON.stringify(DB)); }
const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
const pad = n => String(n).padStart(2, '0');
const todayISO = () => { const d = new Date(); return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()); };
const monthKey = (dt) => dt.getFullYear() + '-' + pad(dt.getMonth() + 1);
const fmtNum = v => (Math.round(v * 100) / 100).toLocaleString('ru-RU');

/* ---------- утилиты ---------- */
function toast(msg, kind) {
  const t = document.getElementById('toast');
  t.textContent = msg;
  t.className = 'toast show' + (kind ? ' ' + kind : '');
  clearTimeout(t._tm);
  t._tm = setTimeout(() => { t.className = 'toast'; }, 4200);
}
function beep() {
  if (!DB.settings.sound) return;
  try {
    const ctx = new (window.AudioContext || window.webkitAudioContext)();
    const o = ctx.createOscillator(), g = ctx.createGain();
    o.type = 'sine'; o.frequency.value = 880;
    o.connect(g); g.connect(ctx.destination);
    g.gain.setValueAtTime(.0001, ctx.currentTime);
    g.gain.exponentialRampToValueAtTime(.25, ctx.currentTime + .05);
    g.gain.exponentialRampToValueAtTime(.0001, ctx.currentTime + .9);
    o.start(); o.stop(ctx.currentTime + .95);
    setTimeout(() => ctx.close(), 1400);
  } catch (e) {}
}
function notify(title, body) {
  if (!('Notification' in window)) return;
  if (Notification.permission !== 'granted') return;
  try {
    const n = new Notification(title, { body, icon: 'icon-192.png', badge: 'icon-192.png', tag: 'metr' });
    setTimeout(() => n.close(), 20000);
  } catch (e) {}
  if (navigator.vibrate) navigator.vibrate([200, 100, 200]);
  beep();
}

/* ---------- расчёт сроков ---------- */
function daysLeft(m) {
  const now = new Date();
  const day = Math.min(m.day || 25, new Date(now.getFullYear(), now.getMonth() + 1, 0).getDate());
  const target = new Date(now.getFullYear(), now.getMonth(), day, 23, 59, 0);
  if (now > target) {
    const nx = new Date(now.getFullYear(), now.getMonth() + 1, day, 23, 59, 0);
    return { left: Math.ceil((nx - now) / 86400000), target: nx, past: true };
  }
  return { left: Math.ceil((target - now) / 86400000), target, past: false };
}
function submittedThisMonth(m) {
  const key = monthKey(new Date());
  return DB.readings.some(r => r.meterId === m.id && r.month === key);
}
function lastReading(m) {
  const list = DB.readings.filter(r => r.meterId === m.id).sort((a, b) => b.ts - a.ts);
  return list[0] || null;
}
function statusOf(m) {
  if (submittedThisMonth(m)) return { cls: 'ok', text: '✅ Подано' };
  const d = daysLeft(m);
  if (d.left < 0) return { cls: 'bad', text: '⚠️ Просрочено' };
  if (d.left === 0) return { cls: 'bad', text: '🔥 Сегодня последний день' };
  if (d.left <= (DB.settings.remindDays || 1)) return { cls: 'warn', text: '⏰ Осталось ' + d.left + ' дн.' };
  return { cls: '', text: 'Осталось ' + d.left + ' дн.' };
}

/* ---------- расчёт показаний ---------- */
function calc(m, values) {
  const prev = lastReading(m);
  let total = 0, lines = [];
  m.zones.forEach((z, i) => {
    const cur = Number(values[i]);
    if (isNaN(cur)) return;
    const p = prev && prev.values ? Number(prev.values[i] || 0) : 0;
    const cons = Math.max(0, cur - p);
    const rate = Number((m.rates && m.rates[i]) || 0);
    const sum = cons * rate;
    total += sum;
    lines.push({ zone: z, cur, prev: p, cons, rate, sum });
  });
  return { lines, total };
}

/* ---------- отправка ---------- */
async function sendAll(m, payload, calcRes) {
  const res = [];
  const s = DB.settings;
  const text = buildText(m, payload, calcRes);

  if (s.tg.enabled && s.tg.token && s.tg.chatId) {
    try {
      const r = await fetch('https://api.telegram.org/bot' + s.tg.token + '/sendMessage', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ chat_id: s.tg.chatId, text: text, disable_web_page_preview: true })
      });
      const j = await r.json();
      res.push({ ch: 'Telegram', ok: !!j.ok, info: j.ok ? 'отправлено' : (j.description || 'ошибка') });
    } catch (e) { res.push({ ch: 'Telegram', ok: false, info: 'нет связи: ' + e.message }); }
  }

  if (s.wh.enabled && s.wh.url) {
    try {
      const h = { 'Content-Type': 'application/json' };
      if (s.wh.auth) h['Authorization'] = s.wh.auth;
      const r = await fetch(s.wh.url, {
        method: s.wh.method || 'POST', headers: h,
        body: JSON.stringify({ meter: m.name, serial: m.serial, date: payload.date, values: payload.values, calc: calcRes, text: text })
      });
      res.push({ ch: 'Webhook', ok: r.ok, info: 'HTTP ' + r.status });
    } catch (e) { res.push({ ch: 'Webhook', ok: false, info: 'ошибка/CORS: ' + e.message }); }
  }

  if (!res.length) res.push({ ch: 'Автоотправка', ok: false, info: 'не настроена (Настройки → Telegram/Webhook)' });
  return res;
}
function buildText(m, payload, calcRes) {
  let t = '📟 Показания: ' + m.name + (m.serial ? ' (№ ' + m.serial + ')' : '') + '\n';
  t += 'Дата: ' + payload.date + '\n';
  calcRes.lines.forEach(l => {
    t += '• ' + l.zone + ': ' + fmtNum(l.cur) + ' ' + m.unit + ' (расход ' + fmtNum(l.cons) + ')\n';
  });
  t += 'Итого: ' + fmtNum(calcRes.total) + ' ₽';
  return t;
}

/* ---------- рендер: счётчики ---------- */
function renderMeters() {
  const box = document.getElementById('metersList');
  if (!DB.meters.length) {
    box.innerHTML = '<div class="empty">Счётчиков пока нет.<br>Нажми «+ Добавить счётчик».</div>';
    return;
  }
  box.innerHTML = DB.meters.map(m => {
    const st = statusOf(m);
    const d = daysLeft(m);
    const last = lastReading(m);
    const vals = last ? last.values.map((v, i) => fmtNum(Number(v))).join(' / ') : '—';
    const day = Math.min(m.day || 25, 28);
    return '<div class="meter">' +
      '<div class="mh"><div><div class="mname">' + esc(m.name) + '</div>' +
      '<div class="msub">' + (TYPES[m.type] ? TYPES[m.type].name : '') + (m.serial ? ' · № ' + esc(m.serial) : '') +
      ' · до ' + day + '-го, напоминание в ' + (m.time || '10:00') + '</div></div>' +
      '<div class="badge ' + st.cls + '">' + st.text + '</div></div>' +
      '<div class="stats">' +
        '<div class="stat"><b>' + d.left + '</b><span>дней до срока</span></div>' +
        '<div class="stat"><b>' + vals + '</b><span>последние показания</span></div>' +
        '<div class="stat"><b>' + (last ? last.date : '—') + '</b><span>дата подачи</span></div>' +
      '</div>' +
      '<div class="acts">' +
        '<button class="btn small primary" onclick="openSubmit(\'' + m.id + '\')">✍️ Ввести</button>' +
        '<button class="btn small" onclick="openMeter(\'' + m.id + '\')">✏️ Изменить</button>' +
        '<button class="btn small bad" onclick="delMeter(\'' + m.id + '\')">🗑</button>' +
      '</div></div>';
  }).join('');
}
const esc = s => String(s == null ? '' : s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

/* ---------- рендер: ввод показаний ---------- */
function renderSubmit() {
  const box = document.getElementById('submitList');
  if (!DB.meters.length) { box.innerHTML = '<div class="empty">Сначала добавь счётчик.</div>'; return; }
  box.innerHTML = DB.meters.map(m => {
    const st = statusOf(m);
    const last = lastReading(m);
    return '<div class="card"><div class="mh" style="display:flex;justify-content:space-between;gap:10px">' +
      '<div><div class="mname">' + esc(m.name) + '</div>' +
      '<div class="msub">' + (m.serial ? '№ ' + esc(m.serial) + ' · ' : '') + 'единица: ' + m.unit +
      (last ? ' · прошлое: ' + last.values.map(v => fmtNum(Number(v))).join(' / ') : '') + '</div></div>' +
      '<div class="badge ' + st.cls + '">' + st.text + '</div></div>' +
      '<div class="acts" style="display:flex;gap:8px;margin-top:12px">' +
      '<button class="btn primary" onclick="openSubmit(\'' + m.id + '\')">Ввести показания</button></div></div>';
  }).join('');
}

/* ---------- рендер: журнал ---------- */
function renderLog() {
  const box = document.getElementById('logList');
  const list = DB.readings.slice().sort((a, b) => b.ts - a.ts);
  if (!list.length) { box.innerHTML = '<div class="empty">Показаний ещё не подавал.</div>'; return; }
  box.innerHTML = list.map(r => {
    const m = DB.meters.find(x => x.id === r.meterId);
    const st = r.sent && r.sent.some(s => s.ok);
    const info = (r.sent || []).map(s => (s.ok ? '✅ ' : '❌ ') + s.ch + ': ' + s.info).join(' · ');
    return '<div class="log"><div class="lt"><span>' + esc(m ? m.name : 'Счётчик удалён') + '</span><span>' + r.date + '</span></div>' +
      '<div class="lv">' + r.values.map((v, i) => (r.zones[i] || '') + ': ' + fmtNum(Number(v))).join(' · ') +
      (r.total != null ? ' → ' + fmtNum(r.total) + ' ₽' : '') + '</div>' +
      '<div class="ls ' + (st ? 'sent' : 'fail') + '">' + (info || 'отправка не настроена') + '</div></div>';
  }).join('');
}

/* ---------- рендер: настройки ---------- */
function renderSettings() {
  const s = DB.settings;
  document.getElementById('tgEnabled').checked = s.tg.enabled;
  document.getElementById('tgToken').value = s.tg.token;
  document.getElementById('tgChat').value = s.tg.chatId;
  document.getElementById('whEnabled').checked = s.wh.enabled;
  document.getElementById('whUrl').value = s.wh.url;
  document.getElementById('whMethod').value = s.wh.method || 'POST';
  document.getElementById('whAuth').value = s.wh.auth || '';
  document.getElementById('remindDays').value = String(s.remindDays);
  document.getElementById('soundOn').checked = s.sound;
}
function bindSettings() {
  const bind = (id, fn) => document.getElementById(id).addEventListener('change', () => { fn(); save(); checkReminders(true); });
  bind('tgEnabled', () => DB.settings.tg.enabled = document.getElementById('tgEnabled').checked);
  bind('tgToken', () => DB.settings.tg.token = document.getElementById('tgToken').value.trim());
  bind('tgChat', () => DB.settings.tg.chatId = document.getElementById('tgChat').value.trim());
  bind('whEnabled', () => DB.settings.wh.enabled = document.getElementById('whEnabled').checked);
  bind('whUrl', () => DB.settings.wh.url = document.getElementById('whUrl').value.trim());
  bind('whMethod', () => DB.settings.wh.method = document.getElementById('whMethod').value);
  bind('whAuth', () => DB.settings.wh.auth = document.getElementById('whAuth').value.trim());
  bind('remindDays', () => DB.settings.remindDays = Number(document.getElementById('remindDays').value));
  bind('soundOn', () => DB.settings.sound = document.getElementById('soundOn').checked);

  document.getElementById('tgTest').addEventListener('click', async () => {
    DB.settings.tg.enabled = true; save();
    const r = await sendAll({ name: 'Проверка', serial: '', unit: '', zones: [] }, { date: todayISO(), values: [] }, { lines: [], total: 0 });
    toast(r.map(x => x.ch + ': ' + x.info).join(' | '), r.some(x => x.ok) ? 'good' : 'err');
  });
  document.getElementById('remindTest').addEventListener('click', () => {
    notify('⏰ Проверка напоминания', 'Если ты это видишь — уведомления работают.');
    toast('Напоминание отправлено', 'good');
  });
  document.getElementById('exportBtn').addEventListener('click', () => {
    const blob = new Blob([JSON.stringify(DB, null, 2)], { type: 'application/json' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob); a.download = 'schetchiki-backup-' + todayISO() + '.json'; a.click();
    toast('Файл сохранён', 'good');
  });
  document.getElementById('importBtn').addEventListener('click', () => document.getElementById('importFile').click());
  document.getElementById('importFile').addEventListener('change', e => {
    const f = e.target.files[0]; if (!f) return;
    const fr = new FileReader();
    fr.onload = () => {
      try { DB = Object.assign(defaults(), JSON.parse(fr.result)); save(); renderAll(); toast('Импорт выполнен', 'good'); }
      catch (err) { toast('Плохой файл', 'err'); }
    };
    fr.readAsText(f);
  });
}

/* ---------- модалки ---------- */
function modal(html) {
  document.getElementById('modalBox').innerHTML = html;
  document.getElementById('modal').classList.remove('hidden');
}
function closeModal() { document.getElementById('modal').classList.add('hidden'); }
document.getElementById('modal').addEventListener('click', e => { if (e.target.id === 'modal') closeModal(); });

function openMeter(id) {
  const m = DB.meters.find(x => x.id === id);
  const isNew = !m;
  const t = m ? m.type : 'water';
  const zones = m ? m.zones : TYPES[t].zones;
  const rates = m ? (m.rates || []) : [];
  modal(
    '<h3>' + (isNew ? 'Новый счётчик' : 'Изменить счётчик') + '</h3>' +
    '<label>Название<input type="text" id="fName" value="' + esc(m ? m.name : '') + '" placeholder="Квартира / Вода ХВС"></label>' +
    '<label>Тип<select id="fType">' + Object.keys(TYPES).map(k => '<option value="' + k + '"' + (k === t ? ' selected' : '') + '>' + TYPES[k].name + '</option>').join('') + '</select></label>' +
    '<label>Номер счётчика<input type="text" id="fSerial" value="' + esc(m ? m.serial : '') + '"></label>' +
    '<label>Подавать до числа<input type="number" id="fDay" min="1" max="31" value="' + (m ? m.day : 25) + '"></label>' +
    '<label>Время напоминания<input type="time" id="fTime" value="' + (m ? (m.time || '10:00') : '10:00') + '"></label>' +
    '<div id="zonesBox"></div>' +
    '<div class="row2" style="margin-top:16px"><button class="btn" onclick="closeModal()">Отмена</button>' +
    '<button class="btn primary" onclick="saveMeter(\'' + (id || '') + '\')">Сохранить</button></div>'
  );
  const fType = document.getElementById('fType');
  const drawZones = (z, r) => {
    document.getElementById('zonesBox').innerHTML = z.map((zz, i) =>
      '<div class="subrow"><div class="zone"><label>Зона / тариф №' + (i + 1) + '</label>' +
      '<input type="text" id="zName' + i + '" value="' + esc(zz) + '"></div>' +
      '<div class="num"><label>Тариф, ₽</label><input type="number" step="0.01" id="zRate' + i + '" value="' + ((r && r[i]) || '') + '"></div></div>'
    ).join('');
  };
  drawZones(zones, rates);
  fType.addEventListener('change', () => drawZones(TYPES[fType.value].zones, []));
}
window.openMeter = openMeter;

function saveMeter(id) {
  const type = document.getElementById('fType').value;
  const name = document.getElementById('fName').value.trim() || TYPES[type].name;
  const zones = [], rates = [];
  for (let i = 0; i < TYPES[type].zones.length; i++) {
    const zn = document.getElementById('zName' + i);
    const zr = document.getElementById('zRate' + i);
    if (!zn) continue;
    zones.push(zn.value.trim() || TYPES[type].zones[i]);
    rates.push(Number(zr.value) || 0);
  }
  const data = {
    name, type, zones, rates,
    serial: document.getElementById('fSerial').value.trim(),
    day: Math.min(31, Math.max(1, Number(document.getElementById('fDay').value) || 25)),
    time: document.getElementById('fTime').value || '10:00',
    unit: TYPES[type].unit
  };
  if (id) { Object.assign(DB.meters.find(x => x.id === id), data); }
  else { DB.meters.push(Object.assign({ id: uid(), created: Date.now() }, data)); }
  save(); renderAll(); closeModal(); toast('Сохранено', 'good');
}
window.saveMeter = saveMeter;
window.delMeter = function (id) {
  const m = DB.meters.find(x => x.id === id);
  if (!confirm('Удалить «' + (m ? m.name : '') + '» и всю его историю?')) return;
  DB.meters = DB.meters.filter(x => x.id !== id);
  DB.readings = DB.readings.filter(r => r.meterId !== id);
  save(); renderAll(); toast('Удалено');
};
window.closeModal = closeModal;

function openSubmit(id) {
  const m = DB.meters.find(x => x.id === id);
  if (!m) return;
  const last = lastReading(m);
  const inputs = m.zones.map((z, i) => {
    const p = last ? last.values[i] : '';
    return '<label>' + esc(z) + ' (' + m.unit + ')' +
      (p !== '' ? ' · прошлое: ' + fmtNum(Number(p)) : '') +
      '<input type="number" step="0.01" inputmode="decimal" id="sVal' + i + '" placeholder="введи текущее" value=""></label>';
  }).join('');
  modal('<h3>Показания: ' + esc(m.name) + '</h3>' +
    '<div id="prevBox"></div>' + inputs +
    '<label>Дата<input type="text" id="sDate" value="' + todayISO() + '" readonly></label>' +
    '<div class="row2" style="margin-top:16px"><button class="btn" onclick="closeModal()">Отмена</button>' +
    '<button class="btn ok" onclick="doSubmit(\'' + id + '\')">📤 Отправить</button></div>' +
    '<p class="hint" id="calcHint">Расход и сумма посчитаются автоматически и уйдут в Telegram/webhook.</p>');
  m.zones.forEach((z, i) => {
    const el = document.getElementById('sVal' + i);
    el.addEventListener('input', () => previewCalc(m));
  });
}
window.openSubmit = openSubmit;

function previewCalc(m) {
  const values = m.zones.map((z, i) => (document.getElementById('sVal' + i) || {}).value);
  const c = calc(m, values);
  const box = document.getElementById('prevBox');
  if (!c.lines.length) { box.innerHTML = ''; return; }
  box.innerHTML = c.lines.map(l => '<div class="log" style="margin:10px 0 0"><div class="lt"><span>' + esc(l.zone) + '</span><span>' + fmtNum(l.sum) + ' ₽</span></div>' +
    '<div class="lv">Расход: ' + fmtNum(l.cur) + ' − ' + fmtNum(l.prev) + ' = ' + fmtNum(l.cons) + ' ' + m.unit + ' × ' + fmtNum(l.rate) + ' ₽</div></div>').join('') +
    '<div class="log" style="margin:8px 0 0"><div class="lt"><span>ИТОГО</span><span>' + fmtNum(c.total) + ' ₽</span></div></div>';
}

async function doSubmit(id) {
  const m = DB.meters.find(x => x.id === id);
  const values = m.zones.map((z, i) => (document.getElementById('sVal' + i) || {}).value).map(v => v === '' ? '' : Number(v));
  if (values.some(v => v === '' || isNaN(v))) { toast('Заполни все поля', 'err'); return; }

  const last = lastReading(m);
  if (last) {
    for (let i = 0; i < values.length; i++) {
      if (Number(last.values[i]) > values[i]) {
        if (!confirm('Показание «' + m.zones[i] + '» меньше предыдущего (' + last.values[i] + '). Продолжить?')) return;
      }
    }
  }

  const payload = { date: todayISO(), values: values };
  const c = calc(m, values);
  const rec = {
    id: uid(), meterId: m.id, ts: Date.now(), date: payload.date, month: monthKey(new Date()),
    zones: m.zones.slice(), values: values, total: c.total, lines: c.lines, sent: []
  };
  closeModal();
  toast('Отправляю...');
  rec.sent = await sendAll(m, payload, c);
  DB.readings.push(rec);
  save(); renderAll();
  const ok = rec.sent.some(s => s.ok);
  toast(ok ? 'Показания отправлены ✅' : 'Сохранено локально. ' + rec.sent.map(s => s.ch + ': ' + s.info).join(' | '), ok ? 'good' : 'err');
}
window.doSubmit = doSubmit;

/* ---------- напоминания ---------- */
function checkReminders(force) {
  if (!DB.meters.length) return;
  const alerts = [];
  DB.meters.forEach(m => {
    const st = statusOf(m);
    const key = m.id + '-' + monthKey(new Date());
    const critical = st.cls === 'bad' || st.cls === 'warn';
    if (st.cls === 'ok') return;
    alerts.push({ m, st });
    if (critical && !notified[key]) {
      notified[key] = true;
      notify('⏰ ' + m.name + ': ' + st.text, 'Не забудь подать показания до ' + m.day + '-го числа. Нажми, чтобы ввести.');
    }
  });
  const bar = document.getElementById('alertBar');
  if (alerts.length) {
    const bad = alerts.some(a => a.st.cls === 'bad');
    bar.className = 'alertbar' + (bad ? ' red' : '');
    bar.innerHTML = '⏰ ' + alerts.map(a => '<b>' + esc(a.m.name) + '</b> — ' + a.st.text).join(' &nbsp;·&nbsp; ');
  } else bar.className = 'alertbar hidden';
}

/* ---------- общее ---------- */
function renderAll() { renderMeters(); renderSubmit(); renderLog(); renderSettings(); checkReminders(); }

document.querySelectorAll('.tabs button').forEach(b => b.addEventListener('click', () => {
  document.querySelectorAll('.tabs button').forEach(x => x.classList.remove('active'));
  document.querySelectorAll('.tab').forEach(x => x.classList.remove('active'));
  b.classList.add('active');
  document.getElementById('tab-' + b.dataset.tab).classList.add('active');
}));
document.getElementById('addMeterBtn').addEventListener('click', () => openMeter(''));

function updNotifBtn() {
  const b = document.getElementById('notifBtn');
  if (!('Notification' in window)) { b.textContent = '🔔 Не поддерживается'; return; }
  if (Notification.permission === 'granted') { b.textContent = '🔔 Включены'; b.classList.add('on'); }
  else { b.textContent = '🔔 Включить уведомления'; b.classList.remove('on'); }
}
document.getElementById('notifBtn').addEventListener('click', async () => {
  if (!('Notification' in window)) { toast('Браузер не поддерживает уведомления', 'err'); return; }
  const p = await Notification.requestPermission();
  updNotifBtn();
  if (p === 'granted') { notify('✅ Уведомления включены', 'Буду напоминать о подаче показаний.'); toast('Готово', 'good'); }
  else toast('Разрешение не выдано', 'err');
});

/* первый запуск — демо-счётчики */
function seed() {
  if (DB.meters.length) return;
  const t = todayISO().slice(0, 8) + '01';
  DB.meters.push({ id: uid(), name: 'Вода (квартира)', type: 'water', zones: ['ХВС', 'ГВС'], rates: [45, 190], serial: '', day: 25, time: '10:00', unit: 'м³', created: Date.now() });
  DB.meters.push({ id: uid(), name: 'Электричество', type: 'electric', zones: ['Однотарифный'], rates: [5.5], serial: '', day: 25, time: '10:00', unit: 'кВт·ч', created: Date.now() });
  save();
}

/* запуск */
seed();
bindSettings();
renderAll();
updNotifBtn();
setInterval(() => { checkReminders(); }, 60000);
setInterval(renderMeters, 60000);
document.addEventListener('visibilitychange', () => { if (!document.hidden) { renderAll(); updNotifBtn(); } });
if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => {});
