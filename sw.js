'use strict';

// Service Worker do OFF ZERO (PWA). Mantem apenas o shell estatico em cache
// para abrir o painel offline; nenhuma resposta de /api/ ou HTML autenticado
// e armazenada, preservando dados de cameras, conversas e sessoes.
const CACHE_NAME = 'off-zero-pwa-v2';
const SHELL_ASSETS = [
  '/logo-sentry.png',
  '/login-bg.jpg',
  '/phone-utils.js',
  '/manifest.webmanifest',
  '/vendor/bootstrap-icons/bootstrap-icons.min.css',
  '/vendor/bootstrap-icons/fonts/bootstrap-icons.woff2',
  '/vendor/plus-jakarta-sans/index.css',
  '/vendor/plus-jakarta-sans/files/plus-jakarta-sans-latin-wght-normal.woff2',
  '/vendor/plus-jakarta-sans/files/plus-jakarta-sans-latin-ext-wght-normal.woff2',
  '/pwa/icon-180.png',
  '/pwa/icon-192.png',
  '/pwa/icon-512.png',
  '/pwa/icon-maskable-512.png'
];

self.addEventListener('install', event => {
  event.waitUntil((async () => {
    const cache = await caches.open(CACHE_NAME);
    await Promise.all(SHELL_ASSETS.map(async asset => {
      try {
        const response = await fetch(asset, { cache: 'reload', credentials: 'same-origin' });
        if (response && response.ok) await cache.put(asset, response.clone());
      } catch {
        // Um ativo indisponivel nao deve impedir a instalacao do app.
      }
    }));
    await self.skipWaiting();
  })());
});

self.addEventListener('activate', event => {
  event.waitUntil((async () => {
    const keys = await caches.keys();
    await Promise.all(keys
      .filter(key => key.startsWith('off-zero-pwa-') && key !== CACHE_NAME)
      .map(key => caches.delete(key)));
    await self.clients.claim();
  })());
});

self.addEventListener('fetch', event => {
  const request = event.request;
  if (request.method !== 'GET') return;
  let url;
  try {
    url = new URL(request.url);
  } catch {
    return;
  }
  if (url.origin !== self.location.origin) return;
  if (url.pathname.startsWith('/api/') ||
      url.pathname.startsWith('/socket.io/') ||
      url.pathname.startsWith('/painel-noc') ||
      url.pathname === '/sw.js') {
    return;
  }

  if (request.mode === 'navigate') {
    event.respondWith((async () => {
      try {
        const response = await fetch(request);
        if (response && response.ok) {
          caches.open(CACHE_NAME)
            .then(cache => cache.put('/', response.clone()))
            .catch(() => {});
        }
        return response;
      } catch {
        const cached = await caches.match('/');
        if (cached) return cached;
        return new Response('Painel indisponivel sem conexao.', {
          status: 503,
          headers: { 'Content-Type': 'text/plain; charset=utf-8' }
        });
      }
    })());
    return;
  }

  if (!SHELL_ASSETS.includes(url.pathname)) return;
  event.respondWith((async () => {
    const cache = await caches.open(CACHE_NAME);
    const cached = await cache.match(url.pathname);
    const network = fetch(request)
      .then(response => {
        if (response && response.ok) {
          cache.put(url.pathname, response.clone()).catch(() => {});
        }
        return response;
      })
      .catch(() => null);
    if (cached) {
      network.catch(() => {});
      return cached;
    }
    const response = await network;
    return response || new Response('', { status: 504 });
  })());
});
