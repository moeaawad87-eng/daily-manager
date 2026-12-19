// Daily Manager · reminder sender (Cloudflare Worker, free plan)
// Sends phone reminders even when the app is closed.
// The app sends this worker its list of upcoming reminders; a timer checks every minute
// and pushes the ones that are due to every phone/laptop that turned reminders on.
// Needs: a KV namespace bound as REM, a secret/variable TOKEN, and a cron trigger "* * * * *".
//
// It also lets you use the app without opening it (Apple Shortcuts, Siri, Share sheet, widgets):
//   POST /inbox  {text, note?, source?}  -> keeps a task until the app next opens and picks it up
//   POST /inbox/take                     -> the app collects (and clears) the waiting tasks
//   POST /next   {tz, items}             -> the app sends its upcoming tasks and meetings
//   GET  /next   (?format=text)          -> "what's next" for Siri, Shortcuts and widgets
//   POST /calendar {url}  GET /events     -> read Google Calendar through its secret iCal address
//   POST /feed {items}   GET /feed.ics?f= -> the app's own visits and meetings as a calendar Google can subscribe to
// Shortcuts and widgets can send the key as the X-Token header or as ?key=… in the address.

const APP_URL = 'https://moeaawad87-eng.github.io/daily-manager/';
const ALLOWED_ORIGINS = ['https://moeaawad87-eng.github.io', 'http://localhost:8765'];

const enc = new TextEncoder();
const b64u = buf => { let s = ''; new Uint8Array(buf).forEach(b => s += String.fromCharCode(b)); return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, ''); };
const ub64 = str => { const s = str.replace(/-/g, '+').replace(/_/g, '/'); const p = s + '='.repeat((4 - s.length % 4) % 4); return Uint8Array.from(atob(p), c => c.charCodeAt(0)); };
const concat = (...arrs) => { const out = new Uint8Array(arrs.reduce((n, a) => n + a.length, 0)); let o = 0; arrs.forEach(a => { out.set(a, o); o += a.length; }); return out; };

async function loadState(env) {
  const s = await env.REM.get('state', 'json');
  return Object.assign({ subs: {}, reminders: [], sent: [], vapid: null }, s || {});
}
const saveState = (env, s) => env.REM.put('state', JSON.stringify(s));
const getKV = async (env, k, d) => (await env.REM.get(k, 'json')) || d;
const putKV = (env, k, v) => env.REM.put(k, JSON.stringify(v));

// ---- "What's next" for Siri, Shortcuts and widgets ----
function whenText(at, tz, now) {
  const day = d => new Date(d).toLocaleDateString('en-CA', { timeZone: tz });
  const time = new Date(at).toLocaleTimeString('en-US', { timeZone: tz, hour: 'numeric', minute: '2-digit' });
  const d0 = day(now), d1 = day(now + 864e5), d = day(at);
  if (d === d0) return time;
  if (d === d1) return 'tomorrow ' + time;
  return new Date(at).toLocaleDateString('en-US', { timeZone: tz, weekday: 'short', day: 'numeric', month: 'short' }) + ' ' + time;
}
async function nextInfo(env) {
  const n = await getKV(env, 'next', { tz: 'Asia/Dubai', items: [], updated: 0 });
  const inbox = await getKV(env, 'inbox', []);
  const now = Date.now(), tz = n.tz || 'Asia/Dubai';
  const items = (n.items || []).filter(x => x && x.at).sort((a, b) => a.at - b.at);
  const timed = kind => items.find(x => x.kind === kind && x.timed && x.at > now - 10 * 60e3);
  const pack = x => x && { title: x.title, where: x.where || '', at: x.at, when: whenText(x.at, tz, now) };
  const task = pack(timed('task')), meeting = pack(timed('meeting'));
  const today = new Date(now).toLocaleDateString('en-CA', { timeZone: tz });
  const todo = items.filter(x => x.kind === 'task' && !x.timed && x.day <= today);
  const parts = [];
  if (task) parts.push(`Next task: ${task.title}, ${task.when}.`);
  if (meeting) parts.push(`Next meeting: ${meeting.title}, ${meeting.when}${meeting.where ? ' at ' + meeting.where : ''}.`);
  if (todo.length) parts.push(`${todo.length} more to do today${task ? '' : ', starting with ' + todo[0].title}.`);
  if (!parts.length) parts.push('Nothing else planned today.');
  if (inbox.length) parts.push(`${inbox.length} new task${inbox.length > 1 ? 's' : ''} waiting for the app.`);
  return { text: parts.join(' '), task, meeting, todoToday: todo.length, firstTodo: todo[0] ? todo[0].title : '', inbox: inbox.length, updated: n.updated };
}

// ---- Google Calendar, both ways ----
// Read:  the app saves the calendar's "secret address in iCal format" (POST /calendar {url});
//        GET /events?days=21 returns the events (repeats expanded), refreshed every 5 minutes.
// Write: the app sends its timed tasks, visits and meetings (POST /feed {items}); Google Calendar
//        (or the iPhone Calendar) subscribes to GET /feed.ics?f=<feed key>, which needs no other key.
const DAYS2 = ['SU', 'MO', 'TU', 'WE', 'TH', 'FR', 'SA'];
const DAY_MS = 864e5;
function icsUnfold(t) { return String(t || '').replace(/\r?\n[ \t]/g, ''); }
function icsProp(line) {
  let q = false, i = 0;
  for (; i < line.length; i++) { const c = line[i]; if (c === '"') q = !q; else if (c === ':' && !q) break; }
  if (i >= line.length) return null;
  const [name, ...ps] = line.slice(0, i).split(';'); const params = {};
  ps.forEach(p => { const j = p.indexOf('='); if (j > 0) params[p.slice(0, j).toUpperCase()] = p.slice(j + 1).replace(/^"|"$/g, ''); });
  return { name: name.toUpperCase(), params, value: line.slice(i + 1) };
}
const icsText = v => String(v || '').replace(/\\n/gi, '\n').replace(/\\([,;\\])/g, '$1').trim();
function tzOffset(tz, ms) {
  try {
    const p = new Intl.DateTimeFormat('en-US', { timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' }).formatToParts(new Date(ms));
    const g = t => +p.find(x => x.type === t).value;
    return Date.UTC(g('year'), g('month') - 1, g('day'), g('hour') % 24, g('minute'), g('second')) - ms;
  } catch (e) { return 4 * 3600e3; } // unknown zone name (e.g. Outlook's): use UAE time
}
function wallToUtc(w, tz) {
  const guess = Date.UTC(w.y, w.m - 1, w.d, w.h, w.mi, w.s || 0);
  if (tz === 'UTC') return guess;
  const off = tzOffset(tz, guess); let t = guess - off;
  const off2 = tzOffset(tz, t); if (off2 !== off) t = guess - off2;
  return t;
}
function icsDate(p, defTz) {
  const m = String(p.value || '').trim().match(/^(\d{4})(\d{2})(\d{2})(?:T(\d{2})(\d{2})(\d{2})?(Z)?)?/);
  if (!m) return null;
  return { w: { y: +m[1], m: +m[2], d: +m[3], h: +(m[4] || 0), mi: +(m[5] || 0), s: +(m[6] || 0) }, allDay: !m[4], tz: m[7] ? 'UTC' : (p.params.TZID || defTz) };
}
function parseIcs(text, defTz) {
  const lines = icsUnfold(text).split(/\r?\n/), evs = []; let cur = null, depth = 0;
  for (const line of lines) {
    if (line === 'BEGIN:VEVENT') { cur = { exdates: [] }; depth = 0; continue; }
    if (!cur) continue;
    if (line.startsWith('BEGIN:')) { depth++; continue; }      // e.g. VALARM inside the event
    if (line.startsWith('END:') && line !== 'END:VEVENT') { depth--; continue; }
    if (line === 'END:VEVENT') { if (cur.start) evs.push(cur); cur = null; continue; }
    if (depth > 0) continue;
    const p = icsProp(line); if (!p) continue;
    if (p.name === 'DTSTART') cur.start = icsDate(p, defTz);
    else if (p.name === 'DTEND') cur.end = icsDate(p, defTz);
    else if (p.name === 'DURATION') cur.dur = p.value;
    else if (p.name === 'SUMMARY') cur.title = icsText(p.value);
    else if (p.name === 'LOCATION') cur.where = icsText(p.value);
    else if (p.name === 'UID') cur.uid = p.value;
    else if (p.name === 'STATUS') cur.status = p.value.toUpperCase();
    else if (p.name === 'RRULE') cur.rrule = Object.fromEntries(p.value.split(';').map(s => s.split('=')).map(([k, v]) => [k.toUpperCase(), v]));
    else if (p.name === 'EXDATE') p.value.split(',').forEach(v => { const d = icsDate({ value: v, params: p.params }, defTz); if (d) cur.exdates.push(d); });
    else if (p.name === 'RECURRENCE-ID') cur.recId = icsDate(p, defTz);
  }
  return evs;
}
function durMs(ev) {
  if (ev.end) { const s = ev.start.allDay ? wallToUtc(ev.start.w, 'UTC') : wallToUtc(ev.start.w, ev.start.tz), e = ev.end.allDay ? wallToUtc(ev.end.w, 'UTC') : wallToUtc(ev.end.w, ev.end.tz); return Math.max(0, e - s); }
  const m = String(ev.dur || '').match(/P(?:(\d+)W)?(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?/);
  if (m && ev.dur) return ((+m[1] || 0) * 7 * DAY_MS) + ((+m[2] || 0) * DAY_MS) + ((+m[3] || 0) * 3600e3) + ((+m[4] || 0) * 60e3) + ((+m[5] || 0) * 1e3);
  return ev.start.allDay ? DAY_MS : 0;
}
// Start times (as wall clock in the event's zone) of every repeat that might fall in [from, to].
function occurrences(ev, from, to, defTz) {
  const st = ev.start.w, tz = ev.start.allDay ? defTz : ev.start.tz, r = ev.rrule;
  const at = w => wallToUtc(w, tz), mk = ms => { const d = new Date(ms); return { y: d.getUTCFullYear(), m: d.getUTCMonth() + 1, d: d.getUTCDate(), h: st.h, mi: st.mi, s: st.s }; };
  if (!r) return [st];
  const out = [], interval = Math.max(1, +r.INTERVAL || 1), count = r.COUNT ? +r.COUNT : Infinity;
  const u = r.UNTIL ? icsDate({ value: r.UNTIL, params: {} }, tz) : null, until = u ? (u.allDay ? at({ ...u.w, h: 23, mi: 59, s: 59 }) : wallToUtc(u.w, u.tz)) : Infinity;
  const base = Date.UTC(st.y, st.m - 1, st.d), dow0 = new Date(base).getUTCDay();
  const byday = r.BYDAY ? r.BYDAY.split(',').map(s => { const m = s.match(/^([+-]?\d+)?([A-Z]{2})$/); return m ? { n: m[1] ? +m[1] : 0, d: DAYS2.indexOf(m[2]) } : null; }).filter(x => x && x.d >= 0) : null;
  const bymd = r.BYMONTHDAY ? r.BYMONTHDAY.split(',').map(Number) : null;
  let n = 0, i0 = 0;
  const period = r.FREQ === 'DAILY' ? DAY_MS : r.FREQ === 'WEEKLY' ? 7 * DAY_MS : 0;
  if (period && count === Infinity) i0 = Math.max(0, Math.floor((from - base) / (period * interval)) - 1); // jump to near today for old repeats
  for (let i = i0; i < i0 + 3000; i++) {
    let cands = [];
    if (r.FREQ === 'DAILY') cands = [base + i * interval * DAY_MS];
    else if (r.FREQ === 'WEEKLY') {
      const wk = base - ((dow0 + 6) % 7) * DAY_MS + i * interval * 7 * DAY_MS;
      const ds = (byday && byday.length ? byday.map(b => b.d) : [dow0]).map(d => (d + 6) % 7).sort((a, b) => a - b);
      cands = ds.map(d => wk + d * DAY_MS).filter(t => t >= base);
    } else if (r.FREQ === 'MONTHLY' || r.FREQ === 'YEARLY') {
      const yy = r.FREQ === 'YEARLY' ? st.y + i * interval : st.y + Math.floor((st.m - 1 + i * interval) / 12);
      const mm = r.FREQ === 'YEARLY' ? st.m - 1 : (st.m - 1 + i * interval) % 12;
      const dim = new Date(Date.UTC(yy, mm + 1, 0)).getUTCDate();
      if (byday && byday.length) {
        byday.forEach(b => {
          const firstDow = new Date(Date.UTC(yy, mm, 1)).getUTCDay(), all = [];
          for (let d = 1 + ((b.d - firstDow + 7) % 7); d <= dim; d += 7) all.push(d);
          const pick = b.n > 0 ? [all[b.n - 1]] : b.n < 0 ? [all[all.length + b.n]] : all;
          pick.forEach(d => { if (d) cands.push(Date.UTC(yy, mm, d)); });
        });
        cands.sort((a, b) => a - b);
      } else (bymd || [st.d]).forEach(d => { const dd = d < 0 ? dim + d + 1 : d; if (dd >= 1 && dd <= dim) cands.push(Date.UTC(yy, mm, dd)); });
      cands = cands.filter(t => t >= base);
    } else return [st];
    for (const c of cands) {
      const w = mk(c), t = at(w);
      if (t > until || n >= count || t > to) return out;
      n++; out.push(w);
    }
  }
  return out;
}
function expandEvents(raw, from, to, defTz) {
  const moved = new Set();
  raw.forEach(e => { if (e.recId && e.uid) moved.add(e.uid + '|' + wallToUtc(e.recId.w, e.recId.allDay ? defTz : e.recId.tz)); });
  const out = [];
  for (const e of raw) {
    if (e.status === 'CANCELLED') continue;
    const dur = durMs(e), tz = e.start.allDay ? defTz : e.start.tz;
    const ex = new Set(e.exdates.map(d => wallToUtc(d.w, d.allDay ? defTz : d.tz)));
    for (const w of (e.recId ? [e.start.w] : occurrences(e, from, to, defTz))) {
      const start = wallToUtc(w, tz);
      if (!e.recId && e.rrule && (ex.has(start) || ex.has(wallToUtc({ ...w, h: 0, mi: 0, s: 0 }, tz)) || moved.has(e.uid + '|' + start))) continue;
      if (start + Math.max(dur, 1) < from || start > to) continue;
      const day = `${w.y}-${String(w.m).padStart(2, '0')}-${String(w.d).padStart(2, '0')}`;
      out.push({ id: (e.uid || e.title || 'ev').slice(0, 80) + '@' + start, title: (e.title || '(no title)').slice(0, 160), where: (e.where || '').slice(0, 200),
        start, end: start + (dur || (e.start.allDay ? DAY_MS : 3600e3)), allDay: e.start.allDay, day });
    }
  }
  return out.sort((a, b) => a.start - b.start).slice(0, 500);
}
async function calendarEvents(env, days, fresh) {
  const cal = await getKV(env, 'cal', null);
  if (!cal || !cal.url) return { connected: false, events: [] };
  const now = Date.now(), cache = await getKV(env, 'calCache', null);
  let raw = cache && cache.url === cal.url && now - cache.at < 5 * 60e3 && !fresh ? cache.text : null, err = '';
  if (!raw) {
    try {
      const r = await fetch(cal.url.replace(/^webcal:/i, 'https:'), { headers: { 'User-Agent': 'MyDay-calendar/1.0' } });
      if (!r.ok) throw new Error('Google answered ' + r.status);
      raw = await r.text();
      if (!/BEGIN:VCALENDAR/.test(raw)) throw new Error('That address is not a calendar (iCal) address.');
      await putKV(env, 'calCache', { url: cal.url, at: now, text: raw.slice(0, 4e6) });
    } catch (e) { err = String(e.message || e); raw = cache && cache.url === cal.url ? cache.text : ''; }
  }
  const tz = cal.tz || 'Asia/Dubai';
  const events = raw ? expandEvents(parseIcs(raw, tz), now - DAY_MS, now + Math.min(90, days || 21) * DAY_MS, tz) : [];
  return { connected: true, events, error: err, checked: err ? (cache && cache.at) || 0 : (cache && cache.url === cal.url && !fresh ? cache.at : now) };
}
// The app's own items as a calendar file that Google Calendar / iPhone Calendar can subscribe to.
const icsEsc = s => String(s || '').replace(/\\/g, '\\\\').replace(/;/g, '\\;').replace(/,/g, '\\,').replace(/\r?\n/g, '\\n');
const icsUtc = ms => new Date(ms).toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '');
function icsFold(line) { const out = []; let s = line; while (s.length > 72) { out.push(s.slice(0, 72)); s = ' ' + s.slice(72); } out.push(s); return out.join('\r\n'); }
function feedIcs(feed) {
  const L = ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//My Day//Daily Manager//EN', 'CALSCALE:GREGORIAN', 'METHOD:PUBLISH',
    'X-WR-CALNAME:My Day', 'X-WR-TIMEZONE:' + (feed.tz || 'Asia/Dubai'), 'REFRESH-INTERVAL;VALUE=DURATION:PT15M', 'X-PUBLISHED-TTL:PT15M'];
  const stamp = icsUtc(feed.updated || Date.now());
  (feed.items || []).forEach(x => {
    L.push('BEGIN:VEVENT', 'UID:' + icsEsc(x.id) + '@my-day', 'DTSTAMP:' + stamp);
    if (x.allDay) { const d = x.day.replace(/-/g, ''); const n = new Date(Date.UTC(+x.day.slice(0, 4), +x.day.slice(5, 7) - 1, +x.day.slice(8, 10) + 1)).toISOString().slice(0, 10).replace(/-/g, '');
      L.push('DTSTART;VALUE=DATE:' + d, 'DTEND;VALUE=DATE:' + n, 'TRANSP:TRANSPARENT'); }
    else L.push('DTSTART:' + icsUtc(x.start), 'DTEND:' + icsUtc(Math.max(x.end || 0, x.start + 15 * 60e3)));
    L.push('SUMMARY:' + icsEsc(x.title));
    if (x.where) L.push('LOCATION:' + icsEsc(x.where));
    if (x.note) L.push('DESCRIPTION:' + icsEsc(x.note));
    if (x.done) L.push('STATUS:CANCELLED');
    L.push('END:VEVENT');
  });
  L.push('END:VCALENDAR');
  return L.map(icsFold).join('\r\n') + '\r\n';
}
async function feedKey(env) {
  let f = await getKV(env, 'feedKey', '');
  if (!f) { f = b64u(crypto.getRandomValues(new Uint8Array(18))); await putKV(env, 'feedKey', f); }
  return f;
}

async function vapidKeys(env, state) {
  if (!state.vapid) {
    const kp = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
    state.vapid = { priv: await crypto.subtle.exportKey('jwk', kp.privateKey), pub: b64u(await crypto.subtle.exportKey('raw', kp.publicKey)) };
    await saveState(env, state);
  }
  return state.vapid;
}

async function vapidHeader(vapid, endpoint) {
  const key = await crypto.subtle.importKey('jwk', vapid.priv, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']);
  const head = b64u(enc.encode(JSON.stringify({ typ: 'JWT', alg: 'ES256' })));
  const body = b64u(enc.encode(JSON.stringify({ aud: new URL(endpoint).origin, exp: Math.floor(Date.now() / 1000) + 12 * 3600, sub: APP_URL })));
  const sig = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, key, enc.encode(head + '.' + body));
  return `vapid t=${head}.${body}.${b64u(sig)}, k=${vapid.pub}`;
}

async function hkdf(salt, ikm, info, bytes) {
  const k = await crypto.subtle.importKey('raw', ikm, 'HKDF', false, ['deriveBits']);
  return new Uint8Array(await crypto.subtle.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt, info }, k, bytes * 8));
}

// RFC 8291 (aes128gcm) payload encryption
async function encryptPayload(sub, text) {
  const uaPub = ub64(sub.keys.p256dh), auth = ub64(sub.keys.auth);
  const as = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
  const asPub = new Uint8Array(await crypto.subtle.exportKey('raw', as.publicKey));
  const uaKey = await crypto.subtle.importKey('raw', uaPub, { name: 'ECDH', namedCurve: 'P-256' }, false, []);
  const secret = new Uint8Array(await crypto.subtle.deriveBits({ name: 'ECDH', public: uaKey }, as.privateKey, 256));
  const ikm = await hkdf(auth, secret, concat(enc.encode('WebPush: info\0'), uaPub, asPub), 32);
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const cek = await hkdf(salt, ikm, enc.encode('Content-Encoding: aes128gcm\0'), 16);
  const nonce = await hkdf(salt, ikm, enc.encode('Content-Encoding: nonce\0'), 12);
  const aes = await crypto.subtle.importKey('raw', cek, 'AES-GCM', false, ['encrypt']);
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv: nonce }, aes, concat(enc.encode(text), new Uint8Array([2]))));
  return concat(salt, new Uint8Array([0, 0, 16, 0]), new Uint8Array([asPub.length]), asPub, ct);
}

async function sendPush(vapid, sub, msg) {
  const body = await encryptPayload(sub, JSON.stringify(msg));
  const res = await fetch(sub.endpoint, { method: 'POST', body, headers: {
    Authorization: await vapidHeader(vapid, sub.endpoint), 'Content-Encoding': 'aes128gcm',
    'Content-Type': 'application/octet-stream', TTL: '7200', Urgency: 'high' } });
  return res.status;
}

async function sendToAll(env, state, msg, onlyDevice) {
  const vapid = await vapidKeys(env, state); let changed = false, sent = 0;
  for (const [dev, sub] of Object.entries(state.subs)) {
    if (onlyDevice && dev !== onlyDevice) continue;
    try {
      const st = await sendPush(vapid, sub, msg);
      if (st === 404 || st === 410) { delete state.subs[dev]; changed = true; } else if (st < 300) sent++;
    } catch (e) { /* try again next time */ }
  }
  return { changed, sent };
}

async function runDue(env) {
  const state = await loadState(env); const now = Date.now();
  const due = state.reminders.filter(r => r.at <= now + 20000 && r.at > now - 6 * 3600e3 && !state.sent.includes(r.key));
  if (!due.length) return;
  for (const r of due) {
    await sendToAll(env, state, { title: r.title, body: r.body || '', tag: r.key, url: r.url || '#tasks' });
    state.sent.push(r.key);
  }
  state.reminders = state.reminders.filter(r => r.at > now + 20000);
  state.sent = state.sent.slice(-300);
  await saveState(env, state);
}

function cors(req) {
  const o = req.headers.get('Origin') || '';
  return { 'Access-Control-Allow-Origin': ALLOWED_ORIGINS.includes(o) ? o : ALLOWED_ORIGINS[0],
    'Access-Control-Allow-Methods': 'GET,POST,OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type,X-Token', 'Access-Control-Max-Age': '86400' };
}
async function readBody(req) {
  if (req.method !== 'POST') return {};
  const raw = await req.text().catch(() => '');
  try { const j = JSON.parse(raw); return j && typeof j === 'object' ? j : { text: String(j) }; } catch (e) { return { text: raw }; } // plain text from Shortcuts is fine too
}

export default {
  async fetch(req, env) {
    const h = cors(req);
    if (req.method === 'OPTIONS') return new Response(null, { headers: h });
    const json = (o, s = 200) => new Response(JSON.stringify(o), { status: s, headers: { ...h, 'Content-Type': 'application/json' } });
    const url = new URL(req.url);
    // The calendar feed is read by Google Calendar, which cannot send the key, so it has its own secret address.
    if (/^\/feed\.ics$/.test(url.pathname) && req.method === 'GET') {
      const f = await getKV(env, 'feedKey', '');
      if (!f || url.searchParams.get('f') !== f) return new Response('Not found', { status: 404 });
      return new Response(feedIcs(await getKV(env, 'feed', { items: [] })), { headers: { 'Content-Type': 'text/calendar; charset=utf-8', 'Cache-Control': 'max-age=300' } });
    }
    const key = req.headers.get('X-Token') || url.searchParams.get('key');
    if (!env.TOKEN || key !== env.TOKEN) return json({ error: 'wrong key' }, 401);
    const path = url.pathname.replace(/\/+$/, '') || '/';
    const body = await readBody(req);
    const text = (s, st = 200) => new Response(s, { status: st, headers: { ...h, 'Content-Type': 'text/plain; charset=utf-8' } });

    // Use the app without opening it
    if (path === '/inbox' && req.method === 'POST') {
      const t = String(body.text || body.title || '').trim();
      if (!t) return json({ error: 'empty' }, 400);
      const inbox = await getKV(env, 'inbox', []);
      inbox.push({ id: Date.now().toString(36) + Math.random().toString(36).slice(2, 6), text: t.slice(0, 4000), note: String(body.note || '').slice(0, 4000), source: String(body.source || '').slice(0, 30), at: Date.now() });
      await putKV(env, 'inbox', inbox.slice(-100));
      return url.searchParams.get('format') === 'text' ? text('Added to My Day.') : json({ ok: true, waiting: inbox.length });
    }
    if (path === '/inbox/take' && req.method === 'POST') {
      const inbox = await getKV(env, 'inbox', []);
      if (inbox.length) await putKV(env, 'inbox', []);
      return json({ items: inbox });
    }
    if (path === '/next' && req.method === 'POST' && Array.isArray(body.items)) {
      const items = body.items.slice(0, 200).map(x => ({ kind: x.kind === 'meeting' ? 'meeting' : 'task', title: String(x.title || '').slice(0, 120),
        where: String(x.where || '').slice(0, 80), at: Number(x.at) || 0, timed: !!x.timed, day: String(x.day || '').slice(0, 10) }));
      await putKV(env, 'next', { tz: String(body.tz || 'Asia/Dubai').slice(0, 40), items, updated: Date.now() });
      return json({ ok: true, count: items.length });
    }
    if (path === '/next') {
      const info = await nextInfo(env);
      return url.searchParams.get('format') === 'text' ? text(info.text) : json(info);
    }

    // Google Calendar, both ways
    if (path === '/calendar' && req.method === 'POST') {
      const u = String(body.url || '').trim();
      if (u && !/^(https|webcal):\/\/[^\s]+$/i.test(u)) return json({ error: 'That is not a calendar address.' }, 400);
      await putKV(env, 'cal', u ? { url: u.slice(0, 600), tz: String(body.tz || 'Asia/Dubai').slice(0, 40) } : null);
      if (!u) return json({ ok: true, connected: false });
      const r = await calendarEvents(env, 21, true);
      return r.error ? json({ error: r.error }, 400) : json({ ok: true, connected: true, count: r.events.length });
    }
    if (path === '/events') return json(await calendarEvents(env, Number(url.searchParams.get('days')) || 21, url.searchParams.get('fresh') === '1'));
    if (path === '/feed' && req.method === 'POST' && Array.isArray(body.items)) {
      const items = body.items.slice(0, 400).map(x => ({ id: String(x.id || '').slice(0, 60), title: String(x.title || '').slice(0, 160), where: String(x.where || '').slice(0, 200),
        note: String(x.note || '').slice(0, 1000), start: Number(x.start) || 0, end: Number(x.end) || 0, allDay: !!x.allDay, day: String(x.day || '').slice(0, 10), done: !!x.done }))
        .filter(x => x.id && (x.allDay ? /^\d{4}-\d{2}-\d{2}$/.test(x.day) : x.start > 0));
      await putKV(env, 'feed', { tz: String(body.tz || 'Asia/Dubai').slice(0, 40), items, updated: Date.now() });
      return json({ ok: true, count: items.length, feed: `${url.origin}/feed.ics?f=${await feedKey(env)}` });
    }
    if (path === '/feed') return json({ feed: `${url.origin}/feed.ics?f=${await feedKey(env)}` });

    const state = await loadState(env);
    if (path === '/key') return json({ publicKey: (await vapidKeys(env, state)).pub, devices: Object.keys(state.subs).length, reminders: state.reminders.length });
    if (path === '/subscribe' && body.sub && body.device) { state.subs[String(body.device).slice(0, 60)] = body.sub; await saveState(env, state); return json({ ok: true, devices: Object.keys(state.subs).length }); }
    if (path === '/unsubscribe' && body.device) { delete state.subs[body.device]; await saveState(env, state); return json({ ok: true }); }
    if (path === '/reminders' && Array.isArray(body.list)) {
      const now = Date.now();
      state.reminders = body.list.filter(r => r && r.key && Number(r.at) > now - 60000 && Number(r.at) < now + 60 * 86400e3)
        .slice(0, 300).map(r => ({ key: String(r.key).slice(0, 80), at: Number(r.at), title: String(r.title || '').slice(0, 120), body: String(r.body || '').slice(0, 240), url: String(r.url || '#tasks').slice(0, 60) }));
      await saveState(env, state); return json({ ok: true, count: state.reminders.length });
    }
    if (path === '/test') {
      const r = await sendToAll(env, state, { title: 'Reminders are on ✓', body: 'This is how task reminders will look, even when the app is closed.', tag: 'test', url: '#today' }, body.device);
      if (r.changed) await saveState(env, state); return json({ ok: true, sent: r.sent });
    }
    return json({ error: 'not found' }, 404);
  },
  async scheduled(event, env, ctx) { ctx.waitUntil(runDue(env)); },
};
