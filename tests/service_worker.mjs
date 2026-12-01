/* Release coherence checks use real WebCrypto; browser lifecycle is covered by UI CI. */
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import vm from 'node:vm';
import {webcrypto} from 'node:crypto';

const source = await readFile(new URL('../public/sw.js', import.meta.url), 'utf8');
const release = source.match(/const RELEASE = "([a-f0-9]+)"/)[1];
const origin = 'https://ppms.example.test', scope = '/plant/';

function harness({corruptAsset = false, wrongHtml = false} = {}) {
  const listeners = {}, storage = new Map();
  let requests = 0, claims = 0;
  const caches = {
    async open(name) {
      if (!storage.has(name)) storage.set(name, new Map());
      const entries = storage.get(name);
      return {
        async put(path, response) { entries.set(path, response.clone()); },
        async match(path) { return entries.get(path)?.clone(); },
      };
    },
    async keys() { return [...storage.keys()]; },
    async delete(name) { return storage.delete(name); },
  };
  const context = vm.createContext({URL, Response, Uint8Array, crypto: webcrypto, caches,
    self: {registration: {scope: origin + scope}, location: {origin},
      clients: {async claim() { claims++; }}, addEventListener(type, fn) { listeners[type] = fn; }},
    async fetch(path) {
      requests++;
      const relative = path.slice(scope.length);
      if (['', 'mobile', 'admin'].includes(relative)) return new Response('shell-' + release, {
        headers: {'X-PPMS-Shell-Revision': wrongHtml ? 'different' : release},
      });
      let bytes = await readFile(new URL('../public/' + relative, import.meta.url));
      if (corruptAsset && relative.endsWith('/app.js')) bytes = Buffer.from('wrong release');
      return new Response(bytes);
    },
  });
  vm.runInContext(source, context);
  return {storage, get requests() { return requests; }, get claims() { return claims; },
    async lifecycle(type) { let task; listeners[type]({waitUntil(value) { task = value; }}); await task; },
    async request(path, method = 'GET') {
      let task;
      listeners.fetch({request: {url: origin + path, method}, respondWith(value) { task = value; }});
      return task ? await task : undefined;
    },
  };
}

const good = harness();
await good.lifecycle('install');
const cache = [...good.storage.keys()][0];
assert.match(cache, /ppms-shell-%2Fplant%2F-/);
const before = good.requests;
assert.equal(await (await good.request(scope + 'mobile')).text(), 'shell-' + release);
assert.equal(await (await good.request(scope + 'mobile/?next=records')).text(), 'shell-' + release);
assert.equal(await (await good.request(scope)).text(), 'shell-' + release);
assert.equal(good.requests, before, 'Controlled navigation never combines network HTML and old JS');
assert.equal(await good.request(scope + 'api/v1/me'), undefined);
assert.equal(await good.request(scope + 'mobile', 'POST'), undefined);
assert.equal(await good.request('/another/plant/mobile'), undefined);
good.storage.set('ppms-shell-%2Fplant%2F-old', new Map());
good.storage.set('ppms-shell-%2Fother%2F-old', new Map());
await good.lifecycle('activate');
assert.equal(good.claims, 1);
assert(!good.storage.has('ppms-shell-%2Fplant%2F-old'));
assert(good.storage.has('ppms-shell-%2Fother%2F-old'));
good.storage.get(cache).delete(scope + 'assets/ppms/app.js');
assert.equal((await good.request(scope + 'assets/ppms/app.js')).status, 503);
assert.equal(good.requests, before, 'Evicted files never fall through to another release');
for (const options of [{corruptAsset: true}, {wrongHtml: true}]) {
  const bad = harness(options);
  await assert.rejects(bad.lifecycle('install'), /Mixed PPMS/);
  assert.equal(bad.storage.size, 0, 'Partial installations are removed');
}
console.log('Offline shell hashes, atomic install, navigation coherence, scope isolation and eviction checks passed.');
