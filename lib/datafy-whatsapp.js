const { createMetaWhatsapp } = require('./meta-whatsapp');
const { datafySignatureIsValid } = require('./meta-webhook');
const { OPTION_BUTTONS } = require('../wa-options');

const DATAFY_API_BASE = 'https://cloud.datafyapi.com.br';
const DATAFY_MESSAGES_BASE = `${DATAFY_API_BASE}/v1`;

function isConfigured(env = process.env) {
  return Boolean(String(env.DATAFY_WA_ACCESS_TOKEN || '').trim());
}

function createDatafyWhatsapp(options = {}) {
  const env = options.env || process.env;
  const accessToken = String(options.accessToken || env.DATAFY_WA_ACCESS_TOKEN || '').trim();
  const phoneNumberId = String(options.phoneNumberId || env.DATAFY_WA_PHONE_NUMBER_ID || '').trim();
  const webhookSecret = String(options.webhookSecret || env.DATAFY_WA_WEBHOOK_SECRET || '').trim();
  const tenantId = String(options.tenantId || env.DATAFY_WA_TENANT_ID || 'default').trim();
  const templateName = String(options.templateName || env.DATAFY_WA_TEMPLATE_NAME || env.META_WA_TEMPLATE_NAME || '').trim();
  const templateLanguage = String(options.templateLanguage || env.DATAFY_WA_TEMPLATE_LANGUAGE || env.META_WA_TEMPLATE_LANGUAGE || 'pt_BR').trim();
  const fetchImpl = options.fetch || globalThis.fetch;
  if (!accessToken) throw new Error('DATAFY_WA_ACCESS_TOKEN é obrigatório para WHATSAPP_PROVIDER=datafy');
  if (typeof fetchImpl !== 'function') throw new Error('fetch indisponível neste runtime');

  const ACCOUNT_CACHE_MS = 60000;
  let accountCache = null;
  let accountFetchedAt = 0;
  let accountPromise = null;

  function upstreamError(response, body, fallback) {
    const mensagem = body.error?.message || body.message || fallback;
    const detalhe = body.error?.error_user_msg || body.error?.error_data?.details || body.error?.error_data?.reason;
    const error = new Error(detalhe ? `${mensagem} — ${detalhe}` : mensagem);
    error.status = response.status;
    error.datafyCode = body.statusCode || body.error?.code || null;
    return error;
  }

  async function fetchAccount() {
    const response = await fetchImpl(`${DATAFY_API_BASE}/me`, {
      headers: { Authorization: `Bearer ${accessToken}` },
      signal: AbortSignal.timeout(Number(env.DATAFY_WA_TIMEOUT_MS || (env.VERCEL ? 7000 : 15000)))
    });
    const body = await response.json().catch(() => ({}));
    if (!response.ok) {
      throw upstreamError(response, body, `Datafy API /me: HTTP ${response.status}`);
    }
    if (!body.phone_number_id) throw new Error('Datafy API /me não retornou phone_number_id');
    return {
      clienteId: body.cliente_id ? String(body.cliente_id) : null,
      phoneNumberId: String(body.phone_number_id),
      wabaId: body.waba_id ? String(body.waba_id) : null,
      businessId: body.business_id ? String(body.business_id) : null
    };
  }

  async function getAccount({ fresh = false } = {}) {
    if (!fresh && accountCache && Date.now() - accountFetchedAt < ACCOUNT_CACHE_MS) return accountCache;
    if (!accountPromise) {
      accountPromise = fetchAccount()
        .then(account => {
          accountCache = account;
          accountFetchedAt = Date.now();
          return account;
        })
        .finally(() => { accountPromise = null; });
    }
    return accountPromise;
  }

  async function resolvePhoneNumberId() {
    if (phoneNumberId) return phoneNumberId;
    const account = await getAccount();
    return account.phoneNumberId;
  }

  async function describeAccount() {
    const account = await getAccount({ fresh: true });
    return {
      ...account,
      configuredPhoneId: phoneNumberId || null,
      phoneIdMatches: phoneNumberId ? account.phoneNumberId === phoneNumberId : null,
      checkedAt: new Date().toISOString()
    };
  }

  async function listTemplates({ limit = 50 } = {}) {
    const account = await getAccount();
    if (!account.wabaId) throw new Error('Datafy API /me não retornou waba_id');
    const quantidade = Math.min(Math.max(Number(limit) || 50, 1), 100);
    const templates = [];
    const vistos = new Set();
    let after = null;
    const maxPaginas = 5;

    for (let pagina = 0; pagina < maxPaginas; pagina++) {
      const url = `${DATAFY_API_BASE}/v1/${encodeURIComponent(account.wabaId)}/message_templates`
        + `?fields=id,name,status,category,language,rejected_reason&limit=${quantidade}`
        + (after ? `&after=${encodeURIComponent(after)}` : '');
      const response = await fetchImpl(url, {
        headers: { Authorization: `Bearer ${accessToken}` },
        signal: AbortSignal.timeout(Number(env.DATAFY_WA_TIMEOUT_MS || (env.VERCEL ? 7000 : 15000)))
      });
      const body = await response.json().catch(() => ({}));
      if (!response.ok) {
        throw upstreamError(response, body, `Datafy API /message_templates: HTTP ${response.status}`);
      }
      const itens = (Array.isArray(body.data) ? body.data : [])
        .map(item => ({
          id: item.id ? String(item.id) : null,
          name: String(item.name || ''),
          language: String(item.language || ''),
          status: String(item.status || ''),
          category: String(item.category || ''),
          rejectedReason: String(item.rejected_reason || '')
        }))
        .filter(item => item.name);
      templates.push(...itens);

      const proximo = body.paging?.cursors?.after || null;
      if (!proximo || vistos.has(proximo) || !itens.length) {
        after = null;
        break;
      }
      vistos.add(proximo);
      after = proximo;
    }

    return {
      templates,
      configuredName: templateName,
      configuredLanguage: templateLanguage,
      hasMore: Boolean(after),
      checkedAt: new Date().toISOString()
    };
  }

  // Fallback para a janela de 24h: botões interativos não dependem de template aprovado.
  // Só é chamado quando a Meta devolve 132001 para o template configurado.
  async function sendInteractiveFallback({ to, text, buttons, footer } = {}) {
    const phone = String(to || '').trim();
    if (!/^\d{10,15}$/.test(phone)) throw new Error('Telefone de destino inválido');
    const selecionados = Array.isArray(buttons) && buttons.length ? buttons : OPTION_BUTTONS;
    const normalizados = selecionados.slice(0, 10).map(button => ({
      id: String(button?.id || '').slice(0, 256),
      title: String(button?.text || '').trim().slice(0, 24)
    }));
    if (!normalizados.length || normalizados.some(button => !button.id || !button.title)) {
      throw new Error('Botões inválidos no fallback interativo');
    }
    const rodape = String(footer || '').trim().slice(0, 60);
    let interactive;
    if (normalizados.length > 3) {
      // Botões de resposta rápidos aceitam no máximo 3 opções; com 4+ usamos lista.
      interactive = {
        type: 'list',
        body: { text: String(text || '').slice(0, 1024) },
        action: {
          button: 'Escolher opção',
          sections: [{
            title: 'Opções',
            rows: normalizados.map(button => ({ id: button.id, title: button.title }))
          }]
        }
      };
    } else {
      interactive = {
        type: 'button',
        body: { text: String(text || '').slice(0, 1024) },
        action: {
          buttons: normalizados.map(button => ({
            type: 'reply',
            reply: { id: button.id, title: button.title.slice(0, 20) }
          }))
        }
      };
    }
    if (rodape) interactive.footer = { text: rodape };

    const numero = await resolvePhoneNumberId();
    const response = await fetchImpl(
      `${DATAFY_MESSAGES_BASE}/${encodeURIComponent(numero)}/messages`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${accessToken}`,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({
          messaging_product: 'whatsapp',
          recipient_type: 'individual',
          to: phone,
          type: 'interactive',
          interactive
        }),
        signal: AbortSignal.timeout(Number(env.DATAFY_WA_TIMEOUT_MS || (env.VERCEL ? 7000 : 15000)))
      }
    );
    const body = await response.json().catch(() => ({}));
    if (!response.ok) {
      throw upstreamError(response, body, `Datafy API /messages interativo: HTTP ${response.status}`);
    }
    const id = body.messages?.[0]?.id;
    if (!id) throw new Error('Datafy API não retornou o ID da mensagem interativa');
    return { id: String(id) };
  }

  const whatsapp = createMetaWhatsapp({
    env: {
      ...env,
      META_WA_ACCESS_TOKEN: accessToken,
      META_WA_PHONE_NUMBER_ID: phoneNumberId,
      META_WA_APP_SECRET: '',
      META_WA_VERIFY_TOKEN: '',
      META_WA_TEMPLATE_NAME: templateName,
      META_WA_TEMPLATE_LANGUAGE: templateLanguage
    },
    accessToken,
    phoneNumberId,
    resolvePhoneNumberId,
    apiBaseUrl: DATAFY_MESSAGES_BASE,
    provider: 'datafy',
    templateFallback: sendInteractiveFallback,
    db: options.db,
    fetch: fetchImpl,
    timeoutMs: Number(env.DATAFY_WA_TIMEOUT_MS || (env.VERCEL ? 7000 : 15000))
  });

  const originalGetStatus = whatsapp.getStatus;
  return {
    ...whatsapp,
    describeAccount,
    listTemplates,
    webhookConfig: {
      route: '/api/whatsapp/datafy/webhook',
      secret: webhookSecret,
      verifyToken: '',
      phoneNumberId,
      tenantId,
      signatureValidator: (body, req) => datafySignatureIsValid(
        body,
        req.get('x-datafy-signature-256'),
        req.get('x-datafy-timestamp'),
        webhookSecret
      )
    },
    async getStatus() {
      if (phoneNumberId) return originalGetStatus();
      await resolvePhoneNumberId();
      return originalGetStatus();
    }
  };
}

module.exports = { createDatafyWhatsapp, isConfigured, DATAFY_API_BASE, DATAFY_MESSAGES_BASE };
