// Utilitarios de Content Security Policy: hashes de scripts inline estaticos
// e injecao de nonce por requisicao no HTML servido.
const crypto = require('node:crypto');
const fs = require('node:fs');

// O navegador calcula o hash sobre os bytes exatos do conteudo do <script>.
// Normalizamos as quebras de linha do HTML antes de extrair e de servir para
// que o hash gerado aqui seja sempre identico ao que chega ao navegador.
function normalizeHtml(html) {
  return String(html || '').replace(/\r\n?/g, '\n');
}

function inlineScriptHashes(html) {
  const normalized = normalizeHtml(html);
  const hashes = [];
  const scriptRe = /<script(?:\s[^>]*)?>([\s\S]*?)<\/script>/gi;
  let match;
  while ((match = scriptRe.exec(normalized))) {
    const full = match[0];
    const openTag = full.slice(0, full.indexOf('>') + 1);
    if (/\ssrc\s*=/i.test(openTag)) continue;
    const content = match[1];
    if (!content) continue;
    const digest = crypto.createHash('sha256').update(content, 'utf8').digest('base64');
    hashes.push(`'sha256-${digest}'`);
  }
  return [...new Set(hashes)];
}

function hashesFromFiles(files = []) {
  const hashes = new Set();
  for (const file of files) {
    try {
      if (!file || !fs.existsSync(file)) continue;
      for (const hash of inlineScriptHashes(fs.readFileSync(file, 'utf8'))) hashes.add(hash);
    } catch {
      // Arquivo opcional ausente/ilegivel nao impede a CSP de funcionar.
    }
  }
  return [...hashes];
}

function createNonce() {
  return crypto.randomBytes(16).toString('base64');
}

function injectNonce(html, nonce) {
  return normalizeHtml(html).replace(/__CSP_NONCE__/g, String(nonce || ''));
}

module.exports = {
  normalizeHtml,
  inlineScriptHashes,
  hashesFromFiles,
  createNonce,
  injectNonce
};
