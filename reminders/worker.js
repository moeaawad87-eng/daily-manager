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
