'use strict';

// Bot de seguranca 24h do painel: observa eventos suspeitos, agrega falhas de
// login, persiste alertas, avisa o desenvolvedor em tempo real e por canais
// externos opcionais (webhook/WhatsApp).
const { randomUUID } = require('crypto');
const { log } = require('../logger');

const DEFAULT_WINDOW_MS = 15 * 60 * 1000;
const DEFAULT_DEDUPE_MS = 5 * 60 * 1000;
const DEFAULT_SCAN_INTERVAL_MS = 60 * 1000;
const DEFAULT_STATUS_THROTTLE_MS = 15 * 1000;
const BRUTE_FORCE_THRESHOLD = 5;
const MAX_FALLBACK_ALERTS = 500;

const THREATS = [
  {
    type: 'brute_force',
    severity: 'critical',
    title: 'Ataque de força bruta',
    description: '5 ou mais falhas de login do mesmo IP em 15 minutos.'
  },
  {
    type: 'account_locked',
    severity: 'high',
    title: 'Conta bloqueada por tentativas',
    description: 'Conta atingiu o limite de tentativas de senha e foi bloqueada temporariamente.'
  },
  {
    type: 'login_2fa_failed',
    severity: 'medium',
    title: 'Falha na verificação 2FA',
    description: 'Código de verificação em duas etapas inválido informado no login.'
  },
  {
    type: 'login_blocked',
    severity: 'medium',
    title: 'Login em conta bloqueada',
    description: 'Tentativa de entrar em uma conta temporariamente bloqueada.'
  },
  {
    type: 'login_after_failures',
    severity: 'high',
    title: 'Login após várias falhas',
    description: 'Login bem-sucedido após tentativas de senha incorretas.'
  },
  {
    type: 'csrf_blocked',
    severity: 'high',
    title: 'Requisição cross-site bloqueada',
    description: 'Escrita bloqueada pela proteção CSRF (origem diferente do painel).'
  },
  {
    type: 'rate_limited',
    severity: 'medium',
    title: 'Limite de requisições excedido',
    description: 'IP excedeu o limite de requisições permitidas pela API.'
  },
  {
    type: 'webhook_signature_invalid',
    severity: 'critical',
    title: 'Assinatura de webhook inválida',
    description: 'Webhook recebido com assinatura HMAC inválida ou ausente.'
  },
  {
    type: 'malicious_path',
    severity: 'high',
    title: 'Caminho malicioso acessado',
    description: 'Tentativa de acesso a caminhos típicos de invasão (WordPress, .env, .git etc.).'
  },
  {
    type: 'invalid_session',
    severity: 'medium',
    title: 'Sessão inválida apresentada',
    description: 'Cookie/token de sessão inválido ou expirado foi enviado à API.'
  },
  {
    type: 'access_denied',
    severity: 'medium',
    title: 'Acesso negado',
    description: 'Usuário tentou acessar uma função sem permissão.'
  }
];

const THREAT_BY_TYPE = new Map(THREATS.map(item => [item.type, item]));
const PATH_FINGERPRINT_TYPES = new Set([
  'csrf_blocked', 'rate_limited', 'webhook_signature_invalid',
  'malicious_path', 'invalid_session', 'access_denied'
]);
const AUTH_FINGERPRINT_TYPES = new Set([
  'account_locked', 'login_blocked', 'login_2fa_failed', 'login_after_failures'
]);

function normalizeIp(value) {
  return String(value || '').trim().slice(0, 100) || 'desconhecido';
}

function normalizePath(value) {
  return String(value || '').split('?')[0].trim().slice(0, 300);
}

function fingerprintFor(type, details = {}) {
  const ip = normalizeIp(details.ip);
  const email = String(details.email || '').trim().toLowerCase().slice(0, 320);
  const path = normalizePath(details.path);
  if (type === 'brute_force') {
    return ip !== 'desconhecido' ? `${type}:${ip}` : `${type}:${email || 'desconhecido'}`;
  }
  if (AUTH_FINGERPRINT_TYPES.has(type)) {
    return `${type}:${ip}:${email}`;
  }
  if (PATH_FINGERPRINT_TYPES.has(type)) {
    return `${type}:${ip}${email ? `:${email}` : ''}:${path}`;
  }
  return `${type}:${ip}:${email || path}`;
}

function normalizeAlert(row, fallbackTenantId = 'default') {
  if (!row || typeof row !== 'object') return row;
  let metadata = row.metadata;
  if (typeof metadata === 'string') {
    try { metadata = JSON.parse(metadata); } catch { metadata = {}; }
  }
  if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) metadata = {};
  return {
    id: row.id,
    tenantId: row.tenantId ?? row.tenant_id ?? fallbackTenantId,
    fingerprint: row.fingerprint || '',
    type: row.type,
    severity: row.severity || THREAT_BY_TYPE.get(row.type)?.severity || 'medium',
    title: row.title || THREAT_BY_TYPE.get(row.type)?.title || row.type,
    message: row.message || THREAT_BY_TYPE.get(row.type)?.description || '',
    ip: row.ip || '',
    email: row.email || '',
    userId: row.userId ?? row.user_id ?? '',
    path: row.path || '',
    method: row.method || '',
    userAgent: row.userAgent ?? row.user_agent ?? '',
    metadata,
    acked: row.acked === true || Number(row.acked) === 1,
    ackedAt: row.ackedAt ?? row.acked_at ?? null,
    ackedBy: row.ackedBy ?? row.acked_by ?? null,
    createdAt: row.createdAt ?? row.created_at ?? new Date().toISOString()
  };
}

function formatAlertMessage(alert) {
  const lines = [
    `[SECURITY] ${String(alert.severity || 'medium').toUpperCase()} - ${alert.title || alert.type}`,
    alert.message || '',
    alert.ip ? `IP: ${alert.ip}` : '',
    alert.email ? `E-mail: ${alert.email}` : '',
    alert.path ? `Caminho: ${alert.method ? `${alert.method} ` : ''}${alert.path}` : '',
    `Data: ${alert.createdAt || new Date().toISOString()}`
  ];
  return lines.filter(Boolean).join('\n');
}

function createSecurityBot(options = {}) {
  const db = options.db || null;
  const defaultTenantId = String(options.tenantId || 'default');
  const windowMs = Math.max(1000, Number(options.windowMs ?? DEFAULT_WINDOW_MS) || DEFAULT_WINDOW_MS);
  const dedupeWindowMs = Math.max(0, Number(options.dedupeWindowMs ?? process.env.SECURITY_DEDUPE_MS ?? DEFAULT_DEDUPE_MS) || DEFAULT_DEDUPE_MS);
  const scanIntervalMs = Math.max(5000, Number(options.scanIntervalMs ?? process.env.SECURITY_SCAN_INTERVAL_MS ?? DEFAULT_SCAN_INTERVAL_MS) || DEFAULT_SCAN_INTERVAL_MS);
  const webhookUrl = String(options.webhookUrl ?? process.env.SECURITY_ALERT_WEBHOOK_URL ?? '').trim();
  const whatsappTo = String(options.whatsappTo ?? process.env.SECURITY_ALERT_WHATSAPP_TO ?? '').trim();
  const sendWhatsapp = typeof options.sendWhatsapp === 'function' ? options.sendWhatsapp : null;

  let io = options.io || null;
  let timer = null;
  let schedulerActive = false;

  const fallbackAlerts = [];
  const recentFingerprints = new Map();
  const failureBuckets = new Map();
  const processedEvents = new Set();
  const lastScanByTenant = new Map();

  function pruneRecentFingerprints() {
    const cutoff = Date.now() - dedupeWindowMs;
    for (const [key, at] of recentFingerprints) {
      if (at < cutoff) recentFingerprints.delete(key);
    }
  }

  async function persistedRecentExists(tenantId, fingerprint) {
    if (typeof db?.listSecurityAlerts !== 'function') return false;
    try {
      const rows = await db.listSecurityAlerts(tenantId, { limit: 50, status: 'all' });
      const cutoff = Date.now() - dedupeWindowMs;
      return (Array.isArray(rows) ? rows : []).some(row => {
        const createdAt = Date.parse(row?.createdAt ?? row?.created_at ?? '');
        return row?.fingerprint === fingerprint && Number.isFinite(createdAt) && createdAt >= cutoff;
      });
    } catch {
      return false;
    }
  }

  function emitAlert(alert) {
    if (!io) return;
    try {
      if (typeof io.to === 'function') io.to(`tenant:${alert.tenantId}`).emit('security:alert', alert);
      else if (typeof io.emit === 'function') io.emit('security:alert', alert);
    } catch (error) {
      log('warn', 'security.socket_failed', { error: error?.message || String(error) });
    }
  }

  function notifyExternal(alert) {
    if (webhookUrl) {
      Promise.resolve().then(async () => {
        const signal = typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function'
          ? AbortSignal.timeout(5000)
          : undefined;
        const response = await fetch(webhookUrl, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ event: 'security.alert', alert }),
          signal
        });
        if (!response.ok) {
          log('warn', 'security.webhook_failed', { status: response.status });
        }
      }).catch(error => log('warn', 'security.webhook_failed', { error: error?.message || String(error) }));
    }
    if (whatsappTo && sendWhatsapp) {
      Promise.resolve()
        .then(() => sendWhatsapp(whatsappTo, formatAlertMessage(alert)))
        .catch(error => log('warn', 'security.whatsapp_failed', { error: error?.message || String(error) }));
    }
  }

  async function reportThreat(type, details = {}) {
    const definition = THREAT_BY_TYPE.get(type);
    if (!definition) return null;
    const tenantId = String(details.tenantId || defaultTenantId);
    const fingerprint = String(details.fingerprint || fingerprintFor(type, details)).slice(0, 320);
    const key = `${tenantId}:${fingerprint}`;
    pruneRecentFingerprints();
    const now = Date.now();
    const last = recentFingerprints.get(key);
    if (last !== undefined && now - last < dedupeWindowMs) return null;
    if (await persistedRecentExists(tenantId, fingerprint)) {
      recentFingerprints.set(key, now);
      return null;
    }
    recentFingerprints.set(key, now);

    const alert = {
      id: randomUUID(),
      tenantId,
      fingerprint,
      type,
      severity: ['critical', 'high', 'medium', 'low'].includes(details.severity) ? details.severity : definition.severity,
      title: details.title ? String(details.title).slice(0, 200) : definition.title,
      message: details.message ? String(details.message).slice(0, 1000) : definition.description,
      ip: String(details.ip || '').slice(0, 100),
      email: String(details.email || '').slice(0, 320),
      userId: String(details.userId || '').slice(0, 100),
      path: normalizePath(details.path),
      method: String(details.method || '').slice(0, 20),
      userAgent: String(details.userAgent || '').slice(0, 500),
      metadata: details.metadata && typeof details.metadata === 'object' && !Array.isArray(details.metadata)
        ? details.metadata
        : {},
      acked: false,
      ackedAt: null,
      ackedBy: null,
      createdAt: details.createdAt || new Date().toISOString()
    };

    let persisted = false;
    let stored = null;
    if (typeof db?.addSecurityAlert === 'function') {
      try {
        stored = await db.addSecurityAlert(alert, tenantId);
        persisted = true;
      } catch (error) {
        log('warn', 'security.persist_failed', { error: error?.message || String(error) });
      }
    }
    if (!persisted) {
      fallbackAlerts.push(alert);
      if (fallbackAlerts.length > MAX_FALLBACK_ALERTS) fallbackAlerts.splice(0, fallbackAlerts.length - MAX_FALLBACK_ALERTS);
    }
    const finalAlert = stored ? normalizeAlert(stored, tenantId) : alert;
    emitAlert(finalAlert);
    notifyExternal(finalAlert);
    log('warn', 'security.alert', {
      type: finalAlert.type,
      severity: finalAlert.severity,
      ip: finalAlert.ip,
      email: finalAlert.email,
      path: finalAlert.path,
      tenantId
    });
    return finalAlert;
  }

  async function handleEvent(rawEvent = {}, fallbackTenantId = defaultTenantId) {
    const event = String(rawEvent?.event || rawEvent?.type || '').trim();
    if (!event) return null;
    const tenantId = String(rawEvent.tenantId || fallbackTenantId || defaultTenantId);
    if (event === 'login_success') return null;
    if (event === 'login_failed') {
      const ip = normalizeIp(rawEvent.ip);
      const email = String(rawEvent.email || '').trim().toLowerCase();
      const key = `${tenantId}:${ip !== 'desconhecido' ? ip : email || 'desconhecido'}`;
      const now = Date.now();
      const eventTime = Date.parse(rawEvent.createdAt || '');
      const list = (failureBuckets.get(key) || []).filter(timestamp => timestamp >= now - windowMs);
      list.push(Number.isFinite(eventTime) ? eventTime : now);
      failureBuckets.set(key, list);
      if (list.length < BRUTE_FORCE_THRESHOLD) return null;
      return reportThreat('brute_force', {
        tenantId,
        ip: rawEvent.ip,
        email,
        metadata: { failures: list.length, windowMinutes: Math.round(windowMs / 60000) }
      });
    }
    if (!THREAT_BY_TYPE.has(event)) return null;
    const metadata = rawEvent.metadata && typeof rawEvent.metadata === 'object' && !Array.isArray(rawEvent.metadata)
      ? { ...rawEvent.metadata }
      : {};
    if (rawEvent.failures !== undefined) metadata.failures = rawEvent.failures;
    return reportThreat(event, {
      tenantId,
      ip: rawEvent.ip,
      email: rawEvent.email,
      userId: rawEvent.userId,
      userAgent: rawEvent.userAgent,
      path: rawEvent.path,
      method: rawEvent.method,
      metadata
    });
  }

  async function observe(eventOrType, details = {}) {
    const rawEvent = typeof eventOrType === 'string'
      ? { ...details, event: eventOrType }
      : { ...(eventOrType || {}) };
    return handleEvent(rawEvent, rawEvent.tenantId || details.tenantId || defaultTenantId);
  }

  async function scan({ tenantId = defaultTenantId, force = false, throttleMs = DEFAULT_STATUS_THROTTLE_MS } = {}) {
    const t = String(tenantId || defaultTenantId);
    const now = Date.now();
    const last = lastScanByTenant.get(t) || 0;
    if (!force && throttleMs > 0 && last && now - last < throttleMs) {
      return { scanned: 0, created: 0, events: 0, lastScanAt: new Date(last).toISOString(), throttled: true };
    }

    let events = [];
    if (typeof db?.listAuthEvents === 'function') {
      try {
        const listed = await db.listAuthEvents(t, 500);
        events = Array.isArray(listed) ? listed : [];
      } catch (error) {
        log('warn', 'security.scan_failed', { error: error?.message || String(error) });
      }
    }

    const cutoff = now - windowMs;
    const recent = events
      .filter(item => {
        const timestamp = Date.parse(item?.createdAt || '');
        return !Number.isFinite(timestamp) || timestamp >= cutoff;
      })
      .slice()
      .sort((a, b) => String(a.createdAt || '').localeCompare(String(b.createdAt || '')) || (Number(a.id) || 0) - (Number(b.id) || 0));

    let created = 0;
    const failureCounts = new Map();
    for (const item of recent) {
      const eventName = String(item?.event || '');
      if (eventName === 'login_failed') {
        const ip = normalizeIp(item.ip);
        const email = String(item.email || '').trim().toLowerCase();
        const key = ip !== 'desconhecido' ? ip : email || 'desconhecido';
        const bucket = failureCounts.get(key) || { ip: item.ip, email, count: 0 };
        bucket.count += 1;
        failureCounts.set(key, bucket);
        continue;
      }
      const eventKey = item.id !== undefined && item.id !== null ? `${eventName}:${item.id}` : null;
      if (eventKey && processedEvents.has(eventKey)) continue;
      if (eventKey) processedEvents.add(eventKey);
      const alert = await reportThreat(eventName, {
        tenantId: t,
        ip: item.ip,
        email: item.email,
        userId: item.userId,
        userAgent: item.userAgent,
        metadata: { eventId: item.id ?? null, source: 'auth_events' }
      });
      if (alert) created += 1;
    }
    for (const bucket of failureCounts.values()) {
      if (bucket.count < BRUTE_FORCE_THRESHOLD) continue;
      const alert = await reportThreat('brute_force', {
        tenantId: t,
        ip: bucket.ip,
        email: bucket.email,
        metadata: { failures: bucket.count, windowMinutes: Math.round(windowMs / 60000), source: 'auth_events' }
      });
      if (alert) created += 1;
    }
    if (processedEvents.size > 5000) {
      const keys = [...processedEvents].slice(-2000);
      processedEvents.clear();
      keys.forEach(key => processedEvents.add(key));
    }

    const finishedAt = new Date().toISOString();
    lastScanByTenant.set(t, Date.parse(finishedAt));
    return { scanned: events.length, created, events: recent.length, lastScanAt: finishedAt };
  }

  async function listAlerts({ tenantId = defaultTenantId, limit = 100, status = 'all' } = {}) {
    const t = String(tenantId || defaultTenantId);
    const max = Math.max(1, Math.min(Number(limit) || 100, 500));
    if (typeof db?.listSecurityAlerts === 'function') {
      try {
        const rows = await db.listSecurityAlerts(t, { limit: max, status });
        return (Array.isArray(rows) ? rows : []).map(row => normalizeAlert(row, t));
      } catch (error) {
        log('warn', 'security.list_failed', { error: error?.message || String(error) });
      }
    }
    return fallbackAlerts
      .filter(alert => alert.tenantId === t)
      .filter(alert => status === 'open' ? !alert.acked : status === 'acked' ? alert.acked : true)
      .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)))
      .slice(0, max)
      .map(alert => ({ ...alert, metadata: { ...alert.metadata } }));
  }

  async function ackAlert(id, { tenantId = defaultTenantId, userId = '' } = {}) {
    const t = String(tenantId || defaultTenantId);
    const alertId = String(id || '').trim();
    if (!alertId) return null;
    if (typeof db?.ackSecurityAlert === 'function') {
      try {
        const updated = await db.ackSecurityAlert(alertId, userId, t);
        return updated ? normalizeAlert(updated, t) : null;
      } catch (error) {
        log('warn', 'security.ack_failed', { error: error?.message || String(error) });
      }
    }
    const alert = fallbackAlerts.find(item => item.id === alertId && item.tenantId === t);
    if (!alert) return null;
    alert.acked = true;
    alert.ackedAt = new Date().toISOString();
    alert.ackedBy = userId || null;
    return { ...alert, metadata: { ...alert.metadata } };
  }

  async function ackAll({ tenantId = defaultTenantId, userId = '' } = {}) {
    const t = String(tenantId || defaultTenantId);
    if (typeof db?.ackAllSecurityAlerts === 'function') {
      try {
        const count = await db.ackAllSecurityAlerts(userId, t);
        return Number(count) || 0;
      } catch (error) {
        log('warn', 'security.ack_all_failed', { error: error?.message || String(error) });
      }
    }
    const now = new Date().toISOString();
    let count = 0;
    for (const alert of fallbackAlerts) {
      if (alert.tenantId !== t || alert.acked) continue;
      alert.acked = true;
      alert.ackedAt = now;
      alert.ackedBy = userId || null;
      count += 1;
    }
    return count;
  }

  async function getStatus({ tenantId = defaultTenantId } = {}) {
    const t = String(tenantId || defaultTenantId);
    const alerts = await listAlerts({ tenantId: t, limit: 500, status: 'all' });
    const open = alerts.filter(alert => !alert.acked);
    const serverless = Boolean(process.env.VERCEL);
    const last = lastScanByTenant.get(t);
    return {
      ok: true,
      mode: serverless ? 'serverless' : 'persistent',
      serverless,
      running: Boolean(serverless || schedulerActive),
      schedulerActive,
      tenantId: t,
      openAlerts: open.length,
      criticalOpen: open.filter(alert => alert.severity === 'critical').length,
      totalAlerts: alerts.length,
      ackedAlerts: alerts.filter(alert => alert.acked).length,
      lastScanAt: last ? new Date(last).toISOString() : null,
      channels: {
        dashboard: true,
        webhook: Boolean(webhookUrl),
        whatsapp: Boolean(whatsappTo && sendWhatsapp)
      },
      threats: THREATS.map(({ type, severity, title, description }) => ({ type, severity, title, description })),
      schedulerIntervalMs: scanIntervalMs,
      generatedAt: new Date().toISOString()
    };
  }

  function startScheduler() {
    if (process.env.VERCEL) return false;
    if (timer) return true;
    schedulerActive = true;
    const run = () => {
      scan({ tenantId: defaultTenantId, force: true })
        .catch(error => log('warn', 'security.scheduler_scan_failed', { error: error?.message || String(error) }));
    };
    timer = setInterval(run, scanIntervalMs);
    if (typeof timer.unref === 'function') timer.unref();
    run();
    return true;
  }

  function stopScheduler() {
    if (timer) clearInterval(timer);
    timer = null;
    schedulerActive = false;
  }

  function setIO(nextIO) {
    io = nextIO || null;
  }

  return {
    reportThreat,
    observe,
    scan,
    listAlerts,
    getStatus,
    ackAlert,
    ackAll,
    startScheduler,
    stopScheduler,
    setIO
  };
}

module.exports = {
  createSecurityBot,
  THREATS,
  fingerprintFor,
  formatAlertMessage,
  BRUTE_FORCE_THRESHOLD
};
