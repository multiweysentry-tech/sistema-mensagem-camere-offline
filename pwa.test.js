const assert = require('node:assert/strict');
const { test } = require('node:test');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { createApp } = require('./server');
const { createAuth, hashPasswordAsync, DEVELOPER_EMAIL } = require('./auth');
const db = require('./db-memory');

const ROOT = __dirname;

function createNoopWa() {
  return {
    setIO() {},
    getStatus() { return { status: 'disconnected', qr: null, phone: null }; },
    async connect() {},
    async disconnect() {},
    async sendMessage() { return { ok: true }; },
    async sendWithOptions() { return { ok: true }; },
    async checkNumber(to) { return { phone: to, exists: true }; }
  };
}

function createNoopBots() {
  return {
    startSchedulers() {},
    getSchedulerStatus() { return 'inactive'; },
    async runBillingBot() { return { sent: 0 }; },
    async runMaintenanceBot() { return { sent: 0 }; },
    async onIncomingMessage() {}
  };
}

let seq = 0;
function unique(prefix) {
  seq += 1;
  return `${prefix}-${process.pid}-${seq}@example.com`;
}

async function startServer(t) {
  const auth = createAuth({ db });
  const app = createApp({ db, wa: createNoopWa(), bots: createNoopBots(), auth, apiKey: '' });
  const server = app.listen(0);
  await new Promise(resolve => server.once('listening', resolve));
  t.after(() => new Promise(resolve => closeServer(app, server, resolve)));
  return `http://127.0.0.1:${server.address().port}`;
}

function closeServer(app, server, resolve) {
  if (app && app.io && typeof app.io.close === 'function') {
    app.io.close(() => server.close(() => resolve()));
    return;
  }
  server.close(() => resolve());
}

function jsonHeaders(cookie) {
  const headers = { 'Content-Type': 'application/json' };
  if (cookie) headers.Cookie = cookie;
  return headers;
}

async function createAccount({ email, password = 'senha-longa-123', role = 'viewer' }) {
  const id = `pwa-user-${Math.random().toString(36).slice(2)}`;
  await db.createUser({
    id,
    tenantId: 'default',
    email,
    name: email.split('@')[0],
    password_hash: await hashPasswordAsync(password),
    role
  });
  return id;
}

async function login(baseUrl, email, password) {
  const response = await fetch(`${baseUrl}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password })
  });
  const data = await response.json().catch(() => ({}));
  return { response, data, cookie: String(response.headers.get('set-cookie') || '').split(';')[0] };
}

function pngSize(file) {
  const bytes = fs.readFileSync(file);
  assert.equal(bytes.subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
  return { width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) };
}

test('arquivos PWA: manifest, service worker e icones validos', () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, 'manifest.webmanifest'), 'utf8'));
  assert.equal(manifest.start_url, '/');
  assert.equal(manifest.scope, '/');
  assert.equal(manifest.display, 'standalone');
  assert.equal(manifest.short_name, 'OFF ZERO');
  assert.match(manifest.name, /OFF ZERO/);
  assert.equal(manifest.theme_color, '#0f5c57');

  const icons = Object.fromEntries(manifest.icons.map(icon => [icon.src, icon]));
  assert.equal(icons['/pwa/icon-192.png'].sizes, '192x192');
  assert.equal(icons['/pwa/icon-512.png'].sizes, '512x512');
  assert.equal(icons['/pwa/icon-maskable-512.png'].purpose, 'maskable');
  assert.deepEqual(pngSize(path.join(ROOT, 'pwa', 'icon-192.png')), { width: 192, height: 192 });
  assert.deepEqual(pngSize(path.join(ROOT, 'pwa', 'icon-512.png')), { width: 512, height: 512 });
  assert.deepEqual(pngSize(path.join(ROOT, 'pwa', 'icon-maskable-512.png')), { width: 512, height: 512 });

  const sw = fs.readFileSync(path.join(ROOT, 'sw.js'), 'utf8');
  assert.doesNotThrow(() => new vm.Script(sw), 'sw.js contem erro de sintaxe');
  assert.match(sw, /self\.addEventListener\('install'/);
  assert.match(sw, /self\.addEventListener\('activate'/);
  assert.match(sw, /self\.addEventListener\('fetch'/);
  assert.match(sw, /url\.pathname\.startsWith\('\/api\/'\)/);
  assert.doesNotMatch(sw, /cache\.put\([^)]*\/api\//);
  assert.doesNotMatch(sw, /localStorage|sessionStorage/);

  const vercel = JSON.parse(fs.readFileSync(path.join(ROOT, 'vercel.json'), 'utf8'));
  const includeFiles = vercel.functions['api/index.js'].includeFiles;
  for (const expected of ['manifest.webmanifest', 'sw.js', 'pwa/**']) {
    assert.ok(includeFiles.includes(expected), `vercel.json deve incluir ${expected}`);
  }
});

test('banco, autenticacao e interface expõem autorizacao PWA', () => {
  const dbSource = fs.readFileSync(path.join(ROOT, 'db.js'), 'utf8');
  assert.match(dbSource, /pwa_allowed INTEGER NOT NULL DEFAULT 0/);
  assert.match(dbSource, /\['pwa_allowed', 'INTEGER NOT NULL DEFAULT 0'\]/);
  assert.match(dbSource, /SELECT id,tenant_id,email,name,role,created_at,last_login_at,locked_until,totp_enabled,must_change_password,allowed_tabs,pwa_allowed FROM users/);
  assert.match(dbSource, /'must_change_password', 'allowed_tabs', 'pwa_allowed'/);

  const html = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');
  assert.match(html, /<link rel="manifest" href="\/manifest\.webmanifest">/);
  assert.match(html, /<meta name="theme-color" content="#0f5c57">/);
  assert.match(html, /<meta name="apple-mobile-web-app-capable" content="yes">/);
  assert.match(html, /<link rel="apple-touch-icon" href="\/pwa\/icon-180\.png">/);
  assert.match(html, /<button class="themebtn" id="install-app" style="display:none" onclick="installPwa\(\)">Baixar app<\/button>/);
  assert.match(html, /const canInstallPwa=\(\)=>Boolean\(currentUser&&\(currentUser\.pwaAllowed\|\|isDeveloper\(\)\)\)/);
  assert.match(html, /function pwaEligible\(\)/);
  assert.match(html, /function syncPwaAccess\(\)/);
  assert.match(html, /syncPwaAccess\(\);\s*\n\s*if\(authRequired\)/);
  assert.match(html, /async function installPwa\(\)/);
  assert.match(html, /await apiRequest\("\/api\/pwa\/install"\)/);
  // O link do manifest precisa enviar cookies; sem isso o Chrome recebe 401
  // no manifest (a requisicao nativa do manifest e sem credenciais) e o PWA
  // nunca fica instalavel / beforeinstallprompt nunca dispara.
  assert.match(html, /link\.crossOrigin="use-credentials"/);
  const installStart = html.indexOf('async function installPwa()');
  const installEnd = html.indexOf('async function loadFromApi()', installStart);
  assert.ok(installStart >= 0 && installEnd > installStart);
  const installSource = html.slice(installStart, installEnd);
  // prompt() precisa acontecer antes de qualquer await para preservar o gesto do usuario.
  const promptPos = installSource.indexOf('promptEvent.prompt()');
  const apiAwaitPos = installSource.indexOf('await apiRequest("/api/pwa/install")');
  assert.ok(promptPos >= 0 && apiAwaitPos >= 0);
  assert.ok(promptPos < apiAwaitPos, 'promptEvent.prompt() deve preceder o await da API');
  assert.match(html, /navigator\.serviceWorker\.register\("\/sw\.js",\{scope:"\/"\}\)/);
  assert.match(html, /window\.addEventListener\("beforeinstallprompt"/);
  assert.match(html, /window\.addEventListener\("appinstalled"/);
  assert.match(html, /id="pwa-help"/);
  assert.match(html, /data-user-action="toggle-pwa"/);
  assert.match(html, /\/api\/auth\/users\/\$\{encodeURIComponent\(id\)\}\/pwa/);
  assert.match(html, /pwa_access_updated:"Acesso ao app PWA atualizado"/);
  assert.match(html, /Aplicativo PWA/);
  assert.doesNotMatch(html, /localStorage|sessionStorage/);
});

test('somente desenvolvedor autoriza e revoga o download do app PWA', async t => {
  const devPassword = 'DevPwaSenhaForte2026!';
  const devEmail = DEVELOPER_EMAIL;
  if (!(await db.getUserByEmail(devEmail))) {
    await createAccount({ email: devEmail, password: devPassword, role: 'admin' });
  }
  const adminEmail = unique('pwa-admin');
  const targetEmail = unique('pwa-target');
  await createAccount({ email: adminEmail, password: 'senha-longa-123', role: 'admin' });
  const targetId = await createAccount({ email: targetEmail, password: 'senha-longa-123', role: 'viewer' });
  const baseUrl = await startServer(t);

  const devLogin = await login(baseUrl, devEmail, devPassword);
  assert.equal(devLogin.response.status, 200);
  assert.equal(devLogin.data.user.isDeveloper, true);
  assert.equal(devLogin.data.user.pwaAllowed, true);

  const adminLogin = await login(baseUrl, adminEmail, 'senha-longa-123');
  assert.equal(adminLogin.response.status, 200);
  assert.equal(adminLogin.data.user.pwaAllowed, false);

  const targetLogin = await login(baseUrl, targetEmail, 'senha-longa-123');
  assert.equal(targetLogin.response.status, 200);
  assert.equal(targetLogin.data.user.pwaAllowed, false);

  // Sem sessao, os recursos de instalacao nem sao entregues.
  for (const route of ['/manifest.webmanifest', '/sw.js', '/api/pwa/install']) {
    const anonymous = await fetch(`${baseUrl}${route}`);
    assert.equal(anonymous.status, 401, `${route} sem sessao deve retornar 401`);
  }
  const icon = await fetch(`${baseUrl}/pwa/icon-192.png`);
  assert.equal(icon.status, 200);
  assert.equal(icon.headers.get('content-type'), 'image/png');

  // Usuario nao autorizado nao consegue baixar manifest, service worker nem instalar.
  for (const route of ['/manifest.webmanifest', '/sw.js', '/api/pwa/install']) {
    const denied = await fetch(`${baseUrl}${route}`, { headers: { Cookie: targetLogin.cookie } });
    assert.equal(denied.status, 403, `${route} sem autorizacao deve retornar 403`);
    assert.equal((await denied.json()).codigo, 'PWA_NOT_AUTHORIZED');
  }

  // Outro administrador, mesmo sendo admin, nao pode autorizar.
  const forbidden = await fetch(`${baseUrl}/api/auth/users/${targetId}/pwa`, {
    method: 'PUT',
    headers: jsonHeaders(adminLogin.cookie),
    body: JSON.stringify({ allowed: true })
  });
  assert.equal(forbidden.status, 403);
  assert.equal((await forbidden.json()).codigo, 'FORBIDDEN');

  // Corpo invalido e rejeitado.
  const invalid = await fetch(`${baseUrl}/api/auth/users/${targetId}/pwa`, {
    method: 'PUT',
    headers: jsonHeaders(devLogin.cookie),
    body: JSON.stringify({ allowed: 'sim' })
  });
  assert.equal(invalid.status, 400);
  assert.equal((await invalid.json()).codigo, 'VALIDATION_ERROR');

  // Desenvolvedor autoriza o usuario.
  const granted = await fetch(`${baseUrl}/api/auth/users/${targetId}/pwa`, {
    method: 'PUT',
    headers: jsonHeaders(devLogin.cookie),
    body: JSON.stringify({ allowed: true })
  });
  assert.equal(granted.status, 200);
  assert.equal((await granted.json()).user.pwaAllowed, true);

  const meAfterGrant = await fetch(`${baseUrl}/api/auth/me`, { headers: { Cookie: targetLogin.cookie } });
  assert.equal(meAfterGrant.status, 200);
  assert.equal((await meAfterGrant.json()).user.pwaAllowed, true);

  const relogin = await login(baseUrl, targetEmail, 'senha-longa-123');
  assert.equal(relogin.data.user.pwaAllowed, true);

  const installOk = await fetch(`${baseUrl}/api/pwa/install`, { headers: { Cookie: targetLogin.cookie } });
  assert.equal(installOk.status, 200);
  const installData = await installOk.json();
  assert.equal(installData.allowed, true);
  assert.equal(installData.app.manifest, '/manifest.webmanifest');
  assert.equal(installData.app.serviceWorker, '/sw.js');

  const manifestOk = await fetch(`${baseUrl}/manifest.webmanifest`, { headers: { Cookie: targetLogin.cookie } });
  assert.equal(manifestOk.status, 200);
  assert.match(manifestOk.headers.get('content-type'), /application\/manifest\+json/);
  assert.equal((await manifestOk.json()).display, 'standalone');

  const swOk = await fetch(`${baseUrl}/sw.js`, { headers: { Cookie: targetLogin.cookie } });
  assert.equal(swOk.status, 200);
  assert.match(swOk.headers.get('content-type'), /javascript/);
  assert.equal(swOk.headers.get('service-worker-allowed'), '/');

  const listed = await (await fetch(`${baseUrl}/api/auth/users`, { headers: { Cookie: devLogin.cookie } })).json();
  assert.equal(listed.find(user => user.email === targetEmail).pwaAllowed, true);

  // Revogacao remove o acesso imediatamente, inclusive na sessao ja aberta.
  const revoked = await fetch(`${baseUrl}/api/auth/users/${targetId}/pwa`, {
    method: 'PUT',
    headers: jsonHeaders(devLogin.cookie),
    body: JSON.stringify({ allowed: false })
  });
  assert.equal(revoked.status, 200);
  assert.equal((await revoked.json()).user.pwaAllowed, false);

  const meAfterRevoke = await fetch(`${baseUrl}/api/auth/me`, { headers: { Cookie: targetLogin.cookie } });
  assert.equal((await meAfterRevoke.json()).user.pwaAllowed, false);
  for (const route of ['/manifest.webmanifest', '/sw.js', '/api/pwa/install']) {
    const denied = await fetch(`${baseUrl}${route}`, { headers: { Cookie: targetLogin.cookie } });
    assert.equal(denied.status, 403, `${route} deve voltar a negar apos revogacao`);
  }

  // O desenvolvedor sempre mantem o proprio acesso ao aplicativo.
  const devUser = await db.getUserByEmail(devEmail);
  const revokeDev = await fetch(`${baseUrl}/api/auth/users/${devUser.id}/pwa`, {
    method: 'PUT',
    headers: jsonHeaders(devLogin.cookie),
    body: JSON.stringify({ allowed: false })
  });
  assert.equal(revokeDev.status, 400);

  const audit = await (await fetch(`${baseUrl}/api/auth/audit?limit=100`, { headers: { Cookie: devLogin.cookie } })).json();
  assert.ok(audit.some(event => event.event === 'pwa_access_updated' && event.email === targetEmail));
});
