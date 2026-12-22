const assert = require('node:assert/strict');
const { test } = require('node:test');
const { createApp } = require('./server');
const {
  createAuth, hashPassword, hashPasswordAsync, verifyPassword, validatePassword,
  DEVELOPER_EMAIL
} = require('./auth');
const { generate } = require('otplib');
const db = require('./db-memory');

let seq = 0;
function unique(prefix) {
  seq += 1;
  return `${prefix}-${process.pid}-${seq}@example.com`;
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

async function startServer(t, auth = createAuth({ db })) {
  const app = createApp({ db, wa: createNoopWa(), bots: createNoopBots(), auth, apiKey: '' });
  const server = app.listen(0);
  await new Promise(resolve => server.once('listening', resolve));
  t.after(() => new Promise(resolve => app.io.close(resolve)));
  return `http://127.0.0.1:${server.address().port}`;
}

function jsonHeaders(cookie) {
  const headers = { 'Content-Type': 'application/json' };
  if (cookie) headers.Cookie = cookie;
  return headers;
}

async function login(baseUrl, email, password, extra = {}) {
  const response = await fetch(`${baseUrl}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password, ...extra })
  });
  const data = await response.json().catch(() => ({}));
  const setCookie = response.headers.get('set-cookie') || '';
  return { response, data, cookie: setCookie.split(';')[0], setCookie };
}

async function createAccount({ email, password = 'senha-longa-123', role = 'admin', tenantId = 'default', legacy = false }) {
  const id = `user-${Math.random().toString(36).slice(2)}`;
  const passwordHash = legacy ? hashPassword(password) : await hashPasswordAsync(password);
  await db.createUser({ id, tenantId, email, name: email.split('@')[0], password_hash: passwordHash, role });
  return id;
}

test('argon2id para novos hashes, scrypt legado aceito e politica de senha', async () => {
  const legacy = hashPassword('senha-longa-123');
  assert.match(legacy, /^[^:]+:[0-9a-f]{128}$/);
  assert.equal(await verifyPassword('senha-longa-123', legacy), true);
  assert.equal(await verifyPassword('senha-errada-123', legacy), false);

  const modern = await hashPasswordAsync('senha-longa-123');
  assert.match(modern, /^\$argon2id\$/);
  assert.equal(await verifyPassword('senha-longa-123', modern), true);
  assert.equal(await verifyPassword('senha-errada-123', modern), false);
  assert.equal(await verifyPassword('qualquer', 'hash-invalido'), false);

  assert.ok(validatePassword('curta1'));
  assert.ok(validatePassword('somenteletras'));
  assert.ok(validatePassword('1234567890'));
  assert.ok(validatePassword('senha com espaco1'));
  assert.ok(validatePassword('admin123456', { email: 'admin@example.com' }));
  assert.ok(validatePassword('senha123456', { email: 'x@example.com' }));
  assert.equal(validatePassword('SenhaForte2026', { email: 'joao@example.com', name: 'Maria' }), null);
});

test('login migra hash scrypt legado para argon2id e emite cookie', async t => {
  const email = unique('migracao');
  const id = await createAccount({ email, legacy: true });
  const baseUrl = await startServer(t);

  const before = await db.getUserById(id);
  assert.ok(!before.password_hash.startsWith('$argon2'));

  const { response, data, cookie } = await login(baseUrl, email, 'senha-longa-123');
  assert.equal(response.status, 200);
  assert.equal(data.ok, true);
  assert.equal(data.user.email, email);
  assert.equal(data.user.totpEnabled, false);
  assert.equal(data.user.password_hash, undefined);
  assert.ok(cookie.startsWith('sentry_session='));

  const after = await db.getUserById(id);
  assert.match(after.password_hash, /^\$argon2id\$/);
  assert.equal(after.failed_attempts, 0);
  assert.ok(after.last_login_at);

  const me = await fetch(`${baseUrl}/api/auth/me`, { headers: { Cookie: cookie } });
  assert.equal(me.status, 200);
  assert.equal((await me.json()).user.email, email);
});

test('bloqueio temporario apos 5 tentativas erradas', async t => {
  const email = unique('lockout');
  const id = await createAccount({ email });
  const baseUrl = await startServer(t);

  for (let i = 1; i <= 4; i += 1) {
    const attempt = await login(baseUrl, email, 'senha-errada-123');
    assert.equal(attempt.response.status, 401);
  }
  const fifth = await login(baseUrl, email, 'senha-errada-123');
  assert.equal(fifth.response.status, 423);
  assert.equal(fifth.data.codigo, 'ACCOUNT_LOCKED');
  assert.ok(Number(fifth.response.headers.get('retry-after')) > 0);

  const locked = await login(baseUrl, email, 'senha-longa-123');
  assert.equal(locked.response.status, 423);
  assert.equal(locked.cookie, '');

  // Simula o fim do bloqueio.
  await db.updateUser(id, { locked_until: new Date(Date.now() - 1000).toISOString() });
  const unlocked = await login(baseUrl, email, 'senha-longa-123');
  assert.equal(unlocked.response.status, 200);
  const row = await db.getUserById(id);
  assert.equal(row.failed_attempts, 0);
  assert.equal(row.locked_until, null);
});

test('viewer e somente leitura e admin continua escrevendo', async t => {
  const adminEmail = unique('admin-viewer');
  const viewerEmail = unique('viewer');
  await createAccount({ email: adminEmail, role: 'admin' });
  await createAccount({ email: viewerEmail, role: 'viewer' });
  const baseUrl = await startServer(t);

  const adminLogin = await login(baseUrl, adminEmail, 'senha-longa-123');
  assert.equal(adminLogin.response.status, 200);
  const viewerLogin = await login(baseUrl, viewerEmail, 'senha-longa-123');
  assert.equal(viewerLogin.response.status, 200);
  assert.equal(viewerLogin.data.user.role, 'viewer');

  const camera = {
    id: `CAM-${Date.now()}`, camera_nome: 'Cam 1', responsavel_nome: 'Resp',
    responsavel_telefone: '11987654321'
  };

  const viewerRead = await fetch(`${baseUrl}/api/cameras`, { headers: { Cookie: viewerLogin.cookie } });
  assert.equal(viewerRead.status, 200);

  const viewerWrite = await fetch(`${baseUrl}/api/cameras`, {
    method: 'POST', headers: jsonHeaders(viewerLogin.cookie), body: JSON.stringify(camera)
  });
  assert.equal(viewerWrite.status, 403);
  assert.equal((await viewerWrite.json()).codigo, 'FORBIDDEN');

  const adminWrite = await fetch(`${baseUrl}/api/cameras`, {
    method: 'POST', headers: jsonHeaders(adminLogin.cookie), body: JSON.stringify(camera)
  });
  assert.equal(adminWrite.status, 201);

  // Autoatendimento continua permitido ao viewer.
  const selfPassword = await fetch(`${baseUrl}/api/auth/password`, {
    method: 'POST', headers: jsonHeaders(viewerLogin.cookie),
    body: JSON.stringify({ currentPassword: 'senha-longa-123', newPassword: 'NovaSenhaForte2026' })
  });
  assert.equal(selfPassword.status, 200);
  const newCookie = String(selfPassword.headers.get('set-cookie') || '').split(';')[0];
  assert.ok(newCookie.startsWith('sentry_session='));
  assert.notEqual(newCookie, viewerLogin.cookie);

  const oldSession = await fetch(`${baseUrl}/api/cameras`, { headers: { Cookie: viewerLogin.cookie } });
  assert.equal(oldSession.status, 401);
  const newSession = await fetch(`${baseUrl}/api/cameras`, { headers: { Cookie: newCookie } });
  assert.equal(newSession.status, 200);
});

test('troca de senha valida senha atual e derruba sessoes antigas', async t => {
  const email = unique('troca');
  await createAccount({ email });
  const baseUrl = await startServer(t);
  const first = await login(baseUrl, email, 'senha-longa-123');
  const second = await login(baseUrl, email, 'senha-longa-123');

  const wrongCurrent = await fetch(`${baseUrl}/api/auth/password`, {
    method: 'POST', headers: jsonHeaders(first.cookie),
    body: JSON.stringify({ currentPassword: 'senha-errada-123', newPassword: 'NovaSenhaForte2026' })
  });
  assert.equal(wrongCurrent.status, 400);

  const weak = await fetch(`${baseUrl}/api/auth/password`, {
    method: 'POST', headers: jsonHeaders(first.cookie),
    body: JSON.stringify({ currentPassword: 'senha-longa-123', newPassword: 'curta' })
  });
  assert.equal(weak.status, 400);

  const same = await fetch(`${baseUrl}/api/auth/password`, {
    method: 'POST', headers: jsonHeaders(first.cookie),
    body: JSON.stringify({ currentPassword: 'senha-longa-123', newPassword: 'senha-longa-123' })
  });
  assert.equal(same.status, 400);

  const changed = await fetch(`${baseUrl}/api/auth/password`, {
    method: 'POST', headers: jsonHeaders(first.cookie),
    body: JSON.stringify({ currentPassword: 'senha-longa-123', newPassword: 'NovaSenhaForte2026' })
  });
  assert.equal(changed.status, 200);
  const freshCookie = String(changed.headers.get('set-cookie') || '').split(';')[0];

  assert.equal((await fetch(`${baseUrl}/api/cameras`, { headers: { Cookie: first.cookie } })).status, 401);
  assert.equal((await fetch(`${baseUrl}/api/cameras`, { headers: { Cookie: second.cookie } })).status, 401);
  assert.equal((await fetch(`${baseUrl}/api/cameras`, { headers: { Cookie: freshCookie } })).status, 200);
  assert.equal((await login(baseUrl, email, 'senha-longa-123')).response.status, 401);
  assert.equal((await login(baseUrl, email, 'NovaSenhaForte2026')).response.status, 200);
});

test('logout-all encerra todas as sessoes do usuario', async t => {
  const email = unique('logout-all');
  await createAccount({ email });
  const baseUrl = await startServer(t);
  const a = await login(baseUrl, email, 'senha-longa-123');
  const b = await login(baseUrl, email, 'senha-longa-123');
  const res = await fetch(`${baseUrl}/api/auth/logout-all`, { method: 'POST', headers: { Cookie: a.cookie } });
  assert.equal(res.status, 200);
  assert.equal((await fetch(`${baseUrl}/api/auth/me`, { headers: { Cookie: a.cookie } })).status, 401);
  assert.equal((await fetch(`${baseUrl}/api/auth/me`, { headers: { Cookie: b.cookie } })).status, 401);
});

test('gestao de usuarios por admin respeita tenant e protege ultimo admin', async t => {
  const tenantA = `tenant-a-${Date.now()}`;
  const tenantB = `tenant-b-${Date.now()}`;
  const adminA = unique('admin-a');
  const adminB = unique('admin-b');
  const adminAId = await createAccount({ email: adminA, tenantId: tenantA });
  await createAccount({ email: adminB, tenantId: tenantB });
  const baseUrl = await startServer(t);
  const sessionA = await login(baseUrl, adminA, 'senha-longa-123');
  const sessionB = await login(baseUrl, adminB, 'senha-longa-123');

  // Admin A nao pode alterar/remover usuario de outro tenant.
  const foreign = await fetch(`${baseUrl}/api/auth/users/${(await db.getUserByEmail(adminB)).id}`, {
    method: 'PATCH', headers: jsonHeaders(sessionA.cookie), body: JSON.stringify({ role: 'viewer' })
  });
  assert.equal(foreign.status, 404);

  // Admin A nao pode se rebaixar sendo o unico admin do tenant.
  const demote = await fetch(`${baseUrl}/api/auth/users/${adminAId}`, {
    method: 'PATCH', headers: jsonHeaders(sessionA.cookie), body: JSON.stringify({ role: 'viewer' })
  });
  assert.equal(demote.status, 400);
  assert.equal((await demote.json()).codigo, 'LAST_ADMIN');

  // Cria usuario sem senha: recebe senha temporaria e entra com ela.
  const newEmail = unique('novo');
  const created = await fetch(`${baseUrl}/api/auth/register`, {
    method: 'POST', headers: jsonHeaders(sessionA.cookie),
    body: JSON.stringify({ email: newEmail, name: 'Novo', role: 'viewer' })
  });
  assert.equal(created.status, 201);
  const createdData = await created.json();
  assert.ok(createdData.temporaryPassword);
  assert.equal(createdData.user.role, 'viewer');
  assert.equal(createdData.user.tenantId, tenantA);

  const list = await fetch(`${baseUrl}/api/auth/users`, { headers: { Cookie: sessionA.cookie } });
  assert.equal(list.status, 200);
  const usersA = await list.json();
  assert.ok(usersA.some(user => user.email === newEmail));
  assert.ok(usersA.every(user => user.tenantId === tenantA));
  assert.ok(usersA.every(user => user.password_hash === undefined && user.totp_secret === undefined));

  const listB = await fetch(`${baseUrl}/api/auth/users`, { headers: { Cookie: sessionB.cookie } });
  assert.ok((await listB.json()).every(user => user.tenantId === tenantB));

  const tempLogin = await login(baseUrl, newEmail, createdData.temporaryPassword);
  assert.equal(tempLogin.response.status, 200);
  assert.equal(tempLogin.data.user.role, 'viewer');
  const forbiddenList = await fetch(`${baseUrl}/api/auth/users`, { headers: { Cookie: tempLogin.cookie } });
  assert.equal(forbiddenList.status, 403);

  // Admin redefine senha: derruba a sessao do usuario.
  const newId = createdData.user.id;
  const reset = await fetch(`${baseUrl}/api/auth/users/${newId}/password`, {
    method: 'POST', headers: jsonHeaders(sessionA.cookie), body: JSON.stringify({})
  });
  assert.equal(reset.status, 200);
  const resetData = await reset.json();
  assert.ok(resetData.temporaryPassword);
  assert.equal((await fetch(`${baseUrl}/api/cameras`, { headers: { Cookie: tempLogin.cookie } })).status, 401);
  assert.equal((await login(baseUrl, newEmail, resetData.temporaryPassword)).response.status, 200);

  // Promove para admin, rebaixa de volta, depois exclui.
  const promote = await fetch(`${baseUrl}/api/auth/users/${newId}`, {
    method: 'PATCH', headers: jsonHeaders(sessionA.cookie), body: JSON.stringify({ role: 'admin' })
  });
  assert.equal(promote.status, 200);
  assert.equal((await promote.json()).user.role, 'admin');
  const demoteOther = await fetch(`${baseUrl}/api/auth/users/${newId}`, {
    method: 'PATCH', headers: jsonHeaders(sessionA.cookie), body: JSON.stringify({ role: 'viewer' })
  });
  assert.equal(demoteOther.status, 200);

  const selfDelete = await fetch(`${baseUrl}/api/auth/users/${adminAId}`, {
    method: 'DELETE', headers: { Cookie: sessionA.cookie }
  });
  assert.equal(selfDelete.status, 400);

  const removed = await fetch(`${baseUrl}/api/auth/users/${newId}`, {
    method: 'DELETE', headers: { Cookie: sessionA.cookie }
  });
  assert.equal(removed.status, 200);
  assert.equal(await db.getUserById(newId), null);
  assert.equal((await login(baseUrl, newEmail, resetData.temporaryPassword)).response.status, 401);
});

test('2FA TOTP: setup, ativacao, login em duas etapas e desativacao', async t => {
  const email = unique('totp');
  await createAccount({ email });
  const baseUrl = await startServer(t);
  const session = await login(baseUrl, email, 'senha-longa-123');
  assert.equal(session.data.user.totpEnabled, false);

  const setup = await fetch(`${baseUrl}/api/auth/2fa/setup`, {
    method: 'POST', headers: { Cookie: session.cookie }
  });
  assert.equal(setup.status, 200);
  const setupData = await setup.json();
  assert.ok(setupData.secret);
  assert.match(setupData.otpauth, /^otpauth:\/\/totp\//);
  assert.match(setupData.qr, /^data:image\/png;base64,/);

  const invalidEnable = await fetch(`${baseUrl}/api/auth/2fa/enable`, {
    method: 'POST', headers: jsonHeaders(session.cookie), body: JSON.stringify({ code: '000000' })
  });
  assert.equal(invalidEnable.status, 400);

  const code = await generate({ secret: setupData.secret });
  const enable = await fetch(`${baseUrl}/api/auth/2fa/enable`, {
    method: 'POST', headers: jsonHeaders(session.cookie), body: JSON.stringify({ code })
  });
  assert.equal(enable.status, 200);
  assert.equal((await enable.json()).totpEnabled, true);

  // Sem codigo: pede 2FA e nao emite cookie.
  const step1 = await login(baseUrl, email, 'senha-longa-123');
  assert.equal(step1.response.status, 200);
  assert.equal(step1.data.requires2fa, true);
  assert.equal(step1.cookie, '');

  const wrongCode = await login(baseUrl, email, 'senha-longa-123', { totp: '000000' });
  assert.equal(wrongCode.response.status, 401);
  assert.equal(wrongCode.data.codigo, 'INVALID_2FA');
  assert.equal(wrongCode.cookie, '');

  const freshCode = await generate({ secret: setupData.secret });
  const step2 = await login(baseUrl, email, 'senha-longa-123', { totp: freshCode });
  assert.equal(step2.response.status, 200);
  assert.ok(step2.cookie.startsWith('sentry_session='));
  assert.equal(step2.data.user.totpEnabled, true);

  const wrongDisable = await fetch(`${baseUrl}/api/auth/2fa/disable`, {
    method: 'POST', headers: jsonHeaders(step2.cookie), body: JSON.stringify({ password: 'errada-123' })
  });
  assert.equal(wrongDisable.status, 400);
  const disable = await fetch(`${baseUrl}/api/auth/2fa/disable`, {
    method: 'POST', headers: jsonHeaders(step2.cookie), body: JSON.stringify({ password: 'senha-longa-123' })
  });
  assert.equal(disable.status, 200);
  assert.equal((await disable.json()).totpEnabled, false);

  const plain = await login(baseUrl, email, 'senha-longa-123');
  assert.equal(plain.response.status, 200);
  assert.equal(plain.data.ok, true);
  assert.ok(plain.cookie.startsWith('sentry_session='));

  // Admin pode resetar o 2FA de outro usuario do mesmo tenant.
  const otherEmail = unique('totp-other');
  await createAccount({ email: otherEmail });
  const otherLogin = await login(baseUrl, otherEmail, 'senha-longa-123');
  const otherSetup = await (await fetch(`${baseUrl}/api/auth/2fa/setup`, {
    method: 'POST', headers: { Cookie: otherLogin.cookie }
  })).json();
  const otherCode = await generate({ secret: otherSetup.secret });
  await fetch(`${baseUrl}/api/auth/2fa/enable`, {
    method: 'POST', headers: jsonHeaders(otherLogin.cookie), body: JSON.stringify({ code: otherCode })
  });
  const otherUser = await db.getUserByEmail(otherEmail);
  const reset = await fetch(`${baseUrl}/api/auth/users/${otherUser.id}/2fa/reset`, {
    method: 'POST', headers: { Cookie: session.cookie }
  });
  assert.equal(reset.status, 200);
  assert.equal((await login(baseUrl, otherEmail, 'senha-longa-123')).data.ok, true);
});

test('somente desenvolvedor define senha inicial e usuario deve trocar no primeiro acesso', async t => {
  const devEmail = DEVELOPER_EMAIL;
  const devPassword = 'DevSenhaForte2026!';
  if (!(await db.getUserByEmail(devEmail))) {
    await createAccount({ email: devEmail, password: devPassword, role: 'admin' });
  }
  const commonEmail = unique('admin-comum');
  await createAccount({ email: commonEmail });
  const targetEmail = unique('primeiro-acesso');
  const targetId = await createAccount({ email: targetEmail });

  const baseUrl = await startServer(t);
  const devLogin = await login(baseUrl, devEmail, devPassword);
  assert.equal(devLogin.response.status, 200);
  assert.equal(devLogin.data.user.isDeveloper, true);
  assert.equal(devLogin.data.user.mustChangePassword, false);
  const commonLogin = await login(baseUrl, commonEmail, 'senha-longa-123');
  assert.equal(commonLogin.response.status, 200);
  assert.equal(commonLogin.data.user.isDeveloper, false);

  // Outro administrador (mesmo sendo admin) nao pode definir senha inicial.
  const forbidden = await fetch(`${baseUrl}/api/auth/users/${targetId}/initial-password`, {
    method: 'POST', headers: jsonHeaders(commonLogin.cookie),
    body: JSON.stringify({ password: 'InicialForte2026!' })
  });
  assert.equal(forbidden.status, 403);
  assert.equal((await forbidden.json()).codigo, 'FORBIDDEN');

  const missing = await fetch(`${baseUrl}/api/auth/users/${targetId}/initial-password`, {
    method: 'POST', headers: jsonHeaders(devLogin.cookie), body: JSON.stringify({})
  });
  assert.equal(missing.status, 400);
  const weak = await fetch(`${baseUrl}/api/auth/users/${targetId}/initial-password`, {
    method: 'POST', headers: jsonHeaders(devLogin.cookie), body: JSON.stringify({ password: 'curta' })
  });
  assert.equal(weak.status, 400);

  const set = await fetch(`${baseUrl}/api/auth/users/${targetId}/initial-password`, {
    method: 'POST', headers: jsonHeaders(devLogin.cookie),
    body: JSON.stringify({ password: 'InicialForte2026!' })
  });
  assert.equal(set.status, 200);
  const setData = await set.json();
  assert.equal(setData.mustChangePassword, true);
  assert.equal(setData.user.mustChangePassword, true);
  assert.equal(setData.user.password_hash, undefined);

  const first = await login(baseUrl, targetEmail, 'InicialForte2026!');
  assert.equal(first.response.status, 200);
  assert.equal(first.data.user.mustChangePassword, true);

  // Enquanto a troca estiver pendente, somente autenticacao basica e permitida.
  const blocked = await fetch(`${baseUrl}/api/cameras`, { headers: { Cookie: first.cookie } });
  assert.equal(blocked.status, 403);
  assert.equal((await blocked.json()).codigo, 'PASSWORD_CHANGE_REQUIRED');
  const me = await fetch(`${baseUrl}/api/auth/me`, { headers: { Cookie: first.cookie } });
  assert.equal(me.status, 200);
  assert.equal((await me.json()).user.mustChangePassword, true);

  const same = await fetch(`${baseUrl}/api/auth/password`, {
    method: 'POST', headers: jsonHeaders(first.cookie),
    body: JSON.stringify({ currentPassword: 'InicialForte2026!', newPassword: 'InicialForte2026!' })
  });
  assert.equal(same.status, 400);

  const changed = await fetch(`${baseUrl}/api/auth/password`, {
    method: 'POST', headers: jsonHeaders(first.cookie),
    body: JSON.stringify({ currentPassword: 'InicialForte2026!', newPassword: 'NovaSenhaForte2026!' })
  });
  assert.equal(changed.status, 200);
  const freshCookie = String(changed.headers.get('set-cookie') || '').split(';')[0];
  assert.ok(freshCookie.startsWith('sentry_session='));

  assert.equal((await fetch(`${baseUrl}/api/cameras`, { headers: { Cookie: first.cookie } })).status, 401);
  assert.equal((await fetch(`${baseUrl}/api/cameras`, { headers: { Cookie: freshCookie } })).status, 200);
  const meAfter = await fetch(`${baseUrl}/api/auth/me`, { headers: { Cookie: freshCookie } });
  assert.equal((await meAfter.json()).user.mustChangePassword, false);

  assert.equal((await login(baseUrl, targetEmail, 'InicialForte2026!')).response.status, 401);
  const nextLogin = await login(baseUrl, targetEmail, 'NovaSenhaForte2026!');
  assert.equal(nextLogin.response.status, 200);
  assert.equal(nextLogin.data.user.mustChangePassword, false);

  const audit = await fetch(`${baseUrl}/api/auth/audit?limit=100`, { headers: { Cookie: devLogin.cookie } });
  const events = await audit.json();
  assert.ok(events.some(ev => ev.event === 'initial_password_set' && ev.email === targetEmail));
});

test('somente desenvolvedor define funcoes visiveis por usuario', async t => {
  const devEmail = DEVELOPER_EMAIL;
  const devPassword = 'DevSenhaForte2026!';
  if (!(await db.getUserByEmail(devEmail))) {
    await createAccount({ email: devEmail, password: devPassword, role: 'admin' });
  }
  const commonEmail = unique('admin-perm');
  await createAccount({ email: commonEmail });
  const targetEmail = unique('perm-target');
  const targetId = await createAccount({ email: targetEmail, role: 'viewer' });

  const baseUrl = await startServer(t);
  const devLogin = await login(baseUrl, devEmail, devPassword);
  assert.equal(devLogin.response.status, 200);
  assert.equal(devLogin.data.user.allowedTabs, null);
  const commonLogin = await login(baseUrl, commonEmail, 'senha-longa-123');
  const targetLogin = await login(baseUrl, targetEmail, 'senha-longa-123');
  assert.equal(targetLogin.data.user.allowedTabs, null);

  // Outro administrador nao pode alterar as funcoes visiveis.
  const forbidden = await fetch(`${baseUrl}/api/auth/users/${targetId}/permissions`, {
    method: 'PUT', headers: jsonHeaders(commonLogin.cookie),
    body: JSON.stringify({ allowedTabs: ['dash', 'offline'] })
  });
  assert.equal(forbidden.status, 403);
  assert.equal((await forbidden.json()).codigo, 'FORBIDDEN');

  // Lista vazia, tipo invalido ou apenas chaves desconhecidas sao rejeitados.
  for (const allowedTabs of [[], 'dash', ['nao-existe']]) {
    const invalid = await fetch(`${baseUrl}/api/auth/users/${targetId}/permissions`, {
      method: 'PUT', headers: jsonHeaders(devLogin.cookie),
      body: JSON.stringify({ allowedTabs })
    });
    assert.equal(invalid.status, 400, `esperado 400 para ${JSON.stringify(allowedTabs)}`);
  }

  // Salva allowlist, descartando chaves desconhecidas e mantendo ordem canonica.
  const saved = await fetch(`${baseUrl}/api/auth/users/${targetId}/permissions`, {
    method: 'PUT', headers: jsonHeaders(devLogin.cookie),
    body: JSON.stringify({ allowedTabs: ['offline', 'dash', 'nao-existe'] })
  });
  assert.equal(saved.status, 200);
  const savedData = await saved.json();
  assert.deepEqual(savedData.user.allowedTabs, ['dash', 'offline']);
  assert.equal(savedData.user.allowedTabs.includes('nao-existe'), false);

  // A sessao ja aberta do usuario passa a refletir a restricao em /me.
  const me = await fetch(`${baseUrl}/api/auth/me`, { headers: { Cookie: targetLogin.cookie } });
  assert.equal(me.status, 200);
  assert.deepEqual((await me.json()).user.allowedTabs, ['dash', 'offline']);

  const relogin = await login(baseUrl, targetEmail, 'senha-longa-123');
  assert.deepEqual(relogin.data.user.allowedTabs, ['dash', 'offline']);

  const list = await fetch(`${baseUrl}/api/auth/users`, { headers: { Cookie: devLogin.cookie } });
  const listed = (await list.json()).find(user => user.email === targetEmail);
  assert.deepEqual(listed.allowedTabs, ['dash', 'offline']);

  // A conta do desenvolvedor sempre permanece com acesso total.
  const devUser = await db.getUserByEmail(devEmail);
  const restrictDev = await fetch(`${baseUrl}/api/auth/users/${devUser.id}/permissions`, {
    method: 'PUT', headers: jsonHeaders(devLogin.cookie),
    body: JSON.stringify({ allowedTabs: ['dash'] })
  });
  assert.equal(restrictDev.status, 400);

  // allowedTabs null remove a restricao (todas as funcoes liberadas).
  const reset = await fetch(`${baseUrl}/api/auth/users/${targetId}/permissions`, {
    method: 'PUT', headers: jsonHeaders(devLogin.cookie),
    body: JSON.stringify({ allowedTabs: null })
  });
  assert.equal(reset.status, 200);
  assert.equal((await reset.json()).user.allowedTabs, null);
  const meAfter = await fetch(`${baseUrl}/api/auth/me`, { headers: { Cookie: targetLogin.cookie } });
  assert.equal((await meAfter.json()).user.allowedTabs, null);

  const audit = await fetch(`${baseUrl}/api/auth/audit?limit=100`, { headers: { Cookie: devLogin.cookie } });
  const events = await audit.json();
  assert.ok(events.some(ev => ev.event === 'permissions_updated' && ev.email === targetEmail));
});

test('rate limit bloqueia excesso de tentativas de login', async t => {
  const email = unique('ratelimit');
  await createAccount({ email });
  const baseUrl = await startServer(t);
  let last = null;
  for (let i = 0; i < 20; i += 1) {
    last = await login(baseUrl, email, 'senha-errada-123');
    // A partir da 5a tentativa a conta fica bloqueada (423), mas o rate limit por IP conta todas.
    assert.ok([401, 423].includes(last.response.status), `status inesperado na tentativa ${i + 1}: ${last.response.status}`);
  }
  const blocked = await login(baseUrl, email, 'senha-errada-123');
  assert.equal(blocked.response.status, 429);
  assert.equal(blocked.data.codigo, 'RATE_LIMITED');
});
