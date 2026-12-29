"use strict";
// Горячий старт из проверенной пары файлов. Единственная запись current
// переключает обе части одновременно после проверки SHA-256.
const SHELL="rh-v8-shell", RELEASE="rh-v8-release-", LIBS="rh-v6-libs", IMGS="rh-v6-imgs", IMG_MAX=50;
const absolute=path=>new URL(path,self.registration.scope).href;
const INDEX=absolute("index.html"), ADDON=absolute("admin-addon.js"), META=absolute("app-release.json"), CURRENT=absolute("__rh_current_release__");
const MANIFEST=absolute("manifest.webmanifest"), iconUrl=path=>path+"?v=3";
const validBuild=x=>typeof x==="string"&&/^[a-f0-9]{20}$/.test(x);
const validRelease=x=>Number.isSafeInteger(x)&&x>=0;
function pageFor(url){
	const path=new URL(url);path.search=path.hash="";
	return [absolute("./"),INDEX,absolute("admin.html")].includes(path.href)?INDEX:null;
}
async function current(){
	const response=await (await caches.open(SHELL)).match(CURRENT);
	try{const value=await response?.json();return validBuild(value?.build)?value:null;}catch{return null;}
}
async function sha(response){
	const bytes=await crypto.subtle.digest("SHA-256",await response.clone().arrayBuffer());
	return Array.from(new Uint8Array(bytes),b=>b.toString(16).padStart(2,"0")).join("");
}
async function notify(){
	for(const client of await self.clients.matchAll({type:"window"}))if(pageFor(client.url))client.postMessage("updated");
}
async function trim(build){
	const names=(await caches.keys()).filter(name=>name.startsWith(RELEASE)&&name!==RELEASE+build);
	for(const name of names.slice(0,Math.max(0,names.length-2)))await caches.delete(name);
}
let loading=null, validating, validated=0;
async function refresh(signal){
	const previous=await current();
	const descriptor=await fetch(META,{cache:"no-cache",signal});
	if(!descriptor.ok)throw Error("HTTP "+descriptor.status);
	const meta=await descriptor.json();
	if(!validBuild(meta?.build)||!validRelease(meta?.release)||![meta.index,meta.admin].every(x=>typeof x==="string"&&/^[a-f0-9]{64}$/.test(x)))throw Error("Некорректное описание сборки");
	// Старый ответ CDN или активного Service Worker не должен откатывать рабочую пару.
	if(validRelease(previous?.release)&&meta.release<previous.release)throw Error("Устаревшее описание сборки");
	const cache=await caches.open(RELEASE+meta.build);
	if(previous?.build===meta.build&&previous.index===meta.index&&previous.admin===meta.admin&&previous.release===meta.release&&await cache.match(INDEX)&&await cache.match(ADDON)){
		validated=Date.now();return previous;
	}
	const [index,addon]=await Promise.all([fetch(INDEX,{cache:"reload",signal}),fetch(ADDON,{cache:"reload",signal})]);
	if(!index.ok||!addon.ok||await sha(index)!==meta.index||await sha(addon)!==meta.admin)throw Error("Неполная или несовместимая сборка");
	await Promise.all([cache.put(INDEX,index),cache.put(ADDON,addon)]);
	const shell=await caches.open(SHELL);
	await shell.put(CURRENT,new Response(JSON.stringify(meta),{headers:{"Content-Type":"application/json"}}));
	validated=Date.now();
	await trim(meta.build).catch(()=>{});
	if(previous?.build!==meta.build)await notify();
	return meta;
}
function revalidate(){
	if(!loading||validating.signal.aborted){
		const request=validating=new AbortController();
		loading=refresh(request.signal).finally(()=>{if(validating===request)loading=null;});
	}
	return loading;
}
self.addEventListener("install",event=>event.waitUntil((async()=>{
	await revalidate();
	const shell=await caches.open(SHELL);
	const files=[MANIFEST,...["icon-192.png","icon-512.png","icon-maskable-192.png","icon-maskable-512.png","icon.svg","apple-touch-icon.png","favicon-32.png"].map(file=>iconUrl(absolute("icons/"+file)))];
	await shell.addAll(files.map(url=>new Request(url,{cache:"reload"})));
	await self.skipWaiting();
})()));
self.addEventListener("activate",event=>event.waitUntil((async()=>{
	await self.clients.claim();
	await notify();
	// Старый worker мог использовать эти кэши до активации новой полной пары.
	for(const key of await caches.keys())if(/^rh-v\d+-shell$/.test(key)&&key!==SHELL)await caches.delete(key);
})()));
const transfers=new Map();
async function sendVersion(client,source,offline=false){
	const meta=await current();
	// edition остаётся только для обратной совместимости уже открытых старых страниц.
	const edition=new URL(source.url).pathname.endsWith("/admin.html")?"admin":"work";
	client.postMessage(meta?{type:"version",build:meta.build,release:meta.release,edition,offline}:null);
}
self.addEventListener("message",event=>{
	if(!event.source||!pageFor(event.source.url))return;
	if(event.data?.type==="suspend"){
		for(const transfer of transfers.get(event.source.id)||[])transfer.abort();
		if(!loading)return;
		const request=validating;
		event.waitUntil(self.clients.matchAll({type:"window"}).then(tabs=>{
			if(!tabs.some(tab=>tab.visibilityState==="visible"&&pageFor(tab.url)))request.abort();
		}));
	}
	if(event.data?.type==="check"&&event.ports?.[0]){
		const port=event.ports[0];
		event.waitUntil((async()=>{
			let offline=false;
			if(event.data.manual||loading||Date.now()-validated>10000)await revalidate().catch(()=>{offline=true;});
			await sendVersion(port,event.source,offline);
		})().catch(()=>port.postMessage(null)));
	}
	if(event.data==="version")event.waitUntil(sendVersion(event.source,event.source));
	if(event.data==="refresh")event.waitUntil(revalidate().catch(()=>{}));
});
const unavailable=()=>new Response("Нет сети и сохранённой совместимой сборки.",{status:503,headers:{"Content-Type":"text/plain; charset=utf-8"}});
async function releaseFile(path,build){
	const meta=build?{build}:await current();
	if(!meta||!(await caches.keys()).includes(RELEASE+meta.build))return null;
	return (await caches.open(RELEASE+meta.build)).match(path);
}
function serveIndex(event){
	const hit=releaseFile(INDEX);
	const network=hit.then(()=>revalidate());
	event.waitUntil(network.catch(()=>{}));
	event.respondWith(hit.then(async cached=>cached||(await network,await releaseFile(INDEX))||unavailable()).catch(unavailable));
}
function serveAddon(event,url){
	const build=url.searchParams.get("v");
	if(build&&!validBuild(build)){event.respondWith(Promise.resolve(unavailable()));return;}
	event.respondWith((async()=>{
		let hit=await releaseFile(ADDON,build);
		if(hit)return hit;
		await revalidate().catch(()=>{});
		return await releaseFile(ADDON,build)||unavailable();
	})().catch(unavailable));
}
async function put(cache, request, response) {
	if (response.ok || response.type === 'opaque') await cache.put(request, response.clone());
}
async function imgCache(req,signal) {   // картинки товаров (чужой сайт): кэш не более IMG_MAX последних использованных
	const c = await caches.open(IMGS), hit = await c.match(req);
	const trim = async () => { const ks = await c.keys(); for (const k of ks.slice(0, Math.max(0, ks.length - IMG_MAX))) await c.delete(k); };
	if (hit) { await c.put(req, hit.clone()).catch(() => { }); return hit; }   // повторное использование — картинка «свежее» (в конец очереди)
	const r = await fetch(req,{signal}); await put(c, req, r); await trim(); return r;
}
async function cacheFirst(req,signal) {   // сторонние библиотеки: лениво, по требованию
	const c = await caches.open(LIBS), hit = await c.match(req);
	if (hit) return hit;
	const r = await fetch(req,{signal}); await put(c, req, r); return r;
}

self.addEventListener("fetch",e=>{
	const req=e.request;
	if(req.method!=="GET")return;
	const url=new URL(req.url);
	if(!/^https?:$/.test(url.protocol)||req.headers.has("range")||url.hostname.endsWith(".supabase.co")||req.headers.has("authorization"))return;
	if(url.origin!==self.location.origin){
		if(/api\.github\.com|raw\.githubusercontent\.com/.test(url.host))return;
		const controller=new AbortController(),active=transfers.get(e.clientId)||new Set();
		transfers.set(e.clientId,active);
		active.add(controller);
		const signal=AbortSignal.any?AbortSignal.any([req.signal,controller.signal]):controller.signal;
		const load=req.destination==="image"?imgCache:cacheFirst;
		e.respondWith(load(req,signal).catch(()=>Response.error()).finally(()=>{
			active.delete(controller);
			if(!active.size)transfers.delete(e.clientId);
		}));
		return;
	}
	const path=new URL(url.pathname,url.origin).href;
	if(path===absolute("admin.html")){
		e.respondWith(Promise.resolve(Response.redirect(INDEX+url.search,302)));return;
	}
	if(pageFor(req.url)){serveIndex(e);return;}
	if(path===ADDON){serveAddon(e,url);return;}
	if(req.cache==="no-store"||req.cache==="reload")return;
	if(path===MANIFEST||path.startsWith(absolute("icons/"))){
		const key=path===MANIFEST?path:iconUrl(path);
		e.respondWith(caches.open(SHELL).then(async cache=>(await cache.match(key))||fetch(req)));
	}
});
