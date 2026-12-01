'use strict';
// Retail Helper — service worker.
// • index.html (и навигация): сеть в приоритете (при запуске/разворачивании всегда качается свежий), без сети — из кэша.
// • Остальные файлы сайта: из кэша сразу, при наличии сети в фоне обновляются (имена файлов не перечисляются).
// • Сторонние библиотеки (CDN): лениво, по первому использованию; дальше из кэша.
const VER = 'rh-v1', SHELL = VER + '-shell', LIBS = VER + '-libs';
const PRE = ['./', 'index.html', 'manifest.webmanifest', 'icons/icon-192.png', 'icons/icon-512.png', 'icons/icon.svg', 'icons/apple-touch-icon.png'];
const NAV_TIMEOUT = 4000;   // мс ждём сеть для index.html, потом отдаём кэш (запрос при этом продолжается и обновляет кэш)

self.addEventListener('install', e => {
	e.waitUntil((async () => { const c = await caches.open(SHELL); await Promise.allSettled(PRE.map(u => c.add(new Request(u, { cache: 'reload' })))); await self.skipWaiting(); })());
});
self.addEventListener('activate', e => {
	e.waitUntil((async () => { for (const k of await caches.keys()) if (!k.startsWith(VER)) await caches.delete(k); await self.clients.claim(); })());
});
self.addEventListener('message', e => { if (e.data === 'refresh') e.waitUntil(refreshShell()); if (e.data === 'skip') self.skipWaiting(); });

const tell = async msg => { for (const c of await self.clients.matchAll({ type: 'window' })) c.postMessage(msg); };
const same = async (a, b) => { try { const [x, y] = [await a.clone().arrayBuffer(), await b.clone().arrayBuffer()]; if (x.byteLength !== y.byteLength) return false; const p = new Uint8Array(x), q = new Uint8Array(y); for (let i = 0; i < p.length; i++) if (p[i] !== q[i]) return false; return true; } catch (e) { return false; } };
async function put(cache, req, res, notify) {   // кладёт ответ в кэш; для страницы сообщает, если она изменилась
	if (!res || !(res.ok || res.type === 'opaque')) return;
	let changed = false;
	if (notify) { const old = await cache.match(req, { ignoreSearch: true }); changed = !!old && !(await same(old, res)); }
	await cache.put(req, res.clone());
	if (changed) tell('updated');
}
async function refreshShell() {   // проверка свежести: index.html и манифест
	if (!self.navigator.onLine && self.navigator.onLine !== undefined) return;
	const c = await caches.open(SHELL);
	for (const u of ['index.html', 'manifest.webmanifest']) { try { const r = await fetch(new Request(u, { cache: 'no-store' })); await put(c, new Request(u), r, u === 'index.html'); if (u === 'index.html') await put(c, new Request('./'), r.clone(), false); } catch (e) { /* офлайн */ } }
}

async function pageFirstNetwork(req) {
	const c = await caches.open(SHELL), net = fetch(new Request(req.url, { cache: 'no-store' })).then(async r => { await put(c, new Request('index.html'), r.clone(), true); await put(c, new Request('./'), r.clone(), false); return r; });
	net.catch(() => { });
	const hit = () => c.match('index.html').then(r => r || c.match('./'));
	try { return await Promise.race([net, new Promise((_, no) => setTimeout(no, NAV_TIMEOUT))]); }
	catch (e) { return (await hit()) || net.catch(() => new Response('Нет сети и нет сохранённой копии приложения.', { status: 503, headers: { 'content-type': 'text/plain; charset=utf-8' } })); }
}
async function networkFirst(req, cacheName) {   // запросы с cache:no-store/reload (update.json и т. п.)
	const c = await caches.open(cacheName);
	try { const r = await fetch(req); await put(c, req, r.clone(), false); return r; } catch (e) { const m = await c.match(req, { ignoreSearch: true }); if (m) return m; throw e; }
}
async function staleWhileRevalidate(req, cacheName) {
	const c = await caches.open(cacheName), hit = await c.match(req, { ignoreSearch: false }), net = fetch(req).then(async r => { await put(c, req, r.clone(), false); return r; });
	if (hit) { net.catch(() => { }); return hit; }
	return net;
}
async function cacheFirst(req) {   // сторонние библиотеки: лениво, по требованию
	const c = await caches.open(LIBS), hit = await c.match(req);
	if (hit) return hit;
	const r = await fetch(req); await put(c, req, r.clone(), false); return r;
}

self.addEventListener('fetch', e => {
	const req = e.request;
	if (req.method !== 'GET') return;
	const url = new URL(req.url);
	if (!/^https?:$/.test(url.protocol)) return;
	if (req.headers.has('range')) return;
	if (url.origin !== self.location.origin) {   // CDN (pdf.js, tesseract и др.); api.github.com и прочие запросы с данными не кэшируем
		if (/api\.github\.com|raw\.githubusercontent\.com/.test(url.host)) return;
		e.respondWith(cacheFirst(req).catch(() => Response.error())); return;
	}
	if (url.pathname.endsWith('/sw.js')) return;   // сам sw.js браузер обновляет сам
	const isPage = req.mode === 'navigate' || /\/(index\.html)?$/.test(url.pathname);
	if (isPage) { e.respondWith(pageFirstNetwork(req)); return; }
	if (req.cache === 'no-store' || req.cache === 'reload') { e.respondWith(networkFirst(req, SHELL).catch(() => Response.error())); return; }
	e.respondWith(staleWhileRevalidate(req, SHELL).catch(() => Response.error()));
});
