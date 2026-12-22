const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const path = require('node:path');
const express = require('express');
const { test } = require('node:test');
const { createApp } = require('./server');
const { createAuth, hashPasswordAsync } = require('./auth');
const csp = require('./lib/csp');
const { createRateLimiters, isSensitivePath } = require('./lib/security');
const pdf = require('./lib/pdf-import');
const noc = require('./lib/noc-import');
const { saveNocFile, MAX_CSV_BYTES } = require('./lib/noc-storage');
const {
  payloadSeguro,
  registrarMensagem,
  registrarStatus,
  emitToTenant
} = require('./lib/webhook');
const metaWebhook = require('./lib/meta-webhook');

const logger = { info() {}, warn() {}, error() {} };

function createMemoryDb(initialCameras = []) {
  const cameras = structuredClone(initialCameras);
  const logs = [];
  const templates = new Map();
  const consent = new Map();
  const blocklist = new Map();
  const deliveries = new Map();
  const config = {
    auto_mode: 'true',
    max_attempts: '3',
    billing_hour: '9',
    maintenance_hour: '17',
    business_hours_start: '8',
    business_hours_end: '18'
  };
  return {
    cameras,
    logs,
    templates,
    consent,
    blocklist,
    sentMessages: [],
    async getCameras() { return structuredClone(cameras); },
    async upsertCamera(camera) {
      const index = cameras.findIndex(item => String(item.id) === String(camera.id));
      if (index < 0) cameras.push(structuredClone(camera));
      else cameras[index] = { ...cameras[index], ...structuredClone(camera) };
    },
    async updateCamera(id, fields) {
      const camera = cameras.find(item => String(item.id) === String(id));
      if (!camera) throw new Error('not found');
      Object.assign(camera, structuredClone(fields));
    },
    async updateCamerasBulk(ids, fields) {
      let count = 0;
      for (const id of ids) {
        const camera = cameras.find(item => String(item.id) === String(id));
        if (!camera) continue;
        Object.assign(camera, structuredClone(fields));
        count++;
      }
      return count;
    },
    async deleteCamera(id) {
      const index = cameras.findIndex(item => String(item.id) === String(id));
      if (index >= 0) cameras.splice(index, 1);
    },
    async addLog(entry) { logs.unshift(structuredClone(entry)); },
    async getLog() { return structuredClone(logs); },
    async isBlocked(phone) { return blocklist.has(phone); },
    async hasConsent(phone) { return consent.get(phone) === true; },
    async getConsents() {
      return [...consent.entries()].map(([phone, opted_in]) => ({ phone, opted_in }));
    },
    async setConsent(phone, optedIn) { consent.set(phone, optedIn); },
    async ensureConsent(phone) {
      if (consent.has(phone) || blocklist.has(phone)) return false;
      consent.set(phone, true);
      return true;
    },
    async block(phone, reason) { blocklist.set(phone, reason); },
    async unblock(phone) { blocklist.delete(phone); },
    async getTemplates() { return [...templates.values()]; },
    async getTemplate(id) { return templates.get(id) || null; },
    async upsertTemplate(template) { templates.set(template.id, { ...template }); },
    async deleteTemplate(id) { templates.delete(id); },
    renderTemplate(body, vars) {
      return Object.entries(vars).reduce((text, [key, value]) => text.split(`{${key}}`).join(String(value)), body);
    },
    async getBotConfig() { return { ...config }; },
    async setBotConfig(key, value) { config[key] = value; },
    async getReports() {
      const counts = {};
      for (const camera of cameras) counts[camera.status] = (counts[camera.status] || 0) + 1;
      return { counts, total: cameras.length };
    },
    async registerDelivery(entry, tenantId) {
      deliveries.set(entry.id, { ...entry, tenantId });
    },
    async getDeliveries(ids) {
      if (!ids.length) return [...deliveries.values()];
      return ids.map(id => deliveries.get(id)).filter(Boolean);
    },
    async updateDeliveryStatus(id, status, motivo, tenantId) {
      const current = deliveries.get(id);
      if (current) Object.assign(current, { status, motivo, tenantId });
    },
    async findDeliveryByExternalId() { return null; }
  };
}

function createTestWa(db) {
  let connected = false;
  return {
    sent: db.sentMessages,
    setIO() {},
    getStatus() { return { status: connected ? 'open' : 'disconnected', phone: connected ? '5511999990003' : null }; },
    async connect() { connected = true; },
    async disconnect() { connected = false; },
    async sendMessage(to, text) {
      if (!connected) throw new Error('WhatsApp nao conectado');
      db.sentMessages.push({ to, text });
      return { ok: true, id: `out_${db.sentMessages.length}` };
    },
    async sendButtons(to, text, buttons) {
      if (!connected) throw new Error('WhatsApp nao conectado');
      db.sentMessages.push({ to, text, buttons });
      return { ok: true, id: `out_${db.sentMessages.length}` };
    },
    async sendWithOptions(to, text, buttons) {
      return this.sendButtons(to, text, buttons);
    },
    async checkNumber(to) {
      return { phone: String(to).replace(/\D/g, ''), exists: true };
    }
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

async function startServer(t, { db = createMemoryDb(), auth = null } = {}) {
  const wa = createTestWa(db);
  const bots = createNoopBots();
  const app = createApp({ db, wa, bots, auth, apiKey: '' });
  const server = app.listen(0);
  await new Promise(resolve => server.once('listening', resolve));
  t.after(() => new Promise(resolve => app.io.close(resolve)));
  return { baseUrl: `http://127.0.0.1:${server.address().port}`, db, wa, bots, app };
}

async function jsonRequest(baseUrl, route, { method = 'GET', body, headers = {} } = {}) {
  const options = { method, headers: { ...headers } };
  if (body !== undefined) {
    options.headers['Content-Type'] = 'application/json';
    options.body = JSON.stringify(body);
  }
  const response = await fetch(`${baseUrl}${route}`, options);
  const text = await response.text();
  let parsed = null;
  try { parsed = text ? JSON.parse(text) : null; } catch { parsed = text; }
  return { response, body: parsed };
}

const baseCamera = {
  id: 'CAM-HARD-1',
  camera_nome: 'CAM-HARD-1',
  local: 'Unidade central',
  responsavel_nome: 'Equipe central',
  responsavel_telefone: '5511999990003',
  email: 'central@example.com',
  status: 'Pendente',
  tentativas: 0,
  ultima_cobranca: '',
  data_resolucao: '',
  observacoes: ''
};

// ---------------- CSP ----------------

test('CSP: utilitarios normalizam HTML, geram hashes e nonce unico', () => {
  assert.equal(csp.normalizeHtml('a\r\nb\rc'), 'a\nb\nc');
  const html = '<script>console.log(1)</script><script src="/x.js"></script><script>alert(2)</script>';
  const hashes = csp.inlineScriptHashes(html);
  const expected1 = `'sha256-${crypto.createHash('sha256').update('console.log(1)', 'utf8').digest('base64')}'`;
  const expected2 = `'sha256-${crypto.createHash('sha256').update('alert(2)', 'utf8').digest('base64')}'`;
  assert.deepEqual(hashes.sort(), [expected1, expected2].sort());
  assert.equal(csp.injectNonce('<meta content="__CSP_NONCE__">', 'abc123'), '<meta content="abc123">');
  const n1 = csp.createNonce();
  const n2 = csp.createNonce();
  assert.notEqual(n1, n2);
  assert.ok(n1.length >= 16);
});

test('CSP: pagina principal recebe headers restritivos, hashes e nonce por requisicao sem cache', async t => {
  const { baseUrl } = await startServer(t);
  const first = await fetch(baseUrl);
  const firstHtml = await first.text();
  const firstCsp = first.headers.get('content-security-policy') || '';
  assert.equal(first.status, 200);
  assert.match(first.headers.get('cache-control') || '', /no-store/);
  assert.match(firstCsp, /default-src 'self'/);
  assert.match(firstCsp, /script-src 'self'/);
  assert.match(firstCsp, /'sha256-[A-Za-z0-9+/=]+'/);
  assert.match(firstCsp, /https:\/\/cdn\.jsdelivr\.net/);
  assert.match(firstCsp, /frame-ancestors 'none'/);
  assert.match(firstCsp, /object-src 'none'/);
  assert.match(firstCsp, /base-uri 'self'/);
  assert.match(firstCsp, /form-action 'self'/);
  const metaNonce = /<meta name="csp-nonce" content="([^"]+)">/.exec(firstHtml);
  assert.ok(metaNonce && metaNonce[1], 'nonce deve ser injetado no HTML');
  assert.doesNotMatch(firstHtml, /__CSP_NONCE__/);
  assert.ok(firstCsp.includes(`'nonce-${metaNonce[1]}'`));

  const second = await fetch(baseUrl);
  const secondHtml = await second.text();
  const secondNonce = /<meta name="csp-nonce" content="([^"]+)">/.exec(secondHtml);
  assert.ok(secondNonce && secondNonce[1] !== metaNonce[1], 'cada resposta deve ter novo nonce');

  const nocPage = await fetch(`${baseUrl}/painel-noc`);
  assert.equal(nocPage.status, 200);
  assert.match(nocPage.headers.get('cache-control') || '', /no-store/);
  assert.match(nocPage.headers.get('content-security-policy') || '', /'sha256-[A-Za-z0-9+/=]+'/);
});

// ---------------- CSRF ----------------

test('CSRF: bloqueia escritas cross-site e libera mesma origem, sem headers e webhooks', async t => {
  const { baseUrl, db } = await startServer(t);

  const evilOrigin = await jsonRequest(baseUrl, '/api/cameras', {
    method: 'POST',
    headers: { Origin: 'https://evil.example' },
    body: baseCamera
  });
  assert.equal(evilOrigin.response.status, 403);
  assert.equal(evilOrigin.body.codigo, 'CSRF_BLOCKED');
  assert.equal(db.cameras.length, 0);

  const evilReferer = await jsonRequest(baseUrl, '/api/cameras', {
    method: 'POST',
    headers: { Referer: 'https://evil.example/pagina' },
    body: baseCamera
  });
  assert.equal(evilReferer.response.status, 403);
  assert.equal(evilReferer.body.codigo, 'CSRF_BLOCKED');

  const crossSite = await jsonRequest(baseUrl, '/api/cameras', {
    method: 'POST',
    headers: { 'Sec-Fetch-Site': 'cross-site' },
    body: baseCamera
  });
  assert.equal(crossSite.response.status, 403);
  assert.equal(crossSite.body.codigo, 'CSRF_BLOCKED');

  const sameOrigin = await jsonRequest(baseUrl, '/api/cameras', {
    method: 'POST',
    headers: { Origin: baseUrl },
    body: baseCamera
  });
  assert.equal(sameOrigin.response.status, 201);
  assert.equal(db.cameras.length, 1);

  // Requisicoes sem headers (clientes HTTP) continuam aceitas.
  const noHeaders = await jsonRequest(baseUrl, '/api/log', {
    method: 'POST',
    body: { acao: 'TESTE_CSRF' }
  });
  assert.equal(noHeaders.response.status, 201);

  // Webhook e autenticado por HMAC, nao por CSRF.
  const webhook = await jsonRequest(baseUrl, '/api/whatsapp/webhook', {
    method: 'POST',
    headers: { Origin: 'https://evil.example' },
    body: {}
  });
  assert.notEqual(webhook.response.status, 403);
  assert.notEqual(webhook.body?.codigo, 'CSRF_BLOCKED');
});

// ---------------- Rate limit ----------------

test('rate limit: geral, sensivel e health isento com resposta padronizada', async t => {
  const previous = {
    max: process.env.API_RATE_LIMIT_MAX,
    sensitive: process.env.API_SENSITIVE_RATE_LIMIT_MAX,
    window: process.env.API_RATE_LIMIT_WINDOW_MS
  };
  t.after(() => {
    for (const [key, value] of [
      ['API_RATE_LIMIT_MAX', previous.max],
      ['API_SENSITIVE_RATE_LIMIT_MAX', previous.sensitive],
      ['API_RATE_LIMIT_WINDOW_MS', previous.window]
    ]) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  process.env.API_RATE_LIMIT_WINDOW_MS = '60000';
  process.env.API_RATE_LIMIT_MAX = '3';
  process.env.API_SENSITIVE_RATE_LIMIT_MAX = '2';

  const general = await startServer(t);
  for (let i = 0; i < 3; i += 1) {
    const ok = await jsonRequest(general.baseUrl, '/api/cameras');
    assert.equal(ok.response.status, 200);
  }
  const blocked = await jsonRequest(general.baseUrl, '/api/cameras');
  assert.equal(blocked.response.status, 429);
  assert.equal(blocked.body.codigo, 'RATE_LIMITED');
  assert.match(blocked.body.erro, /Muitas requisicoes/);
  for (let i = 0; i < 5; i += 1) {
    const health = await jsonRequest(general.baseUrl, '/api/health');
    assert.equal(health.response.status, 200);
  }

  const sensitive = await startServer(t);
  for (let i = 0; i < 2; i += 1) {
    const attempt = await jsonRequest(sensitive.baseUrl, '/api/import/noc', { method: 'POST', body: { csv: '' } });
    assert.equal(attempt.response.status, 400);
  }
  const limited = await jsonRequest(sensitive.baseUrl, '/api/import/noc', { method: 'POST', body: { csv: '' } });
  assert.equal(limited.response.status, 429);
  assert.equal(limited.body.codigo, 'RATE_LIMITED');

  assert.equal(isSensitivePath('/api/import/noc'), true);
  assert.equal(isSensitivePath('/api/cameras/bulk'), true);
  assert.equal(isSensitivePath('/api/cameras'), false);

  // Limiter isolado com opcoes explicitas continua funcionando.
  const app = express();
  app.use('/api', createRateLimiters({ windowMs: 60000, generalMax: 1, sensitiveMax: 1 }).general);
  app.get('/api/ping', (req, res) => res.json({ ok: true }));
  const server = app.listen(0);
  await new Promise(resolve => server.once('listening', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const url = `http://127.0.0.1:${server.address().port}`;
  assert.equal((await fetch(`${url}/api/ping`)).status, 200);
  assert.equal((await fetch(`${url}/api/ping`)).status, 429);
});

// ---------------- Auditoria ----------------

test('auditoria: registra eventos de login, isola tenant e restringe a administradores', async t => {
  const db = require('./db-memory');
  const stamp = `${process.pid}-${Date.now()}`;
  const adminEmail = `audit-admin-${stamp}@example.com`;
  const viewerEmail = `audit-viewer-${stamp}@example.com`;
  const missingEmail = `audit-missing-${stamp}@example.com`;
  await db.createUser({
    id: `admin-${stamp}`, tenantId: 'default', email: adminEmail, name: 'Admin',
    password_hash: await hashPasswordAsync('senha-longa-123'), role: 'admin'
  });
  await db.createUser({
    id: `viewer-${stamp}`, tenantId: 'default', email: viewerEmail, name: 'Viewer',
    password_hash: await hashPasswordAsync('senha-longa-123'), role: 'viewer'
  });
  await db.addAuthEvent({
    tenantId: 'outro-tenant', email: 'secreto@outro.com', event: 'login_success', success: true
  }, 'outro-tenant');

  const auth = createAuth({ db });
  const { baseUrl } = await startServer(t, { db, auth });

  const failed = await jsonRequest(baseUrl, '/api/auth/login', {
    method: 'POST', body: { email: missingEmail, password: 'senha-errada-123' }
  });
  assert.equal(failed.response.status, 401);

  const adminLogin = await jsonRequest(baseUrl, '/api/auth/login', {
    method: 'POST', body: { email: adminEmail, password: 'senha-longa-123' }
  });
  assert.equal(adminLogin.response.status, 200);
  const adminCookie = (adminLogin.response.headers.get('set-cookie') || '').split(';')[0];
  assert.ok(adminCookie.startsWith('sentry_session='));

  const viewerLogin = await jsonRequest(baseUrl, '/api/auth/login', {
    method: 'POST', body: { email: viewerEmail, password: 'senha-longa-123' }
  });
  assert.equal(viewerLogin.response.status, 200);
  const viewerCookie = (viewerLogin.response.headers.get('set-cookie') || '').split(';')[0];

  const noSession = await jsonRequest(baseUrl, '/api/auth/audit');
  assert.equal(noSession.response.status, 401);

  const viewerAudit = await jsonRequest(baseUrl, '/api/auth/audit', { headers: { Cookie: viewerCookie } });
  assert.equal(viewerAudit.response.status, 403);
  assert.equal(viewerAudit.body.codigo, 'FORBIDDEN');

  const audit = await jsonRequest(baseUrl, '/api/auth/audit?limit=50', { headers: { Cookie: adminCookie } });
  assert.equal(audit.response.status, 200);
  assert.ok(Array.isArray(audit.body));
  assert.ok(audit.body.every(event => event.tenantId === 'default'));
  assert.ok(audit.body.some(event => event.event === 'login_success' && event.email === adminEmail));
  assert.ok(audit.body.some(event => event.event === 'login_failed' && event.email === missingEmail));
  assert.ok(!audit.body.some(event => event.tenantId === 'outro-tenant'));

  const limited = await jsonRequest(baseUrl, '/api/auth/audit?limit=1', { headers: { Cookie: adminCookie } });
  assert.equal(limited.response.status, 200);
  assert.equal(limited.body.length, 1);
});

// ---------------- Transicoes de status ----------------

test('transicoes de status: fluxo valido, bloqueio de saltos e status legado', async t => {
  const db = createMemoryDb([
    { ...baseCamera, id: 'CAM-T1', camera_nome: 'CAM-T1', status: 'Pendente' },
    { ...baseCamera, id: 'CAM-T2', camera_nome: 'CAM-T2', status: 'Resolvido' },
    { ...baseCamera, id: 'CAM-T3', camera_nome: 'CAM-T3', status: 'offline' }
  ]);
  const { baseUrl } = await startServer(t, { db });

  const toWaiting = await jsonRequest(baseUrl, '/api/cameras/CAM-T1', {
    method: 'PUT', body: { status: 'Aguardando resposta' }
  });
  assert.equal(toWaiting.response.status, 200);
  assert.equal(toWaiting.body.camera.status, 'Aguardando resposta');

  const same = await jsonRequest(baseUrl, '/api/cameras/CAM-T1', {
    method: 'PUT', body: { status: 'Aguardando resposta' }
  });
  assert.equal(same.response.status, 200);

  const toVerifying = await jsonRequest(baseUrl, '/api/cameras/CAM-T1', {
    method: 'PUT', body: { status: 'Verificando' }
  });
  assert.equal(toVerifying.response.status, 200);

  const toResolved = await jsonRequest(baseUrl, '/api/cameras/CAM-T1', {
    method: 'PUT', body: { status: 'Resolvido' }
  });
  assert.equal(toResolved.response.status, 200);

  const invalidReopen = await jsonRequest(baseUrl, '/api/cameras/CAM-T1', {
    method: 'PUT', body: { status: 'Suporte' }
  });
  assert.equal(invalidReopen.response.status, 400);
  assert.equal(invalidReopen.body.codigo, 'INVALID_TRANSITION');
  assert.match(invalidReopen.body.erro, /Resolvido -> Suporte/);

  const reopen = await jsonRequest(baseUrl, '/api/cameras/CAM-T1', {
    method: 'PUT', body: { status: 'Pendente' }
  });
  assert.equal(reopen.response.status, 200);

  // Status legado/desconhecido na origem pode migrar para qualquer status valido.
  const legacy = await jsonRequest(baseUrl, '/api/cameras/CAM-T3', {
    method: 'PUT', body: { status: 'Pendente' }
  });
  assert.equal(legacy.response.status, 200);

  // Bulk valida todas as cameras antes de aplicar qualquer alteracao.
  await db.updateCamera('CAM-T1', { status: 'Pendente' });
  const bulkInvalid = await jsonRequest(baseUrl, '/api/cameras/bulk', {
    method: 'PUT', body: { ids: ['CAM-T1', 'CAM-T2'], fields: { status: 'Verificando' } }
  });
  assert.equal(bulkInvalid.response.status, 400);
  assert.equal(bulkInvalid.body.codigo, 'INVALID_TRANSITION');
  assert.equal(db.cameras.find(c => c.id === 'CAM-T1').status, 'Pendente');

  const bulkValid = await jsonRequest(baseUrl, '/api/cameras/bulk', {
    method: 'PUT', body: { ids: ['CAM-T1'], fields: { status: 'Suporte' } }
  });
  assert.equal(bulkValid.response.status, 200);
  assert.equal(db.cameras.find(c => c.id === 'CAM-T1').status, 'Suporte');

  // Upsert de camera existente tambem respeita a maquina de estados.
  const upsertInvalid = await jsonRequest(baseUrl, '/api/cameras', {
    method: 'POST', body: { ...baseCamera, id: 'CAM-T2', camera_nome: 'CAM-T2', status: 'Suporte' }
  });
  assert.equal(upsertInvalid.response.status, 400);
  assert.equal(upsertInvalid.body.codigo, 'INVALID_TRANSITION');

  const created = await jsonRequest(baseUrl, '/api/cameras', {
    method: 'POST', body: { ...baseCamera, id: 'CAM-T4', camera_nome: 'CAM-T4' }
  });
  assert.equal(created.response.status, 201);
});

// ---------------- Validacao / allowlists ----------------

test('allowlists e limites: cameras, logs e templates descartam campos extras e rejeitam excessos', async t => {
  const db = createMemoryDb();
  const { baseUrl } = await startServer(t, { db });

  const created = await jsonRequest(baseUrl, '/api/cameras', {
    method: 'POST',
    body: { ...baseCamera, id: 'CAM-ALLOW-1', isAdmin: true, __proto__: { poluido: true } }
  });
  assert.equal(created.response.status, 201);
  assert.equal(db.cameras[0].isAdmin, undefined);
  assert.equal(db.cameras[0].poluido, undefined);

  const longName = await jsonRequest(baseUrl, '/api/cameras', {
    method: 'POST', body: { ...baseCamera, id: 'CAM-LONG-1', camera_nome: 'x'.repeat(501) }
  });
  assert.equal(longName.response.status, 400);
  assert.equal(longName.body.codigo, 'VALIDATION_ERROR');

  const longObs = await jsonRequest(baseUrl, '/api/cameras', {
    method: 'POST', body: { ...baseCamera, id: 'CAM-LONG-2', observacoes: 'x'.repeat(12001) }
  });
  assert.equal(longObs.response.status, 400);

  const badAttempts = await jsonRequest(baseUrl, '/api/cameras', {
    method: 'POST', body: { ...baseCamera, id: 'CAM-LONG-3', tentativas: 100001 }
  });
  assert.equal(badAttempts.response.status, 400);

  const putExtra = await jsonRequest(baseUrl, '/api/cameras/CAM-ALLOW-1', {
    method: 'PUT', body: { local: 'Novo local', isAdmin: true }
  });
  assert.equal(putExtra.response.status, 200);
  assert.equal(db.cameras[0].local, 'Novo local');
  assert.equal(db.cameras[0].isAdmin, undefined);

  const tooManyIds = Array.from({ length: 5001 }, (_, i) => `CAM-${i}`);
  const bulkTooMany = await jsonRequest(baseUrl, '/api/cameras/bulk', {
    method: 'PUT', body: { ids: tooManyIds, fields: { status: 'Pendente' } }
  });
  assert.equal(bulkTooMany.response.status, 400);
  assert.equal(bulkTooMany.body.codigo, 'VALIDATION_ERROR');

  const logCreated = await jsonRequest(baseUrl, '/api/log', {
    method: 'POST',
    body: {
      timestamp: '2026-01-01T00:00:00.000Z',
      acao: 'TESTE_LOG',
      detalhe: 'x'.repeat(5000),
      extra: 'nao deve passar',
      objeto: { a: 1 }
    }
  });
  assert.equal(logCreated.response.status, 201);
  assert.equal(logCreated.body.log.extra, undefined);
  assert.equal(logCreated.body.log.objeto, undefined);
  assert.equal(logCreated.body.log.detalhe.length, 4000);
  assert.equal(logCreated.body.log.timestamp, '2026-01-01T00:00:00.000Z');
  assert.equal(db.logs[0].extra, undefined);

  const logMissing = await jsonRequest(baseUrl, '/api/log', { method: 'POST', body: { detalhe: 'sem acao' } });
  assert.equal(logMissing.response.status, 400);

  const tpl = await jsonRequest(baseUrl, '/api/templates', {
    method: 'POST',
    body: { id: 'tpl-h', nome: 'Aviso', corpo: 'Olá {nome}', variaveis: 'nome', extra: 'hack' }
  });
  assert.equal(tpl.response.status, 200);
  assert.equal(db.templates.get('tpl-h').extra, undefined);
  assert.equal(db.templates.get('tpl-h').id, 'tpl-h');

  const tplLong = await jsonRequest(baseUrl, '/api/templates', {
    method: 'POST', body: { id: 'tpl-long', nome: 'Aviso', corpo: 'x'.repeat(4097) }
  });
  assert.equal(tplLong.response.status, 400);
  assert.equal(tplLong.body.codigo, 'VALIDATION_ERROR');

  const tplVars = await jsonRequest(baseUrl, '/api/templates', {
    method: 'POST', body: { id: 'tpl-vars', nome: 'Aviso', corpo: 'corpo', variaveis: 'x'.repeat(501) }
  });
  assert.equal(tplVars.response.status, 400);

  const tplUpdate = await jsonRequest(baseUrl, '/api/templates/tpl-h', {
    method: 'PUT', body: { id: 'outro-id', nome: 'Novo', corpo: 'Novo corpo', extra: 'x' }
  });
  assert.equal(tplUpdate.response.status, 200);
  assert.equal(db.templates.get('tpl-h').id, 'tpl-h');
  assert.equal(db.templates.get('tpl-h').extra, undefined);
  assert.equal(db.templates.get('outro-id'), undefined);
});

// ---------------- Consentimento / blocklist ----------------

test('whatsapp send: blocklist sempre, consentimento em envios proativos e resposta manual permitida', async t => {
  const db = createMemoryDb();
  const { baseUrl, wa } = await startServer(t, { db });
  const phone = '5511999990003';

  const offline = await jsonRequest(baseUrl, '/api/whatsapp/send', {
    method: 'POST', body: { to: phone, text: 'Aviso' }
  });
  assert.equal(offline.response.status, 503);

  await wa.connect();
  const manual = await jsonRequest(baseUrl, '/api/whatsapp/send', {
    method: 'POST', body: { to: phone, text: 'Resposta manual' }
  });
  assert.equal(manual.response.status, 200);

  const proactive = await jsonRequest(baseUrl, '/api/whatsapp/send', {
    method: 'POST', body: { to: phone, text: 'Aviso', cameraIds: ['CAM-1'] }
  });
  assert.equal(proactive.response.status, 403);
  assert.equal(proactive.body.codigo, 'CONSENT_REQUIRED');

  const options = await jsonRequest(baseUrl, '/api/whatsapp/send-options', {
    method: 'POST', body: { to: phone, text: 'Aviso', cameraIds: ['CAM-1'] }
  });
  assert.equal(options.response.status, 403);
  assert.equal(options.body.codigo, 'CONSENT_REQUIRED');

  await db.setConsent(phone, true);
  const consented = await jsonRequest(baseUrl, '/api/whatsapp/send', {
    method: 'POST', body: { to: phone, text: 'Aviso', cameraIds: ['CAM-1'] }
  });
  assert.equal(consented.response.status, 200);

  await db.block(phone, 'teste');
  const blocked = await jsonRequest(baseUrl, '/api/whatsapp/send', {
    method: 'POST', body: { to: phone, text: 'Resposta manual' }
  });
  assert.equal(blocked.response.status, 403);
  assert.equal(blocked.body.codigo, 'CONTACT_BLOCKED');
});

// ---------------- Uploads e importacoes ----------------

test('PDF e NOC: filePath nao vem do HTTP, magic bytes e limites sao aplicados', async t => {
  const db = createMemoryDb([
    {
      ...baseCamera, id: 'CAM-PDF-1', camera_nome: 'CAM-PDF-1',
      responsavel_nome: 'Antigo', responsavel_telefone: '5511999990003', local: 'Local antigo'
    }
  ]);
  const { baseUrl } = await startServer(t, { db });

  assert.equal(pdf.isPdfBuffer(Buffer.from('%PDF-1.7\n...')), true);
  assert.equal(pdf.isPdfBuffer(Buffer.from('nao e pdf')), false);
  await assert.rejects(
    () => pdf.extractPdfText({ base64: Buffer.from('nao e pdf').toString('base64') }),
    /nao parece ser um PDF/
  );

  const filePathOnly = await jsonRequest(baseUrl, '/api/import/pdf/scan', {
    method: 'POST', body: { filePath: path.join(__dirname, 'package.json') }
  });
  assert.equal(filePathOnly.response.status, 400);
  assert.equal(filePathOnly.body.codigo, 'VALIDATION_ERROR');
  assert.match(filePathOnly.body.erro, /pdfBase64/);

  const badPdf = await jsonRequest(baseUrl, '/api/import/pdf/scan', {
    method: 'POST',
    body: { pdfBase64: Buffer.from('conteudo qualquer').toString('base64'), filename: 'falso.pdf' }
  });
  assert.equal(badPdf.response.status, 400);
  assert.equal(badPdf.body.codigo, 'PDF_SCAN_ERROR');
  assert.match(badPdf.body.erro, /nao parece ser um PDF/);

  const tooManyPdf = await jsonRequest(baseUrl, '/api/import/pdf/apply', {
    method: 'POST', body: { assignments: new Array(5001).fill({}) }
  });
  assert.equal(tooManyPdf.response.status, 400);
  assert.equal(tooManyPdf.body.codigo, 'VALIDATION_ERROR');

  const pdfApply = await jsonRequest(baseUrl, '/api/import/pdf/apply', {
    method: 'POST',
    body: {
      assignments: [{
        cameraId: 'CAM-PDF-1',
        responsavel_nome: 'Novo responsável',
        responsavel_telefone: '5511988880004',
        local: 'Novo local'
      }]
    }
  });
  assert.equal(pdfApply.response.status, 200);
  assert.equal(pdfApply.body.summary.applied, 1);
  const updatedCamera = db.cameras.find(c => c.id === 'CAM-PDF-1');
  assert.equal(updatedCamera.responsavel_nome, 'Novo responsável');
  assert.equal(updatedCamera.local, 'Novo local');

  const emptyCsv = await jsonRequest(baseUrl, '/api/import/noc', { method: 'POST', body: { csv: '' } });
  assert.equal(emptyCsv.response.status, 400);
  assert.equal(emptyCsv.body.codigo, 'VALIDATION_ERROR');

  const scanWithFilePath = await jsonRequest(baseUrl, '/api/import/noc/scan', {
    method: 'POST',
    body: { filePath: path.join(__dirname, 'package.json'), filename: 'nao-existe-hardening.csv' }
  });
  assert.equal(scanWithFilePath.response.status, 400);
  assert.equal(scanWithFilePath.body.codigo, 'NOC_SCAN_ERROR');
  assert.match(scanWithFilePath.body.erro, /Nenhum CSV do NOC encontrado/);

  const tooManyNocApply = await jsonRequest(baseUrl, '/api/import/noc/apply', {
    method: 'POST', body: { assignments: new Array(5001).fill({}) }
  });
  assert.equal(tooManyNocApply.response.status, 400);
  assert.equal(tooManyNocApply.body.codigo, 'VALIDATION_ERROR');

  const tooManyItems = Array.from({ length: 5001 }, (_, i) => ({ id: `NOC-${i + 1}`, nome: `CAM ${i + 1}` }));
  const tooManyBot = await jsonRequest(baseUrl, '/api/bots/noc/run', {
    method: 'POST', body: { items: tooManyItems }
  });
  assert.equal(tooManyBot.response.status, 400);
  assert.equal(tooManyBot.body.codigo, 'NOC_BOT_ERROR');
  assert.match(tooManyBot.body.erro, /limite 5000/);

  const botFilePath = await jsonRequest(baseUrl, '/api/bots/noc/run', {
    method: 'POST', body: { filePath: path.join(__dirname, 'package.json') }
  });
  assert.equal(botFilePath.response.status, 400);
  assert.match(botFilePath.body.erro, /Nenhum CSV do NOC encontrado/);

  const csv = [
    'ID;Nome;Município;Status;Tempo offline;SLA total',
    '7001;CAM 7001;Cuiabá;Offline;2 h;87%',
    '7002;CAM 7002;Sinop;Online;-;100%'
  ].join('\r\n');
  const savedFile = await jsonRequest(baseUrl, '/api/noc/arquivos', {
    method: 'POST', body: { csv, nomeArquivo: '../../evil.csv' }
  });
  assert.equal(savedFile.response.status, 201);
  assert.equal(savedFile.body.registro.nome, 'evil.csv');

  // Limites nas bibliotecas (sem passar pelo HTTP).
  assert.throws(
    () => noc.parseNocCsv(`ID;Nome\n${'1;CAM\n'.repeat(20001)}`),
    /limite de 20000 linhas/
  );
  assert.throws(() => noc.serializeNocItemsToCsv(new Array(5001).fill({})), /limite 5000/);
  await assert.rejects(
    () => noc.applyNocAssignments({ db, assignments: new Array(5001).fill({}) }),
    /limite 5000/
  );
  await assert.rejects(
    () => noc.applyNocGroups({ db, groups: new Array(1001).fill({}) }),
    /limite 1000/
  );
  assert.throws(
    () => noc.readNocCsvSource({ filePath: path.join(__dirname, 'package.json') }),
    /Nenhum CSV do NOC encontrado/
  );
  assert.throws(
    () => noc.readNocCsvSource({ filename: 'nao-existe-hardening.csv' }),
    /Nenhum CSV do NOC encontrado/
  );
  await assert.rejects(
    () => saveNocFile({ db, filename: 'grande.csv', csvText: 'x'.repeat(MAX_CSV_BYTES + 1) }),
    /12 MB/
  );
});

// ---------------- Webhooks ----------------

test('webhook Baileys: payload limitado, tenant/instancia de metadata e emissao por tenant', async () => {
  const safe = payloadSeguro({
    metadata: {
      tenantId: 't'.repeat(100),
      instanceId: 'i'.repeat(100),
      cameraIds: Array.from({ length: 80 }, (_, i) => `${i}-${'x'.repeat(200)}`)
    }
  });
  assert.equal(safe.tenantId.length, 80);
  assert.equal(safe.instanceId.length, 80);
  assert.equal(safe.cameraIds.length, 50);
  assert.ok(safe.cameraIds.every(id => id.length <= 120));
  assert.deepEqual(payloadSeguro({ metadata: { cameraIds: 'nao-array' } }).cameraIds, []);

  const calls = { conv: [], msg: [], unread: [] };
  const db = {
    async upsertConversation(...args) { calls.conv.push(args); },
    async addMessage(...args) { calls.msg.push(args); return true; },
    async incrementUnread(...args) { calls.unread.push(args); }
  };
  const emitted = [];
  const app = {
    io: { to: room => ({ emit: (event, payload) => emitted.push({ room, event, payload }) }) }
  };
  await registrarMensagem(db, {
    id: 'in-1',
    remetente: `${'5'.repeat(400)}@s.whatsapp.net`,
    texto: 'a'.repeat(5000),
    timestamp: '2026-01-01T00:00:00.000Z',
    metadata: { tenantId: 'tenant-a', instanceId: 'inst-2' }
  }, app, logger);

  assert.equal(calls.conv[0][0].length, 300);
  assert.equal(calls.conv[0][4], 'tenant-a');
  assert.equal(calls.conv[0][5], 'inst-2');
  assert.equal(calls.msg[0][1].text.length, 4096);
  assert.equal(calls.msg[0][2], 'tenant-a');
  assert.equal(calls.msg[0][3], 'inst-2');
  assert.equal(calls.unread[0][1], 'tenant-a');
  assert.equal(calls.unread[0][2], 'inst-2');
  assert.equal(emitted.length, 1);
  assert.equal(emitted[0].room, 'tenant:tenant-a');
  assert.equal(emitted[0].event, 'wa:newMessage');
  assert.equal(emitted[0].payload.tenantId, 'tenant-a');
  assert.equal(emitted[0].payload.instanceId, 'inst-2');
  assert.equal(emitted[0].payload.message.text.length, 4096);

  const fallback = [];
  emitToTenant({ io: { emit: (event, payload) => fallback.push({ event, payload }) } }, 't1', 'evt', { ok: true });
  assert.equal(fallback[0].event, 'evt');
  emitToTenant(null, 't1', 'evt', {});
  emitToTenant({}, 't1', 'evt', {});

  const statusCalls = { registered: [], updated: [], logs: [] };
  const statusDb = {
    async getDeliveries() { return []; },
    async registerDelivery(entry, tenantId) { statusCalls.registered.push({ entry, tenantId }); },
    async updateDeliveryStatus(id, status, motivo, tenantId) {
      statusCalls.updated.push({ id, status, motivo, tenantId });
    },
    async addLog(entry, tenantId) { statusCalls.logs.push({ entry, tenantId }); },
    async getCameras() { return []; },
    async updateCamera() {}
  };
  await registrarStatus(statusDb, {
    id: 'd-1',
    status: 'falhou',
    motivo: 'x'.repeat(1500),
    timestamp: 'z'.repeat(100),
    jid: 'j'.repeat(500),
    metadata: { tenantId: 'tenant-b', instanceId: 'inst-9', cameraIds: new Array(60).fill('CAM-1') }
  }, logger);
  assert.equal(statusCalls.registered.length, 1);
  assert.equal(statusCalls.registered[0].tenantId, 'tenant-b');
  assert.equal(statusCalls.registered[0].entry.cameraIds.length, 50);
  assert.equal(statusCalls.registered[0].entry.jid.length, 300);
  assert.ok(statusCalls.registered[0].entry.createdAt.length <= 40);
  assert.equal(statusCalls.updated[0].tenantId, 'tenant-b');
  assert.equal(statusCalls.updated[0].motivo.length, 1000);
  assert.equal(statusCalls.logs[0].tenantId, 'tenant-b');
});

test('webhook Meta/Datafy: valida assinatura, limita arrays e emite para sala do tenant', async t => {
  assert.equal(metaWebhook.MAX_ENTRIES, 50);
  assert.equal(metaWebhook.MAX_CHANGES, 100);
  assert.equal(metaWebhook.MAX_STATUSES, 200);
  assert.equal(metaWebhook.MAX_MESSAGES, 200);
  assert.equal(metaWebhook.MAX_CONTACTS, 200);

  const secret = 'segredo-meta-teste';
  const messages = [];
  const emitted = [];
  const db = {
    async upsertConversation() {},
    async addMessage(jid, message, tenantId, instanceId) {
      messages.push({ jid, message, tenantId, instanceId });
      return true;
    },
    async incrementUnread() {},
    async getDeliveries() { return []; },
    async registerDelivery() {},
    async updateDeliveryStatus() {},
    async addLog() {},
    async getCameras() { return []; },
    async updateCamera() {},
    async findDeliveryByExternalId() { return null; }
  };
  const app = express();
  app.io = { to: room => ({ emit: (event, payload) => emitted.push({ room, event, payload }) }) };
  metaWebhook.registerMetaWebhook(app, {
    db,
    bots: null,
    secret,
    verifyToken: 'verify',
    phoneNumberId: '123',
    tenantId: 't-meta',
    route: '/api/whatsapp/meta/webhook',
    enableHandshake: false,
    logger
  });
  const server = app.listen(0);
  await new Promise(resolve => server.once('listening', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const route = '/api/whatsapp/meta/webhook';

  const sign = raw => `sha256=${crypto.createHmac('sha256', secret).update(raw).digest('hex')}`;
  const entries = Array.from({ length: 51 }, (_, i) => ({
    changes: [{
      field: 'messages',
      value: {
        metadata: { phone_number_id: '123' },
        contacts: [{ wa_id: '5511999990003', profile: { name: 'Contato' } }],
        messages: [{
          id: `msg-${i}`,
          from: '5511999990003',
          timestamp: String(1700000000 + i),
          type: 'text',
          text: { body: `oi ${i}` }
        }]
      }
    }]
  }));
  const raw = JSON.stringify({ object: 'whatsapp_business_account', entry: entries });

  const invalid = await fetch(`${baseUrl}${route}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-hub-signature-256': 'sha256=' + '0'.repeat(64) },
    body: raw
  });
  assert.equal(invalid.status, 401);

  const ok = await fetch(`${baseUrl}${route}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-hub-signature-256': sign(raw) },
    body: raw
  });
  assert.equal(ok.status, 200);
  assert.equal(messages.length, 50, 'somente as primeiras 50 entries devem ser processadas');
  assert.equal(messages[0].tenantId, 't-meta');
  assert.equal(messages[0].instanceId, 'default');
  assert.equal(messages[0].message.text, 'oi 0');
  assert.ok(!messages.some(item => item.message.id === 'msg-50'));
  assert.equal(emitted.length, 50);
  assert.equal(emitted[0].room, 'tenant:t-meta');
  assert.equal(emitted[0].event, 'wa:newMessage');
});
