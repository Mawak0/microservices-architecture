import assert from 'node:assert/strict';
import { randomBytes, randomUUID, createHash } from 'node:crypto';
import { PNG } from 'pngjs';
import { postReceipt } from './receipt-request.mjs';

const demo = 'http://127.0.0.1:19180';
const intake = 'http://127.0.0.1:19182';
const readers = Number(process.env.PHOTO_READERS ?? 500);
assert.ok(Number.isInteger(readers) && readers > 0 && readers <= 1000);
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
async function create(path, body) {
  const r = await fetch(demo + path, { method: 'POST', signal: AbortSignal.timeout(35000),
    headers: { 'x-demo-role': 'admin', 'Idempotency-Key': randomUUID(), 'content-type': 'application/json' },
    body: JSON.stringify(body) });
  const result = await r.json();
  assert.ok(r.ok, JSON.stringify(result));
  return result;
}
const get = (path, role) => fetch(intake + path, { headers: { authorization: 'Bearer demo-' + role },
  signal: AbortSignal.timeout(30000) });
async function stats() {
  const r = await get('/monitoring/images', 'admin');
  assert.equal(r.status, 200);
  return r.json();
}

const game = await create('/demo/game', { name: 'Проверка нагрузки на выдачу фото', system: 'bonuses' });
const photos = [];
for (const task of game.tasks) {
  const selection = { gameId: game.id, teamId: game.teamId, taskId: task.id };
  const [blank] = (await create('/api/materials/blanks', { ...selection, count: 1 })).blanks;
  const png = new PNG({ width: 200, height: 150 });
  randomBytes(png.data.length).copy(png.data);
  for (let i = 3; i < png.data.length; i += 4) png.data[i] = 255;
  const bytes = PNG.sync.write(png);
  const r = await postReceipt(demo + '/api/intake/receipts/manual', { ...selection, blankId: blank.id,
    imageBase64: bytes.toString('base64'), imageMediaType: 'image/png', legibilityConfirmed: true });
  const receipt = await r.json();
  assert.ok(r.ok, JSON.stringify(receipt));
  photos.push({ path: '/receipts/' + receipt.id + '/image', hash: digest(bytes), size: bytes.length });
}

async function view(photo) {
  const start = performance.now();
  const r = await get(photo.path, 'checker');
  assert.equal(r.status, 200);
  assert.match(r.headers.get('cache-control'), /no-store/);
  assert.equal(digest(Buffer.from(await r.arrayBuffer())), photo.hash);
  return performance.now() - start;
}
assert.equal((await get('/monitoring/images', 'checker')).status, 403);
const cold = await stats();
for (const photo of photos) await view(photo);
const warm = await stats();
assert.equal(warm.storageReads - cold.storageReads, photos.length);
assert.equal((await get(photos[0].path, 'organizer')).status, 403);
assert.equal((await get('/receipts/' + randomUUID() + '/image', 'checker')).status, 404);
for (let wave = 1; wave <= 2; wave++) {
  const before = await stats();
  const ms = await Promise.all(Array.from({ length: readers }, (_, i) => view(photos[i % photos.length])));
  ms.sort((a, b) => a - b);
  const after = await stats();
  const counts = Object.fromEntries(['localHits', 'redisHits', 'storageReads', 'joined', 'invalid', 'cacheErrors']
    .map(key => [key, after[key] - before[key]]));
  const pct = p => Math.round(ms[Math.ceil(p * ms.length) - 1]);
  console.log(JSON.stringify({ wave, readers, sizes: photos.map(p => p.size), p50ms: pct(.5), p95ms: pct(.95),
    maxms: pct(1), ...counts }));
  assert.equal(counts.storageReads, 0);
  assert.equal(counts.localHits + counts.redisHits + counts.joined, readers);
  if (!after.capacity) assert.ok(counts.redisHits > 0);
}
