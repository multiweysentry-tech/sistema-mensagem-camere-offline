'use strict';

// Protecoes HTTP aplicadas a API: CSRF por Origin/Referer/Sec-Fetch-Site e
// rate limiting por instancia (best-effort no serverless, sem dependencia externa).
const { rateLimit } = require('express-rate-limit');

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

function requestPath(req) {
  return String(req.originalUrl || req.url || '').split('?')[0];
}

function normalizeHost(value) {
  return String(value || '').split(',')[0].trim().toLowerCase();
}

function parseUrlHost(value) {
  try {
    const url = new URL(String(value));
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
    return { host: url.host.toLowerCase(), protocol: url.protocol };
  } catch {
    return null;
  }
}

function csrfBlocked(res) {
  return res.status(403).json({
    codigo: 'CSRF_BLOCKED',
    erro: 'Origem da requisicao nao permitida'
  });
}

// Bloqueia escritas cross-site em /api. Requisicoes sem Origin/Referer/Sec-Fetch-Site
// (clientes HTTP, testes, webhooks) continuam permitidas; webhooks ficam de fora
// porque a autenticacao deles e a assinatura HMAC.
function createCsrfProtection({ excludedPaths = [], onBlocked } = {}) {
  const excluded = new Set(excludedPaths.map(path => String(path || '').split('?')[0]));
  return function csrfProtection(req, res, next) {
    if (SAFE_METHODS.has(req.method)) return next();
    const fullPath = requestPath(req);
    if (fullPath !== '/api' && !fullPath.startsWith('/api/')) return next();
    if (excluded.has(fullPath)) return next();

    const deny = () => {
      if (typeof onBlocked === 'function') {
        try {
          onBlocked({
            ip: String(req.ip || ''),
            method: req.method,
            path: fullPath,
            userAgent: String(req.headers?.['user-agent'] || '')
          });
        } catch { /* observador nao pode quebrar a protecao */ }
      }
      return csrfBlocked(res);
    };

    const expectedHost = normalizeHost(req.headers['x-forwarded-host']) || normalizeHost(req.headers.host);
    if (!expectedHost) return next();

    const forwardedProto = normalizeHost(req.headers['x-forwarded-proto']);
    const origin = String(req.headers.origin || '').trim();
    if (origin) {
      const parsed = parseUrlHost(origin);
      if (!parsed || parsed.host !== expectedHost) return deny();
      if (forwardedProto && parsed.protocol !== `${forwardedProto}:`) return deny();
    } else {
      const referer = String(req.headers.referer || '').trim();
      if (referer) {
        const parsed = parseUrlHost(referer);
        if (!parsed || parsed.host !== expectedHost) return deny();
        if (forwardedProto && parsed.protocol !== `${forwardedProto}:`) return deny();
      }
    }

    const fetchSite = String(req.headers['sec-fetch-site'] || '').trim().toLowerCase();
    if (fetchSite === 'cross-site') return deny();
    return next();
  };
}

const RATE_LIMITED_BODY = {
  codigo: 'RATE_LIMITED',
  erro: 'Muitas requisicoes. Aguarde alguns minutos e tente novamente.'
};

function rateLimitHandler(req, res) {
  return res.status(429).json(RATE_LIMITED_BODY);
}

function isWebhookPath(path) {
  return path === '/api/whatsapp/webhook' ||
    path.startsWith('/api/whatsapp/meta/webhook') ||
    path.startsWith('/api/whatsapp/datafy/webhook');
}

const SUSPICIOUS_PATH_PATTERNS = [
  /\/wp-(?:admin|content|includes)/i,
  /wp-login\.php/i,
  /xmlrpc\.php/i,
  /phpmyadmin/i,
  /adminer/i,
  /\/\.(?:env|git|svn|hg|htaccess|aws|ssh)(?:[\/?#]|$)/i,
  /\/etc\/passwd/i,
  /\/proc\/self/i,
  /(?:^|[\/\\])\.\.(?:[\/\\]|$)/,
  /%2e%2e/i,
  /%252e%252e/i,
  /\.(?:php\d?|phtml|asp|aspx|jsp|cgi)(?:$|[\/?#])/i
];

function isSuspiciousPath(value) {
  const raw = String(value || '').trim();
  if (!raw) return false;
  return SUSPICIOUS_PATH_PATTERNS.some(pattern => pattern.test(raw));
}

function isSensitivePath(path) {
  if (path.startsWith('/api/import/')) return true;
  if (path.startsWith('/api/bots/')) return true;
  if (path === '/api/noc/arquivos') return true;
  if (path === '/api/cameras/bulk') return true;
  if (path === '/api/auth/register') return true;
  if (path.startsWith('/api/auth/users')) return true;
  if (path === '/api/auth/password') return true;
  if (path.startsWith('/api/auth/2fa/')) return true;
  if (path === '/api/auth/logout-all') return true;
  if (path === '/api/security' || path.startsWith('/api/security/')) return true;
  if (path === '/api/pwa' || path.startsWith('/api/pwa/')) return true;
  return false;
}

function createRateLimiters(options = {}) {
  const windowMs = options.windowMs || Math.max(1000, Number.parseInt(process.env.API_RATE_LIMIT_WINDOW_MS, 10) || 5 * 60 * 1000);
  const generalMax = options.generalMax || Math.max(1, Number.parseInt(process.env.API_RATE_LIMIT_MAX, 10) || 600);
  const sensitiveMax = options.sensitiveMax || Math.max(1, Number.parseInt(process.env.API_SENSITIVE_RATE_LIMIT_MAX, 10) || 60);
  const onRateLimited = typeof options.onRateLimited === 'function' ? options.onRateLimited : null;
  const handler = (req, res) => {
    if (onRateLimited) {
      try {
        onRateLimited({
          ip: String(req.ip || ''),
          method: req.method,
          path: requestPath(req),
          userAgent: String(req.headers?.['user-agent'] || '')
        });
      } catch { /* observador nao pode quebrar o limite */ }
    }
    return rateLimitHandler(req, res);
  };

  const general = rateLimit({
    windowMs,
    limit: generalMax,
    standardHeaders: 'draft-8',
    legacyHeaders: false,
    skip: req => {
      const path = requestPath(req);
      return path === '/api/health' || isWebhookPath(path);
    },
    handler
  });

  const sensitive = rateLimit({
    windowMs,
    limit: sensitiveMax,
    standardHeaders: 'draft-8',
    legacyHeaders: false,
    skip: req => !isSensitivePath(requestPath(req)),
    handler
  });

  return { general, sensitive };
}

module.exports = {
  createCsrfProtection,
  createRateLimiters,
  isSensitivePath,
  isSuspiciousPath,
  RATE_LIMITED_BODY
};
