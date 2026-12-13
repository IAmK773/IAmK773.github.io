'use strict';
// Retail Helper — service worker.
// • index.html (и навигация): из кэша сразу (запуск не ждёт сеть), свежий качается в фоне одним запросом; изменился — страница получает 'updated' и предлагает перезапуск.
// • Остальные файлы сайта: из кэша сразу, при наличии сети в фоне обновляются (имена файлов не перечисляются).
// • Сторонние библиотеки (CDN): лениво, по первому использованию; дальше из кэша.
const VER = 'rh-v6', SHELL = VER + '-shell', LIBS = VER + '-libs', IMGS = VER + '-imgs', IMG_MAX = 50;
const PRE = ['./', 'index.html', 'manifest.webmanifest', 'icons/icon-192.png', 'icons/icon-512.png', 'icons/icon.svg', 'icons/apple-touch-icon.png'];
let UPD = false;   // фоновая загрузка нашла новую версию (сообщение могло уйти раньше, чем страница подписалась — повторим по 'hello')

self.addEventListener('install', e => {
	e.waitUntil((async () => { const c = await caches.open(SHELL); await Promise.allSettled(PRE.map(u => c.add(new Request(u, { cache: 'reload' })))); await self.skipWaiting(); })());
});
self.addEventListener('activate', e => {
	e.waitUntil((async () => {
		for (const key of await caches.keys()) {
			if (/^rh-v\d+-(shell|libs|imgs)$/.test(key) && !key.startsWith(VER + '-')) await caches.delete(key);
		}
		const shell = await caches.open(SHELL);
		for (const request of await shell.keys()) {
			const url = new URL(request.url);
			if (url.searchParams.has('_') && /\/(update\.json|[^/]+\.zip)$/i.test(url.pathname)) await shell.delete(request);
		}
		await self.clients.claim();
	})());
});
self.addEventListener('message', e => { if (e.data === 'refresh') e.waitUntil(refreshShell()); if (e.data === 'skip') self.skipWaiting(); if (e.data === 'hello' && UPD) tell('updated'); });

const tell = async msg => { for (const c of await self.clients.matchAll({ type: 'window' })) c.postMessage(msg); };
const same = async (a, b) => { try { const [x, y] = [await a.clone().arrayBuffer(), await b.clone().arrayBuffer()]; if (x.byteLength !== y.byteLength) return false; const p = new Uint8Array(x), q = new Uint8Array(y); for (let i = 0; i < p.length; i++) if (p[i] !== q[i]) return false; return true; } catch (e) { return false; } };
async function put(cache, req, res, notify) {   // кладёт ответ в кэш; для страницы сообщает, если она изменилась
	if (!res || !(res.ok || res.type === 'opaque')) return;
	let changed = false;
	if (notify) { const old = await cache.match(req, { ignoreSearch: true }); changed = !!old && !(await same(old, res)); }
	await cache.put(req, res.clone());
	if (changed) { UPD = true; tell('updated'); }
}
async function refreshShell() {   // проверка свежести: index.html и манифест
	if (!self.navigator.onLine && self.navigator.onLine !== undefined) return;
	const c = await caches.open(SHELL);
	for (const u of ['index.html', 'manifest.webmanifest']) { try { const r = await fetch(new Request(u, { cache: 'no-store' })); await put(c, new Request(u), r, u === 'index.html'); if (u === 'index.html') await put(c, new Request('./'), r.clone(), false); } catch (e) { /* офлайн */ } }
}

async function pageStale(req, ev) {   // страница: кэш сразу, обновление — в фоне (один запрос); кэша ещё нет (первый запуск) — из сети
	const c = await caches.open(SHELL), hit = (await c.match('index.html')) || (await c.match('./'));
	const net = fetch(new Request(req.url, { cache: 'no-store' })).then(async r => { await put(c, new Request('index.html'), r.clone(), true); await put(c, new Request('./'), r.clone(), false); return r; });
	net.catch(() => { });
	if (hit) { UPD = false; ev.waitUntil(net.catch(() => { })); return hit; }   // страница отдана из кэша = в нём уже свежая версия: «есть обновление» сбрасываем (иначе плашка возвращалась после перезапуска)
	return net.catch(() => new Response('Нет сети и нет сохранённой копии приложения.', { status: 503, headers: { 'content-type': 'text/plain; charset=utf-8' } }));
}
async function staleWhileRevalidate(req, cacheName) {
	const c = await caches.open(cacheName), hit = await c.match(req, { ignoreSearch: false }), net = fetch(req).then(async r => { await put(c, req, r.clone(), false); return r; });
	if (hit) { net.catch(() => { }); return hit; }
	return net;
}
async function imgCache(req) {   // картинки товаров (чужой сайт): кэш не более IMG_MAX последних использованных
	const c = await caches.open(IMGS), hit = await c.match(req);
	const trim = async () => { const ks = await c.keys(); for (const k of ks.slice(0, Math.max(0, ks.length - IMG_MAX))) await c.delete(k); };
	if (hit) { await c.put(req, hit.clone()).catch(() => { }); return hit; }   // повторное использование — картинка «свежее» (в конец очереди)
	const r = await fetch(req); await put(c, req, r.clone(), false); await trim(); return r;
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
		e.respondWith((req.destination === 'image' ? imgCache(req) : cacheFirst(req)).catch(() => Response.error())); return;
	}
	if (url.pathname.endsWith('/sw.js')) return;   // сам sw.js браузер обновляет сам
	const isPage = req.mode === 'navigate' || /\/(index\.html)?$/.test(url.pathname);
	if (isPage) { e.respondWith(pageStale(req, e)); return; }
	// Данные проекта уже сохраняются в IndexedDB. Не выдаём старый ZIP вместо обновления.
	if (req.cache === 'no-store' || req.cache === 'reload') return;
	e.respondWith(staleWhileRevalidate(req, SHELL).catch(() => Response.error()));
});
