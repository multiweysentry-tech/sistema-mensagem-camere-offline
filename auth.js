// Autenticacao local: argon2id (novos hashes) + scrypt legado, sessoes em banco,
// bloqueio por tentativas, 2FA TOTP e gestao de usuarios por tenant.
const { randomUUID, randomBytes, createHash, scryptSync, timingSafeEqual } = require('crypto');
const argon2 = require('argon2');
const QRCode = require('qrcode');
const { rateLimit } = require('express-rate-limit');
const { log } = require('./logger');

// otplib v13 e ESM; o import() dinamico evita erro de require(ESM) em runtimes
// serverless que ainda nao suportam require() de modulos ESM (ex.: Vercel).
let otplibModulePromise = null;
function loadOtplib() {
  if (!otplibModulePromise) otplibModulePromise = import('otplib');
  return otplibModulePromise;
}

const COOKIE_NAME = 'sentry_session';
const SESSION_TTL_HOURS = 12;
const MAX_FAILED_ATTEMPTS = Math.max(1, Number.parseInt(process.env.AUTH_MAX_ATTEMPTS, 10) || 5);
const LOCK_MINUTES = Math.max(1, Number.parseInt(process.env.AUTH_LOCK_MINUTES, 10) || 15);
const LOGIN_RATE_LIMIT = Math.max(1, Number.parseInt(process.env.AUTH_RATE_LIMIT, 10) || 20);
const MIN_PASSWORD_LENGTH = 10;
const MAX_PASSWORD_LENGTH = 128;
const ARGON2_OPTIONS = { type: argon2.argon2id, memoryCost: 19456, timeCost: 2, parallelism: 1 };
const TOTP_ISSUER = 'Sentry NOC';
// Unica conta autorizada a definir a senha inicial/padrao dos usuarios.
const DEVELOPER_EMAIL = String(process.env.DEVELOPER_EMAIL || 'admin@multiweysentry.com.br').trim().toLowerCase();
// Funcoes/abas do painel que o desenvolvedor pode liberar por usuario.
const PANEL_TABS = [
  'dash', 'offline', 'notificado', 'analisando', 'aguardando', 'validacao',
  'resolvido', 'whatsapp', 'instances', 'diag', 'templates', 'reports',
  'painelnoc', 'botconfig', 'blocklist', 'users'
];
const PANEL_TAB_SET = new Set(PANEL_TABS);

// Lista curta de senhas comuns; nao substitui um servico de vazamentos, mas barra o obvio.
const COMMON_PASSWORDS = new Set([
  '1234567890', '123456789a', '12345678910', 'senha12345', 'senha123456',
  'password123', 'password1234', 'admin12345', 'admin123456', 'qwerty12345',
  'abcdefghij', 'abcd123456', 'cameras2024', 'sentry12345', 'mudar12345'
]);

function hashPassword(password, salt = randomUUID()) {
  // scrypt sincrono: mantido para compatibilidade com hashes antigos e testes existentes.
  // Novos cadastros e trocas de senha usam hashPasswordAsync (argon2id).
  const hash = scryptSync(String(password), salt, 64).toString('hex');
  return `${salt}:${hash}`;
}

async function hashPasswordAsync(password) {
  return argon2.hash(String(password), ARGON2_OPTIONS);
}

function isArgon2Hash(stored) {
  return typeof stored === 'string' && stored.startsWith('$argon2');
}

function verifyScrypt(password, stored) {
  const [salt, expected] = String(stored).split(':');
  if (!salt || !expected) return false;
  const actual = scryptSync(String(password), salt, 64);
  const expectedBuf = Buffer.from(expected, 'hex');
  if (expectedBuf.length !== actual.length) return false;
  return timingSafeEqual(actual, expectedBuf);
}

async function verifyPassword(password, stored) {
  if (!stored || typeof stored !== 'string') return false;
  if (isArgon2Hash(stored)) {
    try {
      return await argon2.verify(stored, String(password));
    } catch {
      return false;
    }
  }
  try {
    return verifyScrypt(password, stored);
  } catch {
    return false;
  }
}

function needsRehash(stored) {
  return !isArgon2Hash(stored);
}

// Hash usado para igualar o tempo de resposta quando o e-mail nao existe.
const DUMMY_HASH = hashPassword('senha-ficticia-para-tempo-constante');

function validatePassword(password, { email = '', name = '' } = {}) {
  const value = String(password || '');
  if (value.length < MIN_PASSWORD_LENGTH) {
    return `A senha deve ter pelo menos ${MIN_PASSWORD_LENGTH} caracteres`;
  }
  if (value.length > MAX_PASSWORD_LENGTH) {
    return `A senha deve ter no maximo ${MAX_PASSWORD_LENGTH} caracteres`;
  }
  if (!/[A-Za-z]/.test(value) || !/\d/.test(value)) {
    return 'A senha deve combinar letras e numeros';
  }
  if (/\s/.test(value)) {
    return 'A senha nao pode conter espacos';
  }
  if (COMMON_PASSWORDS.has(value.toLowerCase())) {
    return 'Esta senha e muito comum; escolha outra';
  }
  const localPart = String(email || '').split('@')[0].toLowerCase();
  if (localPart.length >= 4 && value.toLowerCase().includes(localPart)) {
    return 'A senha nao pode conter o e-mail';
  }
  const normalizedName = String(name || '').trim().toLowerCase();
  if (normalizedName.length >= 4 && value.toLowerCase().includes(normalizedName)) {
    return 'A senha nao pode conter o nome do usuario';
  }
  return null;
}

function generateTemporaryPassword() {
  // 14 caracteres com letras maiusculas/minusculas, numeros e simbolo seguro.
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789';
  const bytes = randomBytes(16);
  let value = '';
  for (let i = 0; i < 12; i += 1) value += alphabet[bytes[i] % alphabet.length];
  return `Sx${value}7!`;
}

function hashToken(token) {
  return createHash('sha256').update(String(token)).digest('hex');
}

function parseCookies(header) {
  const out = {};
  for (const part of String(header || '').split(';')) {
    const idx = part.indexOf('=');
    if (idx < 0) continue;
    const key = part.slice(0, idx).trim();
    if (key) out[key] = decodeURIComponent(part.slice(idx + 1).trim());
  }
  return out;
}

function extractToken(req) {
  const cookies = parseCookies(req.headers?.cookie);
  if (cookies[COOKIE_NAME]) return cookies[COOKIE_NAME];
  const auth = String(req.headers?.authorization || '');
  if (auth.toLowerCase().startsWith('bearer ')) return auth.slice(7).trim();
  return null;
}

function isTotpEnabled(user) {
  return Number(user?.totp_enabled) === 1 || user?.totp_enabled === true;
}

function isMustChangePassword(user) {
  return Number(user?.must_change_password) === 1 || user?.must_change_password === true;
}

function isPwaAllowed(user) {
  return Number(user?.pwa_allowed) === 1 || user?.pwa_allowed === true;
}

function isDeveloperEmail(email) {
  return String(email || '').trim().toLowerCase() === DEVELOPER_EMAIL;
}

// null/ausente significa acesso a todas as funcoes (compatibilidade com contas
// antigas). Uma lista JSON restringe as abas visiveis as chaves informadas.
function normalizeAllowedTabs(value) {
  if (value === null) return null;
  let list = value;
  if (typeof value === 'string') {
    const text = value.trim();
    if (!text) return null;
    try {
      list = JSON.parse(text);
    } catch {
      return null;
    }
  }
  if (!Array.isArray(list)) return null;
  const picked = new Set();
  for (const item of list) {
    const key = String(item || '').trim();
    if (PANEL_TAB_SET.has(key)) picked.add(key);
  }
  return PANEL_TABS.filter(key => picked.has(key));
}

function publicUser(user) {
  const developer = isDeveloperEmail(user.email);
  return {
    id: user.id,
    email: user.email,
    name: user.name || '',
    role: user.role || 'viewer',
    tenantId: user.tenant_id || user.tenantId || 'default',
    totpEnabled: isTotpEnabled(user),
    mustChangePassword: isMustChangePassword(user),
    isDeveloper: developer,
    allowedTabs: developer ? null : normalizeAllowedTabs(user.allowed_tabs ?? user.allowedTabs),
    pwaAllowed: developer || isPwaAllowed(user),
    lastLoginAt: user.last_login_at || null,
    lockedUntil: user.locked_until || null,
    createdAt: user.created_at || null
  };
}

function userTenant(user) {
  return String(user?.tenant_id || user?.tenantId || 'default');
}

function createAuth({ db } = {}) {
  if (!db) throw new Error('createAuth exige um banco com as funcoes de usuario');

  const publicPaths = new Set(['/api/auth/login', '/api/health']);
  let securityHook = null;

  function setSecurityHook(hook) {
    securityHook = typeof hook === 'function' ? hook : null;
  }

  function notifySecurity(event, fields = {}, req = null) {
    if (!securityHook) return;
    try {
      const requestPath = String(req?.originalUrl || req?.url || fields.path || '').split('?')[0];
      const result = securityHook(event, {
        ...fields,
        ip: fields.ip || String(req?.ip || ''),
        method: fields.method || req?.method || '',
        path: fields.path || requestPath,
        userAgent: fields.userAgent || String(req?.headers?.['user-agent'] || ''),
        tenantId: fields.tenantId || req?.tenantId || 'default'
      });
      if (result && typeof result.catch === 'function') result.catch(() => {});
    } catch (error) {
      log('warn', 'auth.security_hook_failed', { error: error?.message || String(error) });
    }
  }

  const loginLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    limit: LOGIN_RATE_LIMIT,
    standardHeaders: 'draft-8',
    legacyHeaders: false,
    skipSuccessfulRequests: true,
    handler: (req, res) => {
      notifySecurity('rate_limited', {
        ip: String(req.ip || ''),
        method: req.method,
        path: String(req.originalUrl || req.url || '').split('?')[0]
      }, req);
      return res.status(429).json({
        codigo: 'RATE_LIMITED',
        erro: 'Muitas tentativas de login. Aguarde alguns minutos e tente novamente.'
      });
    }
  });

  async function resolveUser(token) {
    if (!token) return null;
    const user = await db.getSessionByToken(hashToken(token));
    return user || null;
  }

  async function updateUser(id, fields) {
    if (typeof db.updateUser !== 'function') return null;
    return db.updateUser(id, fields);
  }

  async function revokeUserSessions(userId) {
    if (typeof db.deleteUserSessions === 'function') {
      await db.deleteUserSessions(userId);
      return true;
    }
    return false;
  }

  function isSecureRequest(req) {
    const forwarded = String(req.headers?.['x-forwarded-proto'] || '').split(',')[0].trim().toLowerCase();
    return Boolean(req.secure || forwarded === 'https' || process.env.VERCEL || process.env.COOKIE_SECURE === 'true');
  }

  function cookieHeader(req, value, maxAgeSeconds) {
    const parts = [
      `${COOKIE_NAME}=${encodeURIComponent(value)}`,
      'HttpOnly',
      'SameSite=Strict',
      'Path=/',
      `Max-Age=${maxAgeSeconds}`
    ];
    if (isSecureRequest(req)) parts.push('Secure');
    return parts.join('; ');
  }

  async function issueSession(req, res, user) {
    const token = randomUUID() + randomUUID();
    const expiresAt = new Date(Date.now() + SESSION_TTL_HOURS * 3600000).toISOString();
    await db.createSessionToken(user.id, hashToken(token), expiresAt);
    res.setHeader('Set-Cookie', cookieHeader(req, token, SESSION_TTL_HOURS * 3600));
  }

  async function checkTotp(secret, token) {
    const code = String(token || '').trim();
    if (!secret || !/^\d{6}$/.test(code)) return false;
    try {
      const { verify: verifyTotp } = await loadOtplib();
      const result = await verifyTotp({ secret, token: code });
      return Boolean(result?.valid);
    } catch {
      return false;
    }
  }

  function isAdmin(req) {
    return req.user?.role === 'admin';
  }

  function isDeveloper(req) {
    return isAdmin(req) && isDeveloperEmail(req.user?.email);
  }

  function forbid(res, req = null) {
    if (req) {
      notifySecurity('access_denied', {
        ip: String(req.ip || ''),
        method: req.method,
        path: String(req.originalUrl || req.url || '').split('?')[0],
        email: req.user?.email || '',
        userId: req.user?.id || '',
        metadata: { role: req.user?.role || '' }
      }, req);
    }
    return res.status(403).json({ codigo: 'FORBIDDEN', erro: 'Somente administradores' });
  }

  // Auditoria de eventos de autenticacao. Bancos mockados em testes podem nao
  // implementar addAuthEvent/listAuthEvents; nesse caso a auditoria e ignorada
  // sem interromper o fluxo de login. O hook do bot SECURITY recebe o evento
  // mesmo quando o banco nao persiste a trilha.
  async function recordAudit(req, event, fields = {}) {
    const tenantId = fields.tenantId || req?.tenantId || 'default';
    const auditFields = {
      ...fields,
      tenantId,
      email: fields.email || req?.user?.email || '',
      userId: fields.userId || req?.user?.id || '',
      ip: fields.ip || String(req?.ip || '').slice(0, 100),
      userAgent: fields.userAgent || String(req?.headers?.['user-agent'] || '').slice(0, 500)
    };
    notifySecurity(event, auditFields, req);
    try {
      if (typeof db.addAuthEvent !== 'function') return;
      await db.addAuthEvent({
        tenantId,
        email: auditFields.email,
        userId: auditFields.userId,
        event,
        ip: auditFields.ip,
        userAgent: auditFields.userAgent,
        success: fields.success === true
      }, tenantId);
    } catch (error) {
      log('warn', 'auth.audit_failed', { event, error: error?.message || String(error) });
    }
  }

  async function middleware(req, res, next) {
    try {
      const requestPath = String(req.originalUrl || req.path || '').split('?')[0];
      if (publicPaths.has(requestPath)) return next();
      const token = extractToken(req);
      const user = await resolveUser(token);
      if (!user) {
        if (token) {
          notifySecurity('invalid_session', {
            ip: String(req.ip || ''),
            method: req.method,
            path: requestPath,
            userAgent: String(req.headers?.['user-agent'] || '')
          }, req);
        }
        return res.status(401).json({ codigo: 'UNAUTHORIZED', erro: 'Sessao invalida ou expirada' });
      }
      const mustChangePassword = isMustChangePassword(user);
      if (mustChangePassword) {
        const method = String(req.method || '').toUpperCase();
        const allowed = (method === 'GET' && requestPath === '/api/auth/me') ||
          (method === 'POST' && [
            '/api/auth/password', '/api/auth/logout', '/api/auth/logout-all'
          ].includes(requestPath));
        if (!allowed) {
          return res.status(403).json({
            codigo: 'PASSWORD_CHANGE_REQUIRED',
            erro: 'Altere sua senha inicial para continuar'
          });
        }
      }
      const developer = isDeveloperEmail(user.email);
      req.user = {
        id: user.id,
        email: user.email,
        role: user.role,
        name: user.name,
        tenantId: user.tenant_id || 'default',
        totpEnabled: isTotpEnabled(user),
        mustChangePassword,
        isDeveloper: developer,
        allowedTabs: developer ? null : normalizeAllowedTabs(user.allowed_tabs),
        pwaAllowed: developer || isPwaAllowed(user)
      };
      req.tenantId = user.tenant_id || 'default';
      return next();
    } catch (error) {
      log('error', 'auth.middleware_failed', { error });
      return res.status(500).json({ codigo: 'AUTH_ERROR', erro: 'Falha na autenticacao' });
    }
  }

  async function socketAuthorize(socket) {
    const token = socket.handshake?.auth?.token || parseCookies(socket.handshake?.headers?.cookie)[COOKIE_NAME];
    const user = await resolveUser(token);
    if (!user) throw new Error('Nao autorizado');
    if (isMustChangePassword(user)) throw new Error('Troque a senha inicial para continuar');
    return { tenantId: user.tenant_id || 'default', user: { id: user.id, email: user.email, role: user.role } };
  }

  function registerRoutes(app) {
    app.post('/api/auth/login', loginLimiter, async (req, res) => {
      try {
        const email = String(req.body?.email || '').trim().toLowerCase();
        const password = String(req.body?.password || '');
        const totp = String(req.body?.totp || '').trim();
        if (!email || !password) {
          return res.status(400).json({ codigo: 'VALIDATION_ERROR', erro: 'Email e senha obrigatorios' });
        }

        const user = await db.getUserByEmail(email);
        if (!user) {
          // Gasta o mesmo tempo de um hash real para nao revelar e-mails cadastrados.
          await verifyPassword(password, DUMMY_HASH);
          log('warn', 'auth.login_failed', { email });
          await recordAudit(req, 'login_failed', { email, success: false });
          return res.status(401).json({ codigo: 'INVALID_CREDENTIALS', erro: 'Credenciais invalidas' });
        }

        const lockedUntilMs = Date.parse(user.locked_until || '');
        if (Number.isFinite(lockedUntilMs) && lockedUntilMs > Date.now()) {
          const seconds = Math.ceil((lockedUntilMs - Date.now()) / 1000);
          res.setHeader('Retry-After', String(seconds));
          await recordAudit(req, 'login_blocked', {
            email, userId: user.id, tenantId: userTenant(user), success: false
          });
          return res.status(423).json({
            codigo: 'ACCOUNT_LOCKED',
            erro: `Conta temporariamente bloqueada. Tente novamente em ${Math.ceil(seconds / 60)} minuto(s).`,
            retryAfterSeconds: seconds
          });
        }

        const previousFailures = Number(user.failed_attempts) || 0;
        const passwordOk = await verifyPassword(password, user.password_hash);
        if (!passwordOk) {
          const attempts = (Number(user.failed_attempts) || 0) + 1;
          const lockedUntil = attempts >= MAX_FAILED_ATTEMPTS
            ? new Date(Date.now() + LOCK_MINUTES * 60000).toISOString()
            : null;
          await updateUser(user.id, lockedUntil
            ? { failed_attempts: attempts, locked_until: lockedUntil }
            : { failed_attempts: attempts });
          log('warn', 'auth.login_failed', { email });
          await recordAudit(req, 'login_failed', {
            email, userId: user.id, tenantId: userTenant(user), success: false
          });
          if (lockedUntil) {
            await recordAudit(req, 'account_locked', {
              email, userId: user.id, tenantId: userTenant(user), success: false
            });
            res.setHeader('Retry-After', String(LOCK_MINUTES * 60));
            return res.status(423).json({
              codigo: 'ACCOUNT_LOCKED',
              erro: `Muitas tentativas. Conta bloqueada por ${LOCK_MINUTES} minutos.`,
              retryAfterSeconds: LOCK_MINUTES * 60
            });
          }
          return res.status(401).json({ codigo: 'INVALID_CREDENTIALS', erro: 'Credenciais invalidas' });
        }

        if (isTotpEnabled(user)) {
          if (!totp) return res.status(200).json({ requires2fa: true });
          if (!(await checkTotp(user.totp_secret, totp))) {
            await recordAudit(req, 'login_2fa_failed', {
              email, userId: user.id, tenantId: userTenant(user), success: false
            });
            return res.status(401).json({
              codigo: 'INVALID_2FA',
              erro: 'Codigo de verificacao invalido',
              requires2fa: true
            });
          }
        }

        const updates = {
          failed_attempts: 0,
          locked_until: null,
          last_login_at: new Date().toISOString()
        };
        // Migra automaticamente hashes scrypt antigos para argon2id no login.
        if (needsRehash(user.password_hash)) {
          updates.password_hash = await hashPasswordAsync(password);
        }
        await updateUser(user.id, updates);

        await issueSession(req, res, user);
        log('info', 'auth.login', { email, tenantId: user.tenant_id });
        await recordAudit(req, 'login_success', {
          email, userId: user.id, tenantId: userTenant(user), success: true
        });
        if (previousFailures > 0) {
          await recordAudit(req, 'login_after_failures', {
            email, userId: user.id, tenantId: userTenant(user), success: true, failures: previousFailures
          });
        }
        return res.json({
          ok: true,
          user: publicUser({ ...user, ...updates })
        });
      } catch (error) {
        log('error', 'auth.login_error', { error });
        return res.status(500).json({ codigo: 'AUTH_ERROR', erro: 'Falha ao entrar' });
      }
    });

    app.post('/api/auth/logout', async (req, res) => {
      const token = extractToken(req);
      if (token) await db.deleteSessionToken(hashToken(token));
      res.setHeader('Set-Cookie', cookieHeader(req, '', 0));
      return res.json({ ok: true });
    });

    app.get('/api/auth/me', (req, res) => res.json({ user: req.user || null, required: true }));

    // Encerra todas as sessoes do usuario, inclusive a atual.
    app.post('/api/auth/logout-all', async (req, res) => {
      try {
        await revokeUserSessions(req.user.id);
        res.setHeader('Set-Cookie', cookieHeader(req, '', 0));
        return res.json({ ok: true });
      } catch (error) {
        return res.status(500).json({ codigo: 'AUTH_ERROR', erro: error.message });
      }
    });

    // Troca a propria senha: exige a atual e derruba as outras sessoes.
    app.post('/api/auth/password', async (req, res) => {
      try {
        const currentPassword = String(req.body?.currentPassword || '');
        const newPassword = String(req.body?.newPassword || '');
        const user = await db.getUserById(req.user.id);
        if (!user) return res.status(404).json({ codigo: 'NOT_FOUND', erro: 'Usuario nao encontrado' });
        if (!(await verifyPassword(currentPassword, user.password_hash))) {
          return res.status(400).json({ codigo: 'INVALID_CURRENT_PASSWORD', erro: 'Senha atual incorreta' });
        }
        const problem = validatePassword(newPassword, { email: user.email, name: user.name });
        if (problem) return res.status(400).json({ codigo: 'VALIDATION_ERROR', erro: problem });
        if (await verifyPassword(newPassword, user.password_hash)) {
          return res.status(400).json({ codigo: 'VALIDATION_ERROR', erro: 'A nova senha deve ser diferente da atual' });
        }
        await updateUser(user.id, {
          password_hash: await hashPasswordAsync(newPassword),
          password_changed_at: new Date().toISOString(),
          must_change_password: 0,
          failed_attempts: 0,
          locked_until: null
        });
        await revokeUserSessions(user.id);
        await issueSession(req, res, user);
        log('info', 'auth.password_changed', { userId: user.id });
        await recordAudit(req, 'password_changed', {
          email: user.email, userId: user.id, tenantId: userTenant(user), success: true
        });
        return res.json({ ok: true });
      } catch (error) {
        log('error', 'auth.password_change_failed', { error });
        return res.status(500).json({ codigo: 'AUTH_ERROR', erro: 'Falha ao alterar a senha' });
      }
    });

    // ---- 2FA (TOTP) ----
    app.post('/api/auth/2fa/setup', async (req, res) => {
      try {
        const user = await db.getUserById(req.user.id);
        if (!user) return res.status(404).json({ codigo: 'NOT_FOUND', erro: 'Usuario nao encontrado' });
        if (isTotpEnabled(user)) {
          return res.status(409).json({ codigo: 'TOTP_ALREADY_ENABLED', erro: 'Desative o 2FA antes de gerar um novo codigo' });
        }
        const { generateSecret, generateURI } = await loadOtplib();
        const secret = generateSecret();
        const otpauth = generateURI({ issuer: TOTP_ISSUER, label: user.email, secret });
        const qr = await QRCode.toDataURL(otpauth, { width: 220, margin: 1 });
        await updateUser(user.id, { totp_secret: secret, totp_enabled: 0 });
        return res.json({ ok: true, secret, otpauth, qr });
      } catch (error) {
        return res.status(500).json({ codigo: 'AUTH_ERROR', erro: error.message });
      }
    });

    app.post('/api/auth/2fa/enable', async (req, res) => {
      try {
        const user = await db.getUserById(req.user.id);
        if (!user?.totp_secret) {
          return res.status(400).json({ codigo: 'TOTP_NOT_SETUP', erro: 'Gere o QR Code do 2FA antes de ativar' });
        }
        if (!(await checkTotp(user.totp_secret, req.body?.code))) {
          return res.status(400).json({ codigo: 'INVALID_2FA', erro: 'Codigo de verificacao invalido' });
        }
        await updateUser(user.id, { totp_enabled: 1 });
        log('info', 'auth.2fa_enabled', { userId: user.id });
        await recordAudit(req, '2fa_enabled', {
          email: user.email, userId: user.id, tenantId: userTenant(user), success: true
        });
        return res.json({ ok: true, totpEnabled: true });
      } catch (error) {
        return res.status(500).json({ codigo: 'AUTH_ERROR', erro: error.message });
      }
    });

    app.post('/api/auth/2fa/disable', async (req, res) => {
      try {
        const user = await db.getUserById(req.user.id);
        if (!user) return res.status(404).json({ codigo: 'NOT_FOUND', erro: 'Usuario nao encontrado' });
        if (!(await verifyPassword(String(req.body?.password || ''), user.password_hash))) {
          return res.status(400).json({ codigo: 'INVALID_CURRENT_PASSWORD', erro: 'Senha atual incorreta' });
        }
        await updateUser(user.id, { totp_enabled: 0, totp_secret: null });
        log('info', 'auth.2fa_disabled', { userId: user.id });
        await recordAudit(req, '2fa_disabled', {
          email: user.email, userId: user.id, tenantId: userTenant(user), success: true
        });
        return res.json({ ok: true, totpEnabled: false });
      } catch (error) {
        return res.status(500).json({ codigo: 'AUTH_ERROR', erro: error.message });
      }
    });

    // ---- Gestao de usuarios (somente admin, restrita ao proprio tenant) ----
    app.post('/api/auth/register', async (req, res) => {
      if (!isAdmin(req)) return forbid(res, req);
      try {
        const email = String(req.body?.email || '').trim().toLowerCase();
        const name = String(req.body?.name || '').trim().slice(0, 120);
        if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
          return res.status(400).json({ codigo: 'VALIDATION_ERROR', erro: 'Email invalido' });
        }
        let password = String(req.body?.password || '');
        let temporaryPassword = null;
        if (!password) {
          password = generateTemporaryPassword();
          temporaryPassword = password;
        }
        const problem = validatePassword(password, { email, name });
        if (problem) return res.status(400).json({ codigo: 'VALIDATION_ERROR', erro: problem });
        if (await db.getUserByEmail(email)) {
          return res.status(409).json({ codigo: 'CONFLICT', erro: 'Email ja cadastrado' });
        }
        const role = req.body?.role === 'viewer' ? 'viewer' : 'admin';
        const user = await db.createUser({
          id: randomUUID(),
          tenantId: req.tenantId || 'default',
          email,
          name,
          password_hash: await hashPasswordAsync(password),
          role
        });
        log('info', 'auth.user_created', { email, tenantId: user.tenant_id });
        await recordAudit(req, 'user_created', {
          email, userId: user.id, tenantId: user.tenant_id, success: true
        });
        return res.status(201).json({
          user: publicUser(user),
          ...(temporaryPassword ? { temporaryPassword } : {})
        });
      } catch (error) {
        return res.status(500).json({ codigo: 'AUTH_ERROR', erro: error.message });
      }
    });

    app.get('/api/auth/users', async (req, res) => {
      if (!isAdmin(req)) return forbid(res, req);
      try {
        const all = await db.listUsers();
        const tenantId = String(req.tenantId || 'default');
        return res.json(all.filter(user => userTenant(user) === tenantId).map(publicUser));
      } catch (error) {
        return res.status(500).json({ codigo: 'AUTH_ERROR', erro: error.message });
      }
    });

    app.patch('/api/auth/users/:id', async (req, res) => {
      if (!isAdmin(req)) return forbid(res, req);
      try {
        const user = await db.getUserById(req.params.id);
        if (!user || userTenant(user) !== String(req.tenantId || 'default')) {
          return res.status(404).json({ codigo: 'NOT_FOUND', erro: 'Usuario nao encontrado' });
        }
        const fields = {};
        if (typeof req.body?.name === 'string') fields.name = req.body.name.trim().slice(0, 120);
        if (req.body?.role !== undefined) {
          if (!['admin', 'viewer'].includes(req.body.role)) {
            return res.status(400).json({ codigo: 'VALIDATION_ERROR', erro: 'Papel deve ser admin ou viewer' });
          }
          if (req.body.role === 'viewer' && user.role === 'admin') {
            const all = await db.listUsers();
            const admins = all.filter(item => userTenant(item) === userTenant(user) && item.role === 'admin');
            if (admins.length <= 1) {
              return res.status(400).json({ codigo: 'LAST_ADMIN', erro: 'Nao e possivel rebaixar o ultimo administrador' });
            }
          }
          fields.role = req.body.role;
        }
        if (!Object.keys(fields).length) {
          return res.status(400).json({ codigo: 'VALIDATION_ERROR', erro: 'Informe nome ou papel para atualizar' });
        }
        const updated = await updateUser(user.id, fields);
        return res.json({ ok: true, user: publicUser(updated || { ...user, ...fields }) });
      } catch (error) {
        return res.status(500).json({ codigo: 'AUTH_ERROR', erro: error.message });
      }
    });

    // Redefinicao de senha pelo administrador: nao exige a senha antiga e derruba sessoes.
    app.post('/api/auth/users/:id/password', async (req, res) => {
      if (!isAdmin(req)) return forbid(res, req);
      try {
        const user = await db.getUserById(req.params.id);
        if (!user || userTenant(user) !== String(req.tenantId || 'default')) {
          return res.status(404).json({ codigo: 'NOT_FOUND', erro: 'Usuario nao encontrado' });
        }
        let password = String(req.body?.password || '');
        let temporaryPassword = null;
        if (!password) {
          password = generateTemporaryPassword();
          temporaryPassword = password;
        }
        const problem = validatePassword(password, { email: user.email, name: user.name });
        if (problem) return res.status(400).json({ codigo: 'VALIDATION_ERROR', erro: problem });
        await updateUser(user.id, {
          password_hash: await hashPasswordAsync(password),
          password_changed_at: new Date().toISOString(),
          failed_attempts: 0,
          locked_until: null
        });
        await revokeUserSessions(user.id);
        log('info', 'auth.password_reset', { userId: user.id, by: req.user.id });
        await recordAudit(req, 'password_reset', {
          email: user.email, userId: user.id, tenantId: userTenant(user), success: true
        });
        return res.json({ ok: true, ...(temporaryPassword ? { temporaryPassword } : {}) });
      } catch (error) {
        return res.status(500).json({ codigo: 'AUTH_ERROR', erro: error.message });
      }
    });

    // Senha inicial/padrao definida somente pelo desenvolvedor. O usuario
    // entra com ela, mas fica obrigado a cadastrar uma nova senha no primeiro acesso.
    app.post('/api/auth/users/:id/initial-password', async (req, res) => {
      if (!isDeveloper(req)) {
        notifySecurity('access_denied', {
          ip: String(req.ip || ''),
          method: req.method,
          path: String(req.originalUrl || req.url || '').split('?')[0],
          email: req.user?.email || '',
          userId: req.user?.id || '',
          metadata: { role: req.user?.role || '', feature: 'initial-password' }
        }, req);
        return res.status(403).json({
          codigo: 'FORBIDDEN',
          erro: 'Somente o desenvolvedor pode definir a senha inicial'
        });
      }
      try {
        const user = await db.getUserById(req.params.id);
        if (!user || userTenant(user) !== String(req.tenantId || 'default')) {
          return res.status(404).json({ codigo: 'NOT_FOUND', erro: 'Usuario nao encontrado' });
        }
        const password = String(req.body?.password ?? req.body?.initialPassword ?? '');
        if (!password) {
          return res.status(400).json({ codigo: 'VALIDATION_ERROR', erro: 'Informe a senha inicial/padrao' });
        }
        const problem = validatePassword(password, { email: user.email, name: user.name });
        if (problem) return res.status(400).json({ codigo: 'VALIDATION_ERROR', erro: problem });
        const fields = {
          password_hash: await hashPasswordAsync(password),
          password_changed_at: new Date().toISOString(),
          must_change_password: 1,
          failed_attempts: 0,
          locked_until: null
        };
        const updated = await updateUser(user.id, fields);
        await revokeUserSessions(user.id);
        log('info', 'auth.initial_password_set', { userId: user.id, by: req.user.id });
        await recordAudit(req, 'initial_password_set', {
          email: user.email, userId: user.id, tenantId: userTenant(user), success: true
        });
        return res.json({
          ok: true,
          mustChangePassword: true,
          user: publicUser(updated || { ...user, ...fields })
        });
      } catch (error) {
        return res.status(500).json({ codigo: 'AUTH_ERROR', erro: error.message });
      }
    });

    // Funcoes visiveis no painel: somente o desenvolvedor configura por usuario.
    app.put('/api/auth/users/:id/permissions', async (req, res) => {
      if (!isDeveloper(req)) {
        notifySecurity('access_denied', {
          ip: String(req.ip || ''),
          method: req.method,
          path: String(req.originalUrl || req.url || '').split('?')[0],
          email: req.user?.email || '',
          userId: req.user?.id || '',
          metadata: { role: req.user?.role || '', feature: 'permissions' }
        }, req);
        return res.status(403).json({
          codigo: 'FORBIDDEN',
          erro: 'Somente o desenvolvedor pode definir as funções visíveis'
        });
      }
      try {
        const user = await db.getUserById(req.params.id);
        if (!user || userTenant(user) !== String(req.tenantId || 'default')) {
          return res.status(404).json({ codigo: 'NOT_FOUND', erro: 'Usuario nao encontrado' });
        }
        const body = req.body || {};
        let allowedTabs;
        if (body.allowedTabs === null || body.all === true) {
          allowedTabs = null;
        } else {
          if (!Array.isArray(body.allowedTabs)) {
            return res.status(400).json({ codigo: 'VALIDATION_ERROR', erro: 'Informe a lista de funções permitidas' });
          }
          allowedTabs = normalizeAllowedTabs(body.allowedTabs);
          if (!allowedTabs || !allowedTabs.length) {
            return res.status(400).json({ codigo: 'VALIDATION_ERROR', erro: 'Selecione ao menos uma função válida' });
          }
          if (isDeveloperEmail(user.email)) {
            return res.status(400).json({
              codigo: 'VALIDATION_ERROR',
              erro: 'A conta do desenvolvedor sempre tem acesso a todas as funções'
            });
          }
        }
        const fields = { allowed_tabs: allowedTabs ? JSON.stringify(allowedTabs) : null };
        const updated = await updateUser(user.id, fields);
        log('info', 'auth.permissions_updated', { userId: user.id, by: req.user.id, tabs: allowedTabs });
        await recordAudit(req, 'permissions_updated', {
          email: user.email, userId: user.id, tenantId: userTenant(user), success: true
        });
        return res.json({ ok: true, user: publicUser(updated || { ...user, ...fields }) });
      } catch (error) {
        return res.status(500).json({ codigo: 'AUTH_ERROR', erro: error.message });
      }
    });

    // Download/instalacao como app PWA: somente o desenvolvedor autoriza cada usuario.
    app.put('/api/auth/users/:id/pwa', async (req, res) => {
      if (!isDeveloper(req)) {
        notifySecurity('access_denied', {
          ip: String(req.ip || ''),
          method: req.method,
          path: String(req.originalUrl || req.url || '').split('?')[0],
          email: req.user?.email || '',
          userId: req.user?.id || '',
          metadata: { role: req.user?.role || '', feature: 'pwa-access' }
        }, req);
        return res.status(403).json({
          codigo: 'FORBIDDEN',
          erro: 'Somente o desenvolvedor pode autorizar o download do aplicativo'
        });
      }
      try {
        const user = await db.getUserById(req.params.id);
        if (!user || userTenant(user) !== String(req.tenantId || 'default')) {
          return res.status(404).json({ codigo: 'NOT_FOUND', erro: 'Usuario nao encontrado' });
        }
        const allowed = req.body?.allowed;
        if (typeof allowed !== 'boolean') {
          return res.status(400).json({ codigo: 'VALIDATION_ERROR', erro: 'Informe allowed como true ou false' });
        }
        if (isDeveloperEmail(user.email) && !allowed) {
          return res.status(400).json({
            codigo: 'VALIDATION_ERROR',
            erro: 'A conta do desenvolvedor sempre tem acesso ao aplicativo'
          });
        }
        const fields = { pwa_allowed: allowed ? 1 : 0 };
        const updated = await updateUser(user.id, fields);
        log('info', 'auth.pwa_access_updated', { userId: user.id, by: req.user.id, allowed });
        await recordAudit(req, 'pwa_access_updated', {
          email: user.email, userId: user.id, tenantId: userTenant(user), success: true
        });
        return res.json({ ok: true, user: publicUser(updated || { ...user, ...fields }) });
      } catch (error) {
        return res.status(500).json({ codigo: 'AUTH_ERROR', erro: error.message });
      }
    });

    app.post('/api/auth/users/:id/2fa/reset', async (req, res) => {
      if (!isAdmin(req)) return forbid(res, req);
      try {
        const user = await db.getUserById(req.params.id);
        if (!user || userTenant(user) !== String(req.tenantId || 'default')) {
          return res.status(404).json({ codigo: 'NOT_FOUND', erro: 'Usuario nao encontrado' });
        }
        await updateUser(user.id, { totp_enabled: 0, totp_secret: null });
        await recordAudit(req, '2fa_reset', {
          email: user.email, userId: user.id, tenantId: userTenant(user), success: true
        });
        return res.json({ ok: true });
      } catch (error) {
        return res.status(500).json({ codigo: 'AUTH_ERROR', erro: error.message });
      }
    });

    // Trilha de auditoria do tenant, somente leitura para administradores.
    app.get('/api/auth/audit', async (req, res) => {
      if (!isAdmin(req)) return forbid(res, req);
      try {
        if (typeof db.listAuthEvents !== 'function') return res.json([]);
        const parsed = Number.parseInt(String(req.query.limit ?? '100'), 10);
        const limit = Number.isFinite(parsed) ? Math.max(1, Math.min(parsed, 500)) : 100;
        const events = await db.listAuthEvents(req.tenantId || 'default', limit);
        return res.json(Array.isArray(events) ? events : []);
      } catch (error) {
        return res.status(500).json({ codigo: 'AUTH_ERROR', erro: error.message });
      }
    });

    app.delete('/api/auth/users/:id', async (req, res) => {
      if (!isAdmin(req)) return forbid(res, req);
      try {
        if (req.params.id === req.user.id) {
          return res.status(400).json({ codigo: 'VALIDATION_ERROR', erro: 'Nao e possivel excluir o proprio usuario' });
        }
        const user = await db.getUserById(req.params.id);
        if (!user || userTenant(user) !== String(req.tenantId || 'default')) {
          return res.status(404).json({ codigo: 'NOT_FOUND', erro: 'Usuario nao encontrado' });
        }
        if (user.role === 'admin') {
          const all = await db.listUsers();
          const admins = all.filter(item => userTenant(item) === userTenant(user) && item.role === 'admin');
          if (admins.length <= 1) {
            return res.status(400).json({ codigo: 'LAST_ADMIN', erro: 'Nao e possivel excluir o ultimo administrador' });
          }
        }
        if (typeof db.deleteUser !== 'function') {
          return res.status(500).json({ codigo: 'AUTH_ERROR', erro: 'Exclusao de usuario nao suportada pelo banco' });
        }
        await revokeUserSessions(user.id);
        await db.deleteUser(user.id);
        log('info', 'auth.user_deleted', { userId: user.id, by: req.user.id });
        await recordAudit(req, 'user_deleted', {
          email: user.email, userId: user.id, tenantId: userTenant(user), success: true
        });
        return res.json({ ok: true });
      } catch (error) {
        return res.status(500).json({ codigo: 'AUTH_ERROR', erro: error.message });
      }
    });
  }

  async function bootstrapAdmin() {
    const email = String(process.env.ADMIN_EMAIL || '').trim().toLowerCase();
    const password = String(process.env.ADMIN_PASSWORD || '');
    if (!email || !password) return false;
    if (await db.getUserByEmail(email)) return false;
    await db.createUser({
      id: randomUUID(),
      tenantId: process.env.ADMIN_TENANT || 'default',
      email,
      name: 'Administrador',
      password_hash: await hashPasswordAsync(password),
      role: 'admin'
    });
    log('info', 'auth.admin_created', { email, tenantId: process.env.ADMIN_TENANT || 'default' });
    return true;
  }

  return {
    middleware, registerRoutes, socketAuthorize, bootstrapAdmin,
    hashPassword, verifyPassword, COOKIE_NAME,
    setSecurityHook, notifySecurity
  };
}

module.exports = {
  createAuth,
  hashPassword,
  hashPasswordAsync,
  verifyPassword,
  validatePassword,
  hashToken,
  parseCookies,
  publicUser,
  isDeveloperEmail,
  isMustChangePassword,
  isPwaAllowed,
  normalizeAllowedTabs,
  DEVELOPER_EMAIL,
  PANEL_TABS,
  COOKIE_NAME
};
