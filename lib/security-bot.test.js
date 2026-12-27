'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const express = require('express');
const {
  createSecurityBot,
  THREATS,
  fingerprintFor,
  formatAlertMessage,
  BRUTE_FORCE_THRESHOLD
} = require('./security-bot');
const {
  createCsrfProtection,
  createRateLimiters,
  isSensitivePath,
  isSuspiciousPath
} = require('./security');
const dbMemory = require('../db-memory');
const { createApp } = require('../server');
const { createAuth, hashPassword, DEVELOPER_EMAIL } = require('../auth');

function uniqueTenant(prefix) {
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

function settle(ms = 40) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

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

async function login(baseUrl, email, password, extra = {}) {
  const response = await fetch(`${baseUrl}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password, ...extra })
  });
  const data = await response.json().catch(() => ({}));
  const setCookie = response.headers.get('set-cookie') || '';
  return { response, data, cookie: setCookie.split(';')[0] };
}

function cookieHeaders(cookie, extra = {}) {
  return { Cookie: cookie, ...extra };
}

function jsonHeaders(cookie, extra = {}) {
  return { 'Content-Type': 'application/json', Cookie: cookie, ...extra };
}

test('fingerprints e mensagem de alerta resumem o evento suspeito', () => {
  assert.equal(BRUTE_FORCE_THRESHOLD, 5);
  assert.ok(THREATS.length >= 10);
  assert.ok(THREATS.some(item => item.type === 'brute_force' && item.severity === 'critical'));

  assert.equal(
    fingerprintFor('brute_force', { ip: '203.0.113.9', email: 'Alvo@Example.com' }),
    'brute_force:203.0.113.9'
  );
  assert.equal(
    fingerprintFor('brute_force', { email: 'Alvo@Example.com' }),
    'brute_force:alvo@example.com'
  );
  assert.equal(
    fingerprintFor('account_locked', { ip: '203.0.113.9', email: 'Alvo@Example.com' }),
    'account_locked:203.0.113.9:alvo@example.com'
  );
  assert.equal(
    fingerprintFor('csrf_blocked', { ip: '203.0.113.9', email: 'alvo@example.com', path: '/api/cameras?x=1' }),
    'csrf_blocked:203.0.113.9:alvo@example.com:/api/cameras'
  );
  assert.equal(
    fingerprintFor('malicious_path', { ip: '203.0.113.9', path: '/wp-admin/install.php' }),
    'malicious_path:203.0.113.9:/wp-admin/install.php'
  );

  const text = formatAlertMessage({
    severity: 'critical',
    type: 'webhook_signature_invalid',
    title: 'Assinatura de webhook inválida',
    message: 'HMAC inválido',
    ip: '203.0.113.9',
    email: 'alvo@example.com',
    path: '/api/whatsapp/webhook',
    method: 'POST',
    createdAt: '2026-01-01T00:00:00.000Z'
  });
  assert.match(text, /^\[SECURITY\] CRITICAL - Assinatura de webhook inválida/);
  assert.match(text, /IP: 203\.0\.113\.9/);
  assert.match(text, /E-mail: alvo@example\.com/);
  assert.match(text, /Caminho: POST \/api\/whatsapp\/webhook/);
  assert.match(text, /Data: 2026-01-01T00:00:00\.000Z/);
});

test('força bruta agrega falhas por IP, gera alerta crítico, deduplica e emite no socket', async () => {
  const stored = [];
  const emitted = [];
  const io = {
    to(room) {
      return {
        emit(event, payload) {
          emitted.push({ room, event, payload });
        }
      };
    }
  };
  const bot = createSecurityBot({
    io,
    tenantId: 'tenant-a',
    windowMs: 60 * 1000,
    dedupeWindowMs: 60 * 1000,
    db: {
      async addSecurityAlert(alert) {
        stored.push(alert);
        return alert;
      },
      async listSecurityAlerts() {
        return stored;
      }
    }
  });

  for (let index = 0; index < BRUTE_FORCE_THRESHOLD - 1; index += 1) {
    assert.equal(await bot.observe('login_failed', { ip: '198.51.100.7', email: 'alvo@example.com' }), null);
  }
  assert.equal(stored.length, 0);

  const alert = await bot.observe('login_failed', { ip: '198.51.100.7', email: 'alvo@example.com' });
  assert.ok(alert);
  assert.equal(alert.type, 'brute_force');
  assert.equal(alert.severity, 'critical');
  assert.equal(alert.fingerprint, 'brute_force:198.51.100.7');
  assert.equal(alert.metadata.failures, 5);
  assert.equal(stored.length, 1);
  assert.equal(emitted.length, 1);
  assert.equal(emitted[0].room, 'tenant:tenant-a');
  assert.equal(emitted[0].event, 'security:alert');
  assert.equal(emitted[0].payload.id, alert.id);

  const duplicate = await bot.observe('login_failed', { ip: '198.51.100.7', email: 'alvo@example.com' });
  assert.equal(duplicate, null);
  assert.equal(stored.length, 1);
  assert.equal(emitted.length, 1);

  // Eventos desconhecidos ou de sucesso não geram alerta.
  assert.equal(await bot.observe('login_success', { ip: '198.51.100.7' }), null);
  assert.equal(await bot.observe('evento_inexistente', { ip: '198.51.100.7' }), null);
  assert.equal(stored.length, 1);
});

test('alertas persistem no banco em memória com isolamento por tenant e confirmação', async () => {
  const tenantA = uniqueTenant('sec-persist-a');
  const tenantB = uniqueTenant('sec-persist-b');
  const bot = createSecurityBot({ db: dbMemory, tenantId: tenantA });

  const first = await bot.reportThreat('malicious_path', {
    tenantId: tenantA,
    ip: '203.0.113.20',
    method: 'GET',
    path: '/wp-admin/install.php',
    userAgent: 'scanner/1.0'
  });
  assert.ok(first.id);
  const second = await bot.reportThreat('rate_limited', {
    tenantId: tenantA,
    ip: '203.0.113.20',
    method: 'GET',
    path: '/api/cameras'
  });
  assert.ok(second.id);
  const otherTenant = await bot.reportThreat('csrf_blocked', {
    tenantId: tenantB,
    ip: '203.0.113.20',
    method: 'POST',
    path: '/api/cameras'
  });
  assert.ok(otherTenant.id);

  const openA = await bot.listAlerts({ tenantId: tenantA, status: 'open' });
  assert.equal(openA.length, 2);
  assert.equal(openA.every(alert => alert.acked === false && alert.tenantId === tenantA), true);
  assert.equal((await bot.listAlerts({ tenantId: tenantB })).length, 1);
  assert.equal((await bot.listAlerts({ tenantId: tenantB }))[0].type, 'csrf_blocked');

  // Não é possível confirmar alerta de outro tenant.
  assert.equal(await bot.ackAlert(first.id, { tenantId: tenantB, userId: 'dev-outro' }), null);

  const acked = await bot.ackAlert(first.id, { tenantId: tenantA, userId: 'dev-1' });
  assert.equal(acked.acked, true);
  assert.equal(acked.ackedBy, 'dev-1');
  assert.ok(acked.ackedAt);
  assert.equal((await bot.listAlerts({ tenantId: tenantA, status: 'open' })).length, 1);
  assert.equal((await bot.listAlerts({ tenantId: tenantA, status: 'acked' })).length, 1);
  assert.equal(await bot.ackAlert('nao-existe', { tenantId: tenantA }), null);

  const count = await bot.ackAll({ tenantId: tenantA, userId: 'dev-1' });
  assert.equal(count, 1);
  assert.equal((await bot.listAlerts({ tenantId: tenantA, status: 'open' })).length, 0);

  const status = await bot.getStatus({ tenantId: tenantA });
  assert.equal(status.ok, true);
  assert.equal(status.tenantId, tenantA);
  assert.equal(status.openAlerts, 0);
  assert.equal(status.criticalOpen, 0);
  assert.equal(status.totalAlerts, 2);
  assert.equal(status.ackedAlerts, 2);
  assert.equal(status.channels.dashboard, true);
  assert.equal(status.threats.length, THREATS.length);
  assert.equal(status.running, Boolean(process.env.VERCEL || status.schedulerActive));
});

test('sem tabela de alertas usa fallback em memória e avisa por webhook e WhatsApp', async () => {
  const previousFetch = global.fetch;
  const webhooks = [];
  const whatsapps = [];
  global.fetch = async (url, options) => {
    webhooks.push({ url, body: JSON.parse(options.body) });
    return { ok: true, status: 200 };
  };
  try {
    const bot = createSecurityBot({
      tenantId: 'fallback',
      webhookUrl: 'https://hooks.example.test/security',
      whatsappTo: '5511999999999',
      sendWhatsapp: async (to, text) => { whatsapps.push({ to, text }); },
      db: { async getCameras() { return []; } }
    });

    const alert = await bot.observe('webhook_signature_invalid', {
      tenantId: 'fallback',
      ip: '192.0.2.55',
      method: 'POST',
      path: '/api/whatsapp/webhook'
    });
    assert.ok(alert);
    assert.equal(alert.type, 'webhook_signature_invalid');
    assert.equal(alert.severity, 'critical');

    await settle(30);
    assert.equal(webhooks.length, 1);
    assert.equal(webhooks[0].url, 'https://hooks.example.test/security');
    assert.equal(webhooks[0].body.event, 'security.alert');
    assert.equal(webhooks[0].body.alert.id, alert.id);
    assert.equal(whatsapps.length, 1);
    assert.equal(whatsapps[0].to, '5511999999999');
    assert.match(whatsapps[0].text, /\[SECURITY\] CRITICAL/);
    assert.match(whatsapps[0].text, /Caminho: POST \/api\/whatsapp\/webhook/);

    const status = await bot.getStatus({ tenantId: 'fallback' });
    assert.equal(status.channels.webhook, true);
    assert.equal(status.channels.whatsapp, true);
    assert.equal(status.openAlerts, 1);

    const listed = await bot.listAlerts({ tenantId: 'fallback', status: 'open' });
    assert.equal(listed.length, 1);
    assert.equal(listed[0].id, alert.id);
    const acked = await bot.ackAlert(alert.id, { tenantId: 'fallback', userId: 'dev' });
    assert.equal(acked.acked, true);
    assert.equal(acked.ackedBy, 'dev');
    assert.equal((await bot.listAlerts({ tenantId: 'fallback', status: 'open' })).length, 0);

    const second = await bot.reportThreat('malicious_path', {
      tenantId: 'fallback',
      ip: '192.0.2.55',
      path: '/.env'
    });
    assert.ok(second.id);
    assert.equal(await bot.ackAll({ tenantId: 'fallback', userId: 'dev' }), 1);
    assert.equal((await bot.listAlerts({ tenantId: 'fallback' })).every(item => item.acked), true);
  } finally {
    global.fetch = previousFetch;
  }
});

test('varredura analisa auth_events recentes, agrega falhas, aplica throttle e ignora antigos', async () => {
  const tenantId = uniqueTenant('sec-scan');
  const recent = new Date(Date.now() - 60 * 1000).toISOString();
  const old = new Date(Date.now() - 40 * 60 * 1000).toISOString();

  for (let index = 0; index < 5; index += 1) {
    await dbMemory.addAuthEvent({
      event: 'login_failed',
      email: 'vitima@example.com',
      ip: '203.0.113.77',
      createdAt: recent
    }, tenantId);
  }
  await dbMemory.addAuthEvent({
    event: 'login_failed',
    email: 'antigo@example.com',
    ip: '203.0.113.88',
    createdAt: old
  }, tenantId);
  await dbMemory.addAuthEvent({
    event: 'csrf_blocked',
    email: 'vitima@example.com',
    ip: '203.0.113.77',
    createdAt: recent
  }, tenantId);
  await dbMemory.addAuthEvent({
    event: 'rate_limited',
    ip: '203.0.113.99',
    createdAt: old
  }, tenantId);

  const bot = createSecurityBot({ db: dbMemory, tenantId, windowMs: 15 * 60 * 1000 });
  const first = await bot.scan({ tenantId, force: true });
  assert.equal(first.throttled, undefined);
  assert.equal(first.scanned, 8);
  assert.equal(first.events, 6);
  assert.equal(first.created, 2);
  assert.ok(first.lastScanAt);

  const alerts = await bot.listAlerts({ tenantId });
  assert.equal(alerts.length, 2);
  const brute = alerts.find(alert => alert.type === 'brute_force');
  assert.ok(brute);
  assert.equal(brute.metadata.failures, 5);
  assert.equal(brute.metadata.source, 'auth_events');
  assert.ok(alerts.some(alert => alert.type === 'csrf_blocked' && alert.path === ''));

  const again = await bot.scan({ tenantId, force: true });
  assert.equal(again.created, 0);
  assert.equal((await bot.listAlerts({ tenantId })).length, 2);

  const throttled = await bot.scan({ tenantId, throttleMs: 15000 });
  assert.equal(throttled.throttled, true);
  assert.equal(throttled.created, 0);
  assert.equal(throttled.scanned, 0);
});

test('agendador só roda em processo persistente e pode ser parado', async () => {
  const previousVercel = process.env.VERCEL;
  delete process.env.VERCEL;
  const bot = createSecurityBot({
    tenantId: 'scheduler',
    scanIntervalMs: 60000,
    db: { async listAuthEvents() { return []; } }
  });
  try {
    assert.equal(bot.startScheduler(), true);
    assert.equal(bot.startScheduler(), true);
    const running = await bot.getStatus({ tenantId: 'scheduler' });
    assert.equal(running.mode, 'persistent');
    assert.equal(running.schedulerActive, true);
    assert.equal(running.running, true);
    assert.equal(running.schedulerIntervalMs, 60000);

    bot.stopScheduler();
    bot.stopScheduler();
    const stopped = await bot.getStatus({ tenantId: 'scheduler' });
    assert.equal(stopped.schedulerActive, false);
    assert.equal(stopped.running, false);

    process.env.VERCEL = '1';
    assert.equal(bot.startScheduler(), false);
    const serverless = await bot.getStatus({ tenantId: 'scheduler' });
    assert.equal(serverless.mode, 'serverless');
    assert.equal(serverless.serverless, true);
    assert.equal(serverless.running, true);
  } finally {
    bot.stopScheduler();
    if (previousVercel === undefined) delete process.env.VERCEL;
    else process.env.VERCEL = previousVercel;
  }
});

test('proteções HTTP detectam caminhos maliciosos e notificam bloqueios CSRF e rate limit', async t => {
  assert.equal(isSuspiciousPath('/wp-admin/install.php'), true);
  assert.equal(isSuspiciousPath('/wp-login.php'), true);
  assert.equal(isSuspiciousPath('/blog/xmlrpc.php'), true);
  assert.equal(isSuspiciousPath('/phpmyadmin/index.php'), true);
  assert.equal(isSuspiciousPath('/adminer.php'), true);
  assert.equal(isSuspiciousPath('/.env'), true);
  assert.equal(isSuspiciousPath('/.git/config'), true);
  assert.equal(isSuspiciousPath('/.aws/credentials'), true);
  assert.equal(isSuspiciousPath('/etc/passwd'), true);
  assert.equal(isSuspiciousPath('/../../etc/passwd'), true);
  assert.equal(isSuspiciousPath('/%2e%2e/segredo'), true);
  assert.equal(isSuspiciousPath('/index.php'), true);
  assert.equal(isSuspiciousPath('/api/cameras'), false);
  assert.equal(isSuspiciousPath('/index.html'), false);
  assert.equal(isSuspiciousPath('/api/security/status'), false);
  assert.equal(isSuspiciousPath('/'), false);
  assert.equal(isSensitivePath('/api/security'), true);
  assert.equal(isSensitivePath('/api/security/status'), true);
  assert.equal(isSensitivePath('/api/security/alerts/1/ack'), true);
  assert.equal(isSensitivePath('/api/cameras'), false);

  const blocked = [];
  const csrf = createCsrfProtection({
    excludedPaths: ['/api/whatsapp/webhook'],
    onBlocked: details => blocked.push(details)
  });
  const runCsrf = ({ method = 'POST', url = '/api/cameras', headers = {}, ip = '203.0.113.5' } = {}) => {
    let status = null;
    let body = null;
    let nextCalled = false;
    const req = { method, url, originalUrl: url, headers, ip };
    const res = {
      status(code) { status = code; return this; },
      json(payload) { body = payload; return this; }
    };
    csrf(req, res, () => { nextCalled = true; });
    return { status, body, nextCalled };
  };

  const originBlocked = runCsrf({
    headers: { host: 'painel.example', origin: 'https://evil.example', 'user-agent': 'scanner/2' }
  });
  assert.equal(originBlocked.status, 403);
  assert.equal(originBlocked.body.codigo, 'CSRF_BLOCKED');
  assert.equal(blocked.length, 1);
  assert.deepEqual(blocked[0], {
    ip: '203.0.113.5',
    method: 'POST',
    path: '/api/cameras',
    userAgent: 'scanner/2'
  });

  assert.equal(runCsrf({
    headers: { host: 'painel.example', origin: 'http://painel.example', 'x-forwarded-proto': 'https' }
  }).status, 403);
  assert.equal(blocked.length, 2);
  assert.equal(runCsrf({ method: 'GET', headers: { host: 'painel.example', origin: 'https://evil.example' } }).nextCalled, true);
  assert.equal(runCsrf({ url: '/api/whatsapp/webhook', headers: { host: 'painel.example', origin: 'https://evil.example' } }).nextCalled, true);
  assert.equal(blocked.length, 2);
  assert.equal(runCsrf({ headers: { host: 'painel.example', 'sec-fetch-site': 'cross-site' } }).status, 403);
  assert.equal(blocked.length, 3);
  assert.equal(runCsrf({ headers: { host: 'painel.example', origin: 'not-a-url' } }).status, 403);
  assert.equal(blocked.length, 4);
  assert.equal(runCsrf({ headers: { host: 'painel.example', referer: 'https://outro.example/x' } }).status, 403);
  assert.equal(blocked.length, 5);
  assert.equal(runCsrf({ headers: { host: 'painel.example', origin: 'https://painel.example' } }).nextCalled, true);
  assert.equal(blocked.length, 5);

  const rateLimited = [];
  const app = express();
  const { general } = createRateLimiters({
    windowMs: 60000,
    generalMax: 1,
    sensitiveMax: 10,
    onRateLimited: details => rateLimited.push(details)
  });
  app.use('/api', general);
  app.get('/api/ping', (req, res) => res.json({ ok: true }));
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve, reject) => {
    server.once('listening', resolve);
    server.once('error', reject);
  });
  t.after(() => new Promise(resolve => server.close(resolve)));
  const url = `http://127.0.0.1:${server.address().port}`;
  const firstPing = await fetch(`${url}/api/ping`);
  assert.equal(firstPing.status, 200);
  const secondPing = await fetch(`${url}/api/ping`);
  assert.equal(secondPing.status, 429);
  assert.equal((await secondPing.json()).codigo, 'RATE_LIMITED');
  assert.equal(rateLimited.length, 1);
  assert.equal(rateLimited[0].method, 'GET');
  assert.equal(rateLimited[0].path, '/api/ping');
  assert.ok(rateLimited[0].ip);
});

test('rotas SECURITY são exclusivas do desenvolvedor e recebem alertas dos hooks de autenticação e rede', async t => {
  const tenantId = uniqueTenant('sec-integration');
  const password = 'senha-longa-123';
  const devId = `dev-${Date.now()}`;
  const adminEmail = `admin-${Date.now()}@example.com`;
  const viewerEmail = `viewer-${Date.now()}@example.com`;
  const lateEmail = `late-${Date.now()}@example.com`;

  await dbMemory.createUser({
    id: devId, tenantId, email: DEVELOPER_EMAIL, name: 'Desenvolvedor',
    password_hash: hashPassword(password), role: 'admin'
  });
  await dbMemory.createUser({
    id: `admin-${Date.now()}`, tenantId, email: adminEmail, name: 'Admin',
    password_hash: hashPassword(password), role: 'admin'
  });
  await dbMemory.createUser({
    id: `viewer-${Date.now()}`, tenantId, email: viewerEmail, name: 'Viewer',
    password_hash: hashPassword(password), role: 'viewer'
  });
  await dbMemory.createUser({
    id: `late-${Date.now()}`, tenantId, email: lateEmail, name: 'Late',
    password_hash: hashPassword(password), role: 'admin'
  });

  const auth = createAuth({ db: dbMemory });
  const app = createApp({ db: dbMemory, wa: createNoopWa(), bots: createNoopBots(), auth, apiKey: '', tenantId });
  const server = app.listen(0);
  await new Promise(resolve => server.once('listening', resolve));
  t.after(() => new Promise(resolve => app.io.close(resolve)));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  const devLogin = await login(baseUrl, DEVELOPER_EMAIL, password);
  assert.equal(devLogin.response.status, 200);
  assert.equal(devLogin.data.user.isDeveloper, true);
  const adminLogin = await login(baseUrl, adminEmail, password);
  assert.equal(adminLogin.response.status, 200);
  assert.equal(adminLogin.data.user.isDeveloper, false);
  const viewerLogin = await login(baseUrl, viewerEmail, password);
  assert.equal(viewerLogin.response.status, 200);

  // Status inicial: apenas o desenvolvedor acessa.
  const initial = await fetch(`${baseUrl}/api/security/status`, { headers: cookieHeaders(devLogin.cookie) });
  assert.equal(initial.status, 200);
  const initialBody = await initial.json();
  assert.equal(initialBody.ok, true);
  assert.equal(initialBody.tenantId, tenantId);
  assert.equal(initialBody.openAlerts, 0);
  assert.equal(initialBody.channels.dashboard, true);
  assert.equal(initialBody.threats.length, THREATS.length);
  assert.match(initialBody.lastScanAt, /^\d{4}-\d{2}-\d{2}T/);
  assert.equal(initialBody.threats.some(item => item.type === 'malicious_path'), true);

  const devAlertsEmpty = await fetch(`${baseUrl}/api/security/alerts`, { headers: cookieHeaders(devLogin.cookie) });
  assert.equal(devAlertsEmpty.status, 200);
  assert.deepEqual(await devAlertsEmpty.json(), []);

  // Admin comum e viewer recebem 403; tentativas viram access_denied.
  const adminStatus = await fetch(`${baseUrl}/api/security/status`, { headers: cookieHeaders(adminLogin.cookie) });
  assert.equal(adminStatus.status, 403);
  assert.equal((await adminStatus.json()).codigo, 'FORBIDDEN');
  const adminAckAll = await fetch(`${baseUrl}/api/security/alerts/ack-all`, {
    method: 'POST', headers: cookieHeaders(adminLogin.cookie)
  });
  assert.equal(adminAckAll.status, 403);
  const viewerAlerts = await fetch(`${baseUrl}/api/security/alerts`, { headers: cookieHeaders(viewerLogin.cookie) });
  assert.equal(viewerAlerts.status, 403);
  const viewerScan = await fetch(`${baseUrl}/api/security/scan`, {
    method: 'POST', headers: cookieHeaders(viewerLogin.cookie)
  });
  assert.equal(viewerScan.status, 403);
  assert.equal((await viewerScan.json()).codigo, 'FORBIDDEN');

  // Sem cookie ou com cookie inválido.
  const noSession = await fetch(`${baseUrl}/api/security/status`);
  assert.equal(noSession.status, 401);
  const bogus = await fetch(`${baseUrl}/api/cameras`, { headers: { Cookie: 'sentry_session=token-invalido' } });
  assert.equal(bogus.status, 401);

  // Caminho típico de scanner e escrita cross-site bloqueada.
  const malicious = await fetch(`${baseUrl}/wp-admin/install.php?probe=1`);
  assert.equal(malicious.status, 404);
  assert.equal((await malicious.json()).codigo, 'NOT_FOUND');
  const csrf = await fetch(`${baseUrl}/api/cameras`, {
    method: 'POST',
    headers: jsonHeaders(devLogin.cookie, { Origin: 'https://evil.example' }),
    body: JSON.stringify({})
  });
  assert.equal(csrf.status, 403);
  assert.equal((await csrf.json()).codigo, 'CSRF_BLOCKED');

  // Força bruta no admin (5 falhas bloqueiam a conta) e tentativa após bloqueio.
  for (let attempt = 1; attempt <= 4; attempt += 1) {
    const wrong = await login(baseUrl, adminEmail, 'senha-errada-123');
    assert.equal(wrong.response.status, 401);
  }
  const fifth = await login(baseUrl, adminEmail, 'senha-errada-123');
  assert.equal(fifth.response.status, 423);
  assert.equal(fifth.data.codigo, 'ACCOUNT_LOCKED');
  const locked = await login(baseUrl, adminEmail, password);
  assert.equal(locked.response.status, 423);
  assert.equal(locked.data.codigo, 'ACCOUNT_LOCKED');

  // Login bem-sucedido depois de uma falha gera alerta de alto risco.
  const failOnce = await login(baseUrl, lateEmail, 'senha-errada-123');
  assert.equal(failOnce.response.status, 401);
  const recovered = await login(baseUrl, lateEmail, password);
  assert.equal(recovered.response.status, 200);

  await settle(80);

  const allAlertsResponse = await fetch(`${baseUrl}/api/security/alerts?limit=100`, {
    headers: cookieHeaders(devLogin.cookie)
  });
  assert.equal(allAlertsResponse.status, 200);
  const alerts = await allAlertsResponse.json();
  const types = new Set(alerts.map(alert => alert.type));
  for (const expected of [
    'access_denied', 'invalid_session', 'malicious_path', 'csrf_blocked',
    'brute_force', 'account_locked', 'login_blocked', 'login_after_failures'
  ]) {
    assert.equal(types.has(expected), true, `alerta esperado ausente: ${expected}`);
  }
  assert.equal(alerts.filter(alert => alert.type === 'brute_force').length, 1);
  const brute = alerts.find(alert => alert.type === 'brute_force');
  assert.equal(brute.severity, 'critical');
  const maliciousAlert = alerts.find(alert => alert.type === 'malicious_path');
  assert.equal(maliciousAlert.path, '/wp-admin/install.php');
  assert.equal(maliciousAlert.metadata.query, true);
  const invalidSession = alerts.find(alert => alert.type === 'invalid_session');
  assert.equal(invalidSession.path, '/api/cameras');
  assert.equal(alerts.every(alert => alert.acked === false), true);

  const openLimited = await fetch(`${baseUrl}/api/security/alerts?status=open&limit=3`, {
    headers: cookieHeaders(devLogin.cookie)
  });
  assert.equal(openLimited.status, 200);
  const openLimitedBody = await openLimited.json();
  assert.equal(openLimitedBody.length, 3);
  assert.equal(openLimitedBody.every(alert => alert.acked === false), true);

  // Varredura manual não duplica alertas já registrados pelos hooks.
  const scanResponse = await fetch(`${baseUrl}/api/security/scan`, {
    method: 'POST', headers: cookieHeaders(devLogin.cookie)
  });
  assert.equal(scanResponse.status, 200);
  const scanBody = await scanResponse.json();
  assert.equal(typeof scanBody.scanned, 'number');
  assert.equal(scanBody.created, 0);
  assert.ok(scanBody.lastScanAt);

  const emptyAckAll = await fetch(`${baseUrl}/api/security/alerts/ack-all`, {
    method: 'POST', headers: cookieHeaders(adminLogin.cookie)
  });
  assert.equal(emptyAckAll.status, 403);

  const firstAlert = openLimitedBody[0];
  const ackOne = await fetch(`${baseUrl}/api/security/alerts/${encodeURIComponent(firstAlert.id)}/ack`, {
    method: 'POST', headers: cookieHeaders(devLogin.cookie)
  });
  assert.equal(ackOne.status, 200);
  const ackOneBody = await ackOne.json();
  assert.equal(ackOneBody.ok, true);
  assert.equal(ackOneBody.alert.acked, true);
  assert.equal(ackOneBody.alert.ackedBy, devId);

  const ackMissing = await fetch(`${baseUrl}/api/security/alerts/nao-existe/ack`, {
    method: 'POST', headers: cookieHeaders(devLogin.cookie)
  });
  assert.equal(ackMissing.status, 404);
  assert.equal((await ackMissing.json()).codigo, 'NOT_FOUND');

  const remainingOpen = alerts.filter(alert => alert.id !== firstAlert.id).length;
  const ackAll = await fetch(`${baseUrl}/api/security/alerts/ack-all`, {
    method: 'POST', headers: cookieHeaders(devLogin.cookie)
  });
  assert.equal(ackAll.status, 200);
  const ackAllBody = await ackAll.json();
  assert.equal(ackAllBody.ok, true);
  assert.equal(ackAllBody.acked, remainingOpen);

  const openAfter = await fetch(`${baseUrl}/api/security/alerts?status=open`, {
    headers: cookieHeaders(devLogin.cookie)
  });
  assert.equal(openAfter.status, 200);
  assert.deepEqual(await openAfter.json(), []);

  const finalStatus = await fetch(`${baseUrl}/api/security/status`, { headers: cookieHeaders(devLogin.cookie) });
  assert.equal(finalStatus.status, 200);
  const finalBody = await finalStatus.json();
  assert.equal(finalBody.openAlerts, 0);
  assert.equal(finalBody.criticalOpen, 0);
  assert.equal(finalBody.totalAlerts, alerts.length);
  assert.equal(finalBody.ackedAlerts, alerts.length);
});
