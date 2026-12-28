const assert = require('node:assert/strict');
const { test } = require('node:test');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { createApp } = require('./server');
const { createAuth } = require('./auth');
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

async function startServer(t) {
  const auth = createAuth({ db });
  const app = createApp({ db, wa: createNoopWa(), bots: createNoopBots(), auth, apiKey: '' });
  const server = app.listen(0);
  await new Promise(resolve => server.once('listening', resolve));
  t.after(() => new Promise(resolve => {
    if (app && app.io && typeof app.io.close === 'function') {
      app.io.close(() => server.close(() => resolve()));
      return;
    }
    server.close(() => resolve());
  }));
  return `http://127.0.0.1:${server.address().port}`;
}

test('front mobile: shell, navegacao inferior, menu Mais e areas seguras', () => {
  const html = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');

  assert.match(html, /<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">/);
  assert.match(html, /<link rel="manifest" href="\/manifest\.webmanifest">/);
  assert.match(html, /<link rel="stylesheet" href="\/vendor\/plus-jakarta-sans\/index\.css">/);
  assert.match(html, /<link rel="stylesheet" href="\/vendor\/bootstrap-icons\/bootstrap-icons\.min\.css">/);
  assert.doesNotMatch(html, /cdn\.jsdelivr\.net\/npm\/bootstrap-icons/);

  for (const id of ['m-top', 'm-nav', 'm-net', 'm-net-icon', 'm-net-label', 'm-top-install', 'm-sheet-back', 'm-sheet-grid', 'm-sheet-install', 'm-sheet-logout']) {
    assert.match(html, new RegExp(`id="${id}"`), `shell mobile deve conter #${id}`);
  }
  assert.match(html, /class="login-mark"/);
  assert.match(html, /data-m-theme/);
  assert.match(html, /data-m-more/);
  assert.match(html, /data-m-close/);
  assert.match(html, /class="m-sheet-grab"/);

  assert.match(html, /\.m-nav\{/);
  assert.match(html, /\.m-sheet-back\{/);
  assert.match(html, /env\(safe-area-inset-top,0px\)/);
  assert.match(html, /env\(safe-area-inset-bottom,0px\)/);
  assert.match(html, /@media \(max-width:820px\)/);
  assert.match(html, /font-size:16px!important/);

  assert.match(html, /const MOBILE_PRIMARY=\["dash","offline","notificado","whatsapp"\]/);
  assert.match(html, /function renderMobileNavigation\(\)/);
  assert.match(html, /function openMobileMenu\(\)/);
  assert.match(html, /function closeMobileMenu\(\)/);
  assert.match(html, /function syncNetworkStatus\(\)/);
  assert.match(html, /function syncStandaloneClass\(\)/);
  assert.match(html, /function toggleTheme\(\)/);
  assert.match(html, /window\.addEventListener\("online"/);
  assert.match(html, /window\.addEventListener\("offline"/);
  assert.match(html, /updateSecBadge\(\);/);
  assert.doesNotMatch(html, /localStorage|sessionStorage/);

  const scriptTags = /<script(?:\s[^>]*)?>([\s\S]*?)<\/script>/gi;
  let match;
  let count = 0;
  while ((match = scriptTags.exec(html))) {
    count += 1;
    assert.doesNotThrow(() => new vm.Script(match[1]), `script inline #${count} contem erro de sintaxe`);
  }
  assert.ok(count > 0);
});

test('assets de UI locais existem e sao servidos sem autenticacao', async t => {
  const bootstrapCss = path.join(ROOT, 'node_modules', 'bootstrap-icons', 'font', 'bootstrap-icons.min.css');
  const bootstrapFont = path.join(ROOT, 'node_modules', 'bootstrap-icons', 'font', 'fonts', 'bootstrap-icons.woff2');
  const jakartaCss = path.join(ROOT, 'node_modules', '@fontsource-variable', 'plus-jakarta-sans', 'index.css');
  const jakartaFont = path.join(ROOT, 'node_modules', '@fontsource-variable', 'plus-jakarta-sans', 'files', 'plus-jakarta-sans-latin-wght-normal.woff2');
  for (const file of [bootstrapCss, bootstrapFont, jakartaCss, jakartaFont]) {
    assert.ok(fs.existsSync(file), `asset ausente: ${file}`);
  }

  const baseUrl = await startServer(t);

  const cssIcons = await fetch(`${baseUrl}/vendor/bootstrap-icons/bootstrap-icons.min.css`);
  assert.equal(cssIcons.status, 200);
  assert.match(cssIcons.headers.get('content-type') || '', /text\/css/);
  assert.match(await cssIcons.text(), /bootstrap-icons/);

  const fontIcons = await fetch(`${baseUrl}/vendor/bootstrap-icons/fonts/bootstrap-icons.woff2`);
  assert.equal(fontIcons.status, 200);
  assert.equal((await fontIcons.arrayBuffer()).byteLength > 10000, true);

  const cssFont = await fetch(`${baseUrl}/vendor/plus-jakarta-sans/index.css`);
  assert.equal(cssFont.status, 200);
  assert.match(cssFont.headers.get('content-type') || '', /text\/css/);
  assert.match(await cssFont.text(), /Plus Jakarta Sans Variable/);

  const fontJakarta = await fetch(`${baseUrl}/vendor/plus-jakarta-sans/files/plus-jakarta-sans-latin-wght-normal.woff2`);
  assert.equal(fontJakarta.status, 200);
  assert.equal((await fontJakarta.arrayBuffer()).byteLength > 10000, true);
});

test('manifest, service worker, vercel e dependencias preparam o PWA mobile', () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, 'manifest.webmanifest'), 'utf8'));
  const shortcuts = Object.fromEntries((manifest.shortcuts || []).map(item => [item.url, item]));
  assert.equal(manifest.id, '/');
  assert.equal(shortcuts['/#dash'].short_name, 'Dashboard');
  assert.equal(shortcuts['/#offline'].short_name, 'Offline');
  assert.equal(shortcuts['/#whatsapp'].short_name, 'WhatsApp');

  const sw = fs.readFileSync(path.join(ROOT, 'sw.js'), 'utf8');
  assert.doesNotThrow(() => new vm.Script(sw));
  assert.match(sw, /off-zero-pwa-v2/);
  assert.match(sw, /\/vendor\/bootstrap-icons\/bootstrap-icons\.min\.css/);
  assert.match(sw, /\/vendor\/bootstrap-icons\/fonts\/bootstrap-icons\.woff2/);
  assert.match(sw, /\/vendor\/plus-jakarta-sans\/index\.css/);
  assert.match(sw, /plus-jakarta-sans-latin-wght-normal\.woff2/);

  const vercel = JSON.parse(fs.readFileSync(path.join(ROOT, 'vercel.json'), 'utf8'));
  const includeFiles = vercel.functions['api/index.js'].includeFiles;
  assert.ok(includeFiles.includes('node_modules/bootstrap-icons/font/**'));
  assert.ok(includeFiles.includes('node_modules/@fontsource-variable/plus-jakarta-sans/**'));

  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  assert.ok(pkg.dependencies['bootstrap-icons']);
  assert.ok(pkg.dependencies['@fontsource-variable/plus-jakarta-sans']);

  const server = fs.readFileSync(path.join(ROOT, 'server.js'), 'utf8');
  assert.match(server, /app\.use\('\/vendor\/bootstrap-icons'/);
  assert.match(server, /app\.use\('\/vendor\/plus-jakarta-sans'/);
});
