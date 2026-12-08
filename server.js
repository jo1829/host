// CS2 Mode Panel – startet/konfiguriert den CS2-Server über die Pterodactyl Client API
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PORT = Number(process.env.PORT) || 8080;
const PTERO_URL = (process.env.PTERO_URL || '').replace(/\/+$/, '');
const PTERO_KEY = process.env.PTERO_KEY || '';
const PANEL_USER = process.env.PANEL_USER || 'admin';
const PANEL_PASSWORD = process.env.PANEL_PASSWORD || '';
const config = JSON.parse(fs.readFileSync(process.env.MODES_FILE || path.join(__dirname, 'modes.json'), 'utf8'));
const INDEX = path.join(__dirname, 'public', 'index.html');

const serverOf = m => m.server || config.defaultServer;
const sleep = ms => new Promise(r => setTimeout(r, ms));

// Baut die Konsolenbefehle aus geprüften Einstellungen. Wirft bei ungültigen Werten.
// Nur Werte aus modes.json landen in Befehlen – nichts Freies vom Browser (Command-Injection).
function buildPlan(modeId, values = {}) {
  const mode = config.modes.find(m => m.id === modeId);
  if (!mode) throw new Error('Unbekannter Modus');
  let map;
  const post = [];
  for (const s of mode.settings) {
    const raw = values[s.key] ?? s.default;
    let v;
    if (s.type === 'select') {
      const opt = s.options.find(o => o.value === String(raw));
      if (!opt) throw new Error(`Ungültiger Wert für ${s.label}`);
      v = opt.value;
    } else if (s.type === 'number') {
      v = Number(raw);
      if (!Number.isInteger(v) || v < s.min || v > s.max) throw new Error(`${s.label}: ${s.min}–${s.max}`);
    } else if (s.type === 'toggle') {
      if (typeof raw !== 'boolean') throw new Error(`${s.label}: an/aus erwartet`);
      v = raw ? (s.on ?? '1') : (s.off ?? '0');
    } else throw new Error(`Unbekannter Typ ${s.type}`);
    if (s.key === 'map') map = v;
    else if (s.cmd) post.push(s.cmd.replace('{v}', v));
  }
  if (!map) throw new Error('Modus hat keine Map');
  const pre = [...(mode.preCommands || []), `game_type ${mode.gameType}`, `game_mode ${mode.gameMode}`,
    map.startsWith('ws:') ? `host_workshop_map ${map.slice(3)}` : `changelevel ${map}`];
  return { mode, server: serverOf(mode), pre, post: [...post, ...(mode.commands || [])] };
}

async function ptero(serverId, p, method = 'GET', body) {
  const r = await fetch(`${PTERO_URL}/api/client/servers/${serverId}${p}`, {
    method,
    headers: { Authorization: `Bearer ${PTERO_KEY}`, Accept: 'application/json', 'Content-Type': 'application/json' },
    body: body && JSON.stringify(body),
  });
  if (!r.ok) throw new Error(`Pterodactyl ${method} ${p}: HTTP ${r.status}`);
  return r.status === 204 ? null : r.json();
}
const getState = async id => (await ptero(id, '/resources')).attributes.current_state;
const power = (id, signal) => ptero(id, '/power', 'POST', { signal });
const command = (id, cmd) => ptero(id, '/command', 'POST', { command: cmd });

let job = null; // { mode, running, log: [], error }
const log = msg => { job.log.push(`${new Date().toLocaleTimeString('de-DE')}  ${msg}`); };

async function runLaunch(plan) {
  const id = plan.server;
  if (config.stopOtherServers) {
    for (const other of new Set(config.modes.map(serverOf))) {
      if (other !== id && (await getState(other)) !== 'offline') { log(`Stoppe anderen Server ${other}`); await power(other, 'stop'); }
    }
  }
  let state = await getState(id);
  if (state === 'offline' || state === 'stopping') {
    if (state === 'stopping') { log('Server stoppt gerade, warte…'); await waitFor(id, 'offline', 60); }
    log('Starte Server…');
    await power(id, 'start');
    state = 'starting';
  }
  if (state !== 'running') {
    await waitFor(id, 'running', 300);
    log(`Server läuft, warte ${config.bootDelaySeconds}s bis CS2 bereit ist`);
    await sleep(config.bootDelaySeconds * 1000);
  }
  for (const c of plan.pre) { log(`> ${c}`); await command(id, c); }
  log(`Map lädt, warte ${config.mapLoadSeconds}s`);
  await sleep(config.mapLoadSeconds * 1000);
  for (const c of plan.post) { log(`> ${c}`); await command(id, c); }
  log(`Fertig: ${plan.mode.name} läuft ✔`);
}

async function waitFor(id, want, seconds) {
  for (let t = 0; t < seconds; t += 3) {
    if ((await getState(id)) === want) return;
    await sleep(3000);
  }
  throw new Error(`Timeout: Server nicht "${want}" nach ${seconds}s`);
}

function authorized(req) {
  const [scheme, b64] = (req.headers.authorization || '').split(' ');
  if (scheme !== 'Basic' || !b64) return false;
  const h = s => crypto.createHash('sha256').update(s).digest();
  return crypto.timingSafeEqual(h(Buffer.from(b64, 'base64').toString()), h(`${PANEL_USER}:${PANEL_PASSWORD}`));
}

function readJson(req) {
  return new Promise((resolve, reject) => {
    let data = '';
    req.on('data', c => { data += c; if (data.length > 10000) { reject(new Error('Body zu groß')); req.destroy(); } });
    req.on('end', () => { try { resolve(JSON.parse(data || '{}')); } catch { reject(new Error('Ungültiges JSON')); } });
  });
}

const send = (res, code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(obj)); };

async function handle(req, res) {
  if (!authorized(req)) {
    res.writeHead(401, { 'WWW-Authenticate': 'Basic realm="CS2 Panel"' });
    return res.end('Login nötig');
  }
  const url = new URL(req.url, 'http://x');
  // POST nur mit JSON-Header: blockt Cross-Site-Formulare (CSRF), die das Basic-Auth mitschicken würden
  if (req.method === 'POST' && !(req.headers['content-type'] || '').startsWith('application/json')) return send(res, 415, { error: 'JSON erwartet' });

  if (req.method === 'GET' && url.pathname === '/') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    return fs.createReadStream(INDEX).pipe(res);
  }
  if (req.method === 'GET' && url.pathname === '/api/modes') {
    return send(res, 200, { connect: config.connect, modes: config.modes.map(({ preCommands, commands, ...m }) => ({ ...m, server: serverOf(m) })) });
  }
  if (req.method === 'GET' && url.pathname === '/api/status') {
    const states = {};
    for (const id of new Set(config.modes.map(serverOf))) {
      states[id] = await getState(id).catch(() => 'unbekannt');
    }
    return send(res, 200, { states, job });
  }
  if (req.method === 'POST' && url.pathname === '/api/launch') {
    if (job?.running) return send(res, 409, { error: 'Es läuft schon ein Start' });
    const body = await readJson(req);
    let plan;
    try { plan = buildPlan(body.mode, body.values); } catch (e) { return send(res, 400, { error: e.message }); }
    job = { mode: plan.mode.id, running: true, log: [], error: null };
    runLaunch(plan).catch(e => { job.error = e.message; log(`Fehler: ${e.message}`); }).finally(() => { job.running = false; });
    return send(res, 202, { ok: true });
  }
  if (req.method === 'POST' && url.pathname === '/api/stop') {
    if (job?.running) return send(res, 409, { error: 'Es läuft gerade ein Start' });
    const body = await readJson(req);
    const mode = config.modes.find(m => m.id === body.mode);
    if (!mode) return send(res, 400, { error: 'Unbekannter Modus' });
    await power(serverOf(mode), 'stop');
    return send(res, 200, { ok: true });
  }
  send(res, 404, { error: 'Nicht gefunden' });
}

if (require.main === module) {
  if (!PANEL_PASSWORD || !PTERO_URL || !PTERO_KEY) {
    console.error('PANEL_PASSWORD, PTERO_URL und PTERO_KEY müssen gesetzt sein.');
    process.exit(1);
  }
  http.createServer((req, res) => handle(req, res).catch(e => send(res, 500, { error: e.message })))
    .listen(PORT, () => console.log(`CS2 Mode Panel auf Port ${PORT}`));
}

module.exports = { buildPlan };
