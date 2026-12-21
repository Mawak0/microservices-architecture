import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { PNG } from 'pngjs';
import QRCode from 'qrcode';
import { postReceipt } from './receipt-request.mjs';

const base = 'http://127.0.0.1:19180';
async function request(path, body, role = 'admin', token, key = randomUUID()) {
  const response = await fetch(base + path, { method: body ? 'POST' : 'GET', signal: AbortSignal.timeout(35000),
    headers: { 'x-demo-role': role, 'Idempotency-Key': key, 'content-type': 'application/json',
      ...(token ? { 'Assignment-Token': token } : {}) }, body: JSON.stringify(body) });
  const result = await response.json();
  assert.ok(response.ok, path + ' ' + JSON.stringify(result));
  return result;
}
const game = await request('/demo/game', { name: 'Ручная сдача', system: 'bonuses' });
const selection = { gameId: game.id, taskId: game.tasks[2].id, teamId: game.teamId };
const [blank] = (await request('/api/materials/blanks', { ...selection, count: 1 })).blanks;
const print = { gameId: game.id, teamId: game.teamId, blankIds: [blank.id], taskIds: [] };
const jobs = await Promise.all([request('/api/materials/print-jobs', print), request('/api/materials/print-jobs', print)]);
assert.equal(jobs[0].id, jobs[1].id);
const image = new PNG({ width: 240, height: 160 });
image.data.fill(255);
// A drawn numeral, without any readable QR.
for (let x = 70; x < 130; ++x) for (let y = 30; y < 130; ++y) {
  if (y < 35 || y > 75 && y < 80 || x > 124 || x < 75 && y < 80)
    image.data.fill(0, (240 * y + x) * 4, (240 * y + x) * 4 + 3);
}
const submission = { ...selection, blankId: blank.id, imageBase64: PNG.sync.write(image).toString('base64'),
  imageMediaType: 'image/png', legibilityConfirmed: true };
const key = randomUUID();
const upload = () => postReceipt(base + '/api/intake/receipts/manual', submission, { key });
const response = await upload();
const receipt = await response.json();
assert.ok(response.ok, JSON.stringify(receipt));
assert.equal(receipt.blankId, blank.id);
assert.equal((await (await upload()).json()).id, receipt.id);
const status = await request('/api/intake/receipts/status', { gameId: game.id, qrToken: blank.qrToken }, 'observer');
assert.equal(status.status, 'accepted');
const duplicate = await postReceipt(base + '/api/intake/receipts', { qrToken: blank.qrToken, imageMediaType: 'image/png',
  imageBase64: (await QRCode.toDataURL(blank.qrToken)).split(',')[1], legibilityConfirmed: true });
assert.equal(duplicate.status, 409);
const review = '/api/review/';
const claim = async () => {
  for (let i = 0; i < 100; ++i) {
    const list = await request(review + 'checks?gameId=' + game.id);
    if (list.items.length === 1 && list.items[0].status === 'pending')
      return request(review + 'checks/next', { gameId: game.id }, 'checker');
    await new Promise(resolve => setTimeout(resolve, 150));
  }
  throw Error('Expected one pending check');
};
const first = await claim();
const totals = async () => (await request('/api/review/task-statistics?gameId=' + game.id)).items;
const expected = (correct, pending) => [{ taskId: selection.taskId, attempts: 1, decided: 1 - pending,
  correct, pending, successRate: correct }];
assert.deepEqual(await totals(), expected(0, 1));
const denied = await fetch(base + '/api/review/task-statistics?gameId=' + game.id, { headers: { 'x-demo-role': 'observer' } });
assert.equal(denied.status, 403);
const path = review + 'checks/' + first.id;
const guide = await request(path + '/guide', undefined, 'checker');
assert.ok(guide.multipleAnswersAllowed && guide.statement);
await request(path + '/verdict', { verdict: 'incorrect' }, 'checker', first.lease.token);
assert.deepEqual(await totals(), expected(0, 0));
const quota = await request(review + 'appeal-quotas/' + game.id);
const preview = await request(review + 'rechecks?gameId=' + game.id + '&taskId=' + selection.taskId);
assert.equal(preview.count, 1);
const reason = 'Проверить все допустимые решения';
const batch = { gameId: game.id, taskId: selection.taskId, selection: preview.selection, reason };
const batchKey = randomUUID();
const reopen = () => request(review + 'rechecks', batch, 'admin', undefined, batchKey);
assert.equal((await reopen()).reopened, 1);
assert.equal((await reopen()).reopened, 1);
const second = await claim();
assert.deepEqual(await totals(), expected(0, 1));
assert.equal(second.id, first.id);
assert.equal(second.recheckReason, reason);
await request(path + '/verdict', { verdict: 'correct' }, 'checker', second.lease.token);
assert.deepEqual(await totals(), expected(1, 0));
const current = await request(path);
assert.equal(current.originalVerdict, 'incorrect');
assert.equal(current.history.length, 2);
assert.equal(current.history[1].reason, reason);
assert.deepEqual(await request(review + 'appeal-quotas/' + game.id), quota);
console.log('PASS: shared PDF, damaged QR, duplicate protection, task guide, recheck, history and quota');
