import { SCENES, cellAt, pickScene, kmFromCentre, Stable } from './scene.js';

const $ = id => document.getElementById(id);
const store = {
  get: k => { try { return JSON.parse(localStorage.getItem('sp_' + k)); } catch { return null; } },
  set: (k, v) => localStorage.setItem('sp_' + k, JSON.stringify(v)),
};
const REDIRECT = location.origin + '/player/';
const SCOPES = 'user-read-playback-state user-modify-playback-state playlist-read-private playlist-modify-private playlist-modify-public';
const stable = new Stable();
let map = null, pos = null, weather = { code: 0, at: 0 }, running = false, manual = null;
let playing = null, playedAt = 0, endTimer = null, waitUntil = 0, busy = false, lastTrack = null, wake = null;

function say(t, bad) { $('msg').textContent = t; $('msg').className = bad ? 'bad' : ''; }
// Журнал для разбора пробы: только время и событие, координат нет.
function log(t) {
  const l = store.get('log') || [];
  l.push(new Date().toTimeString().slice(0, 5) + ' ' + t);
  store.set('log', l.slice(-300));
}

// ---------- вход ----------
const b64 = b => btoa(String.fromCharCode(...new Uint8Array(b))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
async function login() {
  const verifier = b64(crypto.getRandomValues(new Uint8Array(48))), state = b64(crypto.getRandomValues(new Uint8Array(16)));
  store.set('pkce', { verifier, state });
  const challenge = b64(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier)));
  location.href = 'https://accounts.spotify.com/authorize?' + new URLSearchParams({
    client_id: store.get('cfg').id, response_type: 'code', redirect_uri: REDIRECT, state, scope: SCOPES,
    code_challenge_method: 'S256', code_challenge: challenge,
  });
}
async function token(body) {
  const r = await fetch('https://accounts.spotify.com/api/token', {
    method: 'POST', body: new URLSearchParams({ client_id: store.get('cfg').id, ...body }),
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) {
    if (j.error === 'invalid_grant') store.set('tok', null);
    throw new Error('Вход в Spotify: ' + (j.error_description || j.error || r.status));
  }
  const old = store.get('tok') || {};
  store.set('tok', { a: j.access_token, r: j.refresh_token || old.r, till: Date.now() + (j.expires_in - 60) * 1000 });
}
let refreshing = null;
async function access() {
  const t = store.get('tok');
  if (!t) throw new Error('Нужно войти в Spotify');
  if (Date.now() > t.till) {
    refreshing ||= token({ grant_type: 'refresh_token', refresh_token: t.r }).finally(() => { refreshing = null; });
    await refreshing;
  }
  return store.get('tok').a;
}
async function api(method, path, body) {
  if (Date.now() < waitUntil) throw new Error('Spotify просит подождать');
  const r = await fetch('https://api.spotify.com/v1' + path, {
    method, headers: { Authorization: 'Bearer ' + await access(), ...(body && { 'Content-Type': 'application/json' }) },
    body: body && JSON.stringify(body),
  });
  if (r.status === 429) waitUntil = Date.now() + (Number(r.headers.get('Retry-After')) || 30) * 1000;
  const text = await r.text();
  let j = null; try { j = JSON.parse(text); } catch { /* у команд плеера тело бывает пустым */ }
  if (!r.ok) { const e = new Error(`Spotify ${r.status}: ${j?.error?.message || 'ошибка'}`); e.status = r.status; throw e; }
  return j;
}

// ---------- музыка ----------
const uriOf = scene => store.get('cfg').lists[scene];
async function playScene(scene) {
  const { devices = [] } = await api('GET', '/me/player/devices') || {};
  const d = devices.find(x => x.is_active) || devices.find(x => x.type === 'Smartphone');
  if (!d) throw new Error('Не вижу Spotify. Открой его, включи любой трек и вернись сюда');
  const q = '?device_id=' + encodeURIComponent(d.id), context_uri = uriOf(scene);
  try {
    await api('PUT', '/me/player/play' + q, { context_uri, offset: { position: Math.floor(Math.random() * 10) } });
  } catch (e) {
    if (![400, 404].includes(e.status)) throw e;
    await api('PUT', '/me/player/play' + q, { context_uri }); // плейлист короче 10 треков
  }
  playing = scene; playedAt = Date.now();
  log('▶ ' + SCENES[scene]);
  // Без этого музыка всё равно играет, поэтому сбой не показываем.
  await api('PUT', '/me/player/shuffle?state=true').catch(() => {});
  await api('PUT', '/me/player/repeat?state=context').catch(() => {});
}

async function loadWeather() {
  if (!pos || Date.now() - weather.at < 15 * 60000) return;
  weather.at = Date.now();
  // Округление до 0,1° (~10 км): точное место никому не уходит.
  const u = `https://api.open-meteo.com/v1/forecast?latitude=${pos.lat.toFixed(1)}&longitude=${pos.lon.toFixed(1)}&current=weather_code`;
  try { weather.code = (await (await fetch(u)).json()).current.weather_code; } catch { weather.at -= 13 * 60000; }
}

async function tick() {
  if (!running || busy) return;
  busy = true;
  try {
    await loadWeather();
    const raw = pickScene({
      cell: pos && map ? cellAt(map, pos.lat, pos.lon) : 0, code: weather.code,
      hour: new Date().getHours(), km: pos ? kmFromCentre(pos.lat, pos.lon) : null,
    });
    const want = manual || stable.update(raw, Date.now());
    $('scene').textContent = SCENES[want];
    const p = await api('GET', '/me/player');
    lastTrack = p?.item || null;
    $('track').textContent = lastTrack ? lastTrack.name + ' — ' + (lastTrack.artists || []).map(a => a.name).join(', ') : '';
    clearTimeout(endTimer);
    if (!playing) { await playScene(want); say('Играет'); return; }
    if (Date.now() - playedAt < 8000) return; // Spotify отдаёт новое состояние с задержкой
    if (!p?.is_playing) { say('Пауза. Продолжу, когда включишь'); return; }
    if (p.context?.uri !== uriOf(playing)) { say('Играет то, что включил ты. Вернуть меня: выбери сцену или «Авто»'); return; }
    if (want === playing) { say('Играет'); return; }
    if ($('now').checked) { await playScene(want); say('Играет'); return; }
    say('Дальше: ' + SCENES[want]);
    const left = lastTrack.duration_ms - p.progress_ms, id = lastTrack.id;
    if (left < 15000) endTimer = setTimeout(() => finish(want, id), Math.max(0, left - 1200));
  } catch (e) { say(e.message, true); if (!store.get('tok')) show(); } finally { busy = false; }
}
async function finish(want, id) {
  try {
    const p = await api('GET', '/me/player');
    if (!running || !p?.is_playing || p.context?.uri !== uriOf(playing)) return;
    // Тот же трек далеко от конца: Альбус перемотал назад, ждём дальше.
    if (p.item?.id === id && p.item.duration_ms - p.progress_ms > 5000) return;
    await playScene(want);
  } catch (e) { say(e.message, true); }
}

async function start() {
  if (running) return;
  running = true; playing = null; stable.reset(); show();
  say('Запускаю…');
  navigator.geolocation.watchPosition(
    g => { if (g.coords.accuracy < 500) pos = { lat: g.coords.latitude, lon: g.coords.longitude }; $('geo').textContent = 'место есть'; },
    e => { $('geo').textContent = e.code === 1 ? 'нет доступа к месту' : 'место не ловится'; },
    { enableHighAccuracy: true, maximumAge: 15000 });
  log('старт'); lockScreen();
  setTimeout(tick, 2500); setInterval(tick, 10000);
}
async function lockScreen() { try { wake = await navigator.wakeLock?.request('screen'); } catch { /* не критично */ } }
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState !== 'visible' || !running) return;
  stable.reset(); lockScreen(); tick(); // вернулся на страницу: сцена сразу по текущему месту
});

function choose(scene) {
  manual = scene;
  for (const b of $('chips').children) b.setAttribute('aria-pressed', String(b.dataset.s === (scene || '')));
  log(scene ? 'вручную: ' + SCENES[scene] : 'авто');
  if (!running) return;
  if (scene) playScene(scene).then(() => { say('Играет'); tick(); }, e => say(e.message, true));
  else { stable.reset(); playing = null; tick(); }
}
async function notHere() {
  try {
    const p = await api('GET', '/me/player');
    const scene = Object.keys(SCENES).find(s => uriOf(s) === p?.context?.uri);
    if (!scene || !p.item) return say('Этот трек не из моих сцен', true);
    await api('DELETE', `/playlists/${uriOf(scene).split(':')[2]}/items`, { items: [{ uri: p.item.uri }] });
    log(`✕ не сюда: ${p.item.name} (${SCENES[scene]})`);
    await api('POST', '/me/player/next');
    say('Убрал из сцены «' + SCENES[scene] + '»');
  } catch (e) { say(e.message, true); }
}
const cmd = f => () => f().then(() => setTimeout(tick, 700), e => say(e.message, true));

// ---------- экран ----------
function show() {
  const cfg = store.get('cfg'), tok = store.get('tok');
  $('closed').hidden = !!cfg; $('auth').hidden = !cfg || !!tok; $('app').hidden = !cfg || !tok;
  $('start').hidden = running; $('live').hidden = !running;
}
function readConfig() {
  // Личная ссылка: #cfg=... Часть после # на сервер не отправляется.
  const m = location.hash.match(/^#cfg=([\w-]+)$/);
  if (!m) return;
  history.replaceState(null, '', REDIRECT);
  try {
    const c = JSON.parse(atob(m[1].replace(/-/g, '+').replace(/_/g, '/')));
    const ok = /^[0-9a-f]{32}$/.test(c.id) && Object.keys(SCENES).every(s => /^spotify:playlist:\w+$/.test(c.lists?.[s]));
    if (!ok) throw 0;
    if (store.get('cfg')?.id !== c.id) store.set('tok', null);
    store.set('cfg', c);
  } catch { say('Ссылка повреждена, попроси новую', true); }
}
async function init() {
  readConfig();
  for (const [k, v] of [['', 'Авто'], ...Object.entries(SCENES)]) {
    const b = document.createElement('button');
    b.dataset.s = k; b.textContent = v; b.setAttribute('aria-pressed', String(!k)); b.onclick = () => choose(k || null);
    $('chips').append(b);
  }
  $('now').checked = !!store.get('now'); $('now').onchange = e => store.set('now', e.target.checked);
  $('login').onclick = () => login().catch(e => say(e.message, true));
  $('start').onclick = start; $('nothere').onclick = notHere;
  $('pause').onclick = cmd(async () => { const p = await api('GET', '/me/player'); await api('PUT', '/me/player/' + (p?.is_playing ? 'pause' : 'play')); });
  $('next').onclick = cmd(() => api('POST', '/me/player/next'));
  $('copy').onclick = async () => {
    const t = (store.get('log') || []).join('\n') || 'пусто';
    try { await navigator.clipboard.writeText(t); say('Журнал скопирован'); } catch { say(t); }
  };
  const q = new URLSearchParams(location.search);
  if (q.has('code') || q.has('error')) {
    const p = store.get('pkce'); history.replaceState(null, '', REDIRECT); store.set('pkce', null);
    if (q.has('code') && p && q.get('state') === p.state) {
      try { await token({ grant_type: 'authorization_code', code: q.get('code'), redirect_uri: REDIRECT, code_verifier: p.verifier }); say('Вошёл. Можно стартовать'); }
      catch (e) { say(e.message, true); }
    } else say('Вход не получился, попробуй ещё раз', true);
  }
  show();
  try { const r = await fetch('map.bin'); if (!r.ok) throw 0; map = new Uint8Array(await r.arrayBuffer()); } catch { say('Карта не загрузилась, природу не узнаю', true); }
}
init();
