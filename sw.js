'use strict';
// Один Service Worker на домен. HTML и уведомления привязаны к конкретной версии приложения.
const SHELL = 'rh-v7-shell', LIBS = 'rh-v6-libs', IMGS = 'rh-v6-imgs', IMG_MAX = 50;
const absolute = path => new URL(path, self.registration.scope).href;
const manifests = new Map([
	[absolute('index.html'), absolute('manifest.webmanifest')],
	[absolute('admin.html'), absolute('admin.webmanifest')],
]);
function pageFor(url) {
	const path = new URL(url);
	path.search = path.hash = '';
	if (path.href === absolute('./')) return absolute('index.html');
	return manifests.has(path.href) ? path.href : null;
}
const updated = new Set(), loading = new Map();
self.addEventListener('install', event => event.waitUntil((async () => {
	const shell = await caches.open(SHELL);
	const files = [...manifests.keys(), ...manifests.values(), ...['icon-192.png', 'icon-512.png', 'icon-maskable-192.png',
		'icon-maskable-512.png', 'icon.svg', 'apple-touch-icon.png', 'favicon-32.png'].map(file => absolute('icons/' + file))];
	await shell.addAll(files.map(url => new Request(url, { cache: 'reload' })));
	await self.skipWaiting();
})()));
self.addEventListener('activate', event => event.waitUntil((async () => {
	for (const key of await caches.keys()) {
		if (/^rh-v\d+-shell$/.test(key) && key !== SHELL) await caches.delete(key);
	}
	await self.clients.claim();
})()));

async function changed(old, fresh) {
	if (!old) return false;
	const tag = fresh.headers.get('etag');
	if (tag && old.headers.get('etag') === tag) return false;
	const a = new Uint8Array(await old.arrayBuffer()), b = new Uint8Array(await fresh.clone().arrayBuffer());
	return a.length !== b.length || a.some((value, i) => value !== b[i]);
}
async function refresh(url) {
	const cache = await caches.open(SHELL);
	const fresh = await fetch(url, { cache: 'no-store' });
	if (!fresh.ok) return fresh;
	const page = manifests.has(url);
	const notify = page && await changed(await cache.match(url), fresh);
	await cache.put(url, fresh.clone());
	if (notify) {
		updated.add(url);
		for (const client of await self.clients.matchAll({ type: 'window' })) {
			if (pageFor(client.url) === url) client.postMessage('updated');
		}
	}
	return fresh;
}
function revalidate(url) {
	if (!loading.has(url)) loading.set(url, refresh(url).finally(() => loading.delete(url)));
	return loading.get(url);
}
self.addEventListener('message', event => {
	const page = event.source && pageFor(event.source.url);
	if (!page) return;
	if (event.data === 'hello' && updated.has(page)) event.source.postMessage('updated');
	if (event.data === 'refresh') event.waitUntil(Promise.allSettled([revalidate(page), revalidate(manifests.get(page))]));
});
function serveShell(event, url) {
	const cached = caches.open(SHELL).then(cache => cache.match(url));
	const network = cached.then(() => revalidate(url));
	event.waitUntil(network.then(() => {}, () => {}));
	event.respondWith(cached.then(hit => hit || network.then(response => response.clone()).catch(() =>
		new Response('Нет сети и сохранённой копии приложения.', { status: 503, headers: { 'Content-Type': 'text/plain; charset=utf-8' } }))));
}
async function put(cache, request, response) {
	if (response.ok || response.type === 'opaque') await cache.put(request, response.clone());
}
async function imgCache(req) {   // картинки товаров (чужой сайт): кэш не более IMG_MAX последних использованных
	const c = await caches.open(IMGS), hit = await c.match(req);
	const trim = async () => { const ks = await c.keys(); for (const k of ks.slice(0, Math.max(0, ks.length - IMG_MAX))) await c.delete(k); };
	if (hit) { await c.put(req, hit.clone()).catch(() => { }); return hit; }   // повторное использование — картинка «свежее» (в конец очереди)
	const r = await fetch(req); await put(c, req, r); await trim(); return r;
}
async function cacheFirst(req) {   // сторонние библиотеки: лениво, по требованию
	const c = await caches.open(LIBS), hit = await c.match(req);
	if (hit) return hit;
	const r = await fetch(req); await put(c, req, r); return r;
}

self.addEventListener('fetch', e => {
	const req = e.request;
	if (req.method !== 'GET') return;
	const url = new URL(req.url);
	if (!/^https?:$/.test(url.protocol)) return;
	if (req.headers.has('range')) return;
	if (url.origin !== self.location.origin) {   // CDN (pdf.js, tesseract и др.); api.github.com и прочие запросы с данными не кэшируем
		if (/api\.github\.com|raw\.githubusercontent\.com/.test(url.host)) return;
		e.respondWith((req.destination === 'image' ? imgCache(req) : cacheFirst(req)).catch(() => Response.error())); return;
	}
	const page = pageFor(req.url);
	if (page) {
		if (req.mode === 'navigate') updated.delete(page);
		serveShell(e, page);
		return;
	}
	if (req.cache === 'no-store' || req.cache === 'reload') return;
	const path = new URL(url.pathname, url.origin).href;
	if ([...manifests.values()].includes(path)) serveShell(e, path);
	else if (path.startsWith(absolute('icons/'))) {
		e.respondWith(caches.open(SHELL).then(async cache => (await cache.match(path)) || fetch(req)));
	}
});
