import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { app } from '../server/app.mjs';
import { Sessions } from '../server/session.mjs';
import { postReceipt } from '../../demo/receipt-request.mjs';

const demo = 'http://127.0.0.1:19180';
const services = {
  materials: 'http://127.0.0.1:19181', intake: 'http://127.0.0.1:19182', review: 'http://127.0.0.1:19183',
};

async function api(url, { body, role = 'admin', ...options } = {}) {
  const response = await fetch(url, {
    method: body ? 'POST' : 'GET', signal: AbortSignal.timeout(30_000), ...options,
    headers: { 'Content-Type': 'application/json', 'X-Demo-Role': role },
    body: body && JSON.stringify(body),
  });
  const value = await response.text();
  assert.ok(response.ok, `${url} returned ${response.status}: ${value}`);
  return value && JSON.parse(value);
}

async function waitFor(description, read) {
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    const result = await read();
    if (result) return result;
    await delay(100);
  }
  assert.fail(description);
}

const game = await api(demo + '/demo/game', { body: { name: 'Браузерный сценарий', system: 'bonuses' } });
assert.equal(game.teams.length, 3);
async function issuePhoto(game, task, teamId = game.teamId) {
  const { blanks: [blank] } = await api(demo + '/api/materials/blanks', {
    body: { gameId: game.id, teamId, taskId: task.id, count: 1 },
  });
  assert.equal(blank.teamId, teamId);
  const { image } = await api(demo + '/demo/qr', { body: { token: blank.qrToken } });
  return { blank, base64: image.split(',')[1] };
}

async function submitPhoto(game, photo) {
  const response = await postReceipt(demo + '/api/intake/receipts', {
    gameId: game.id, qrToken: photo.blank.qrToken, imageBase64: photo.base64,
    imageMediaType: 'image/png', legibilityConfirmed: true,
  });
  const result = await response.text();
  assert.ok(response.ok, `Photo submission returned ${response.status}: ${result}`);
  return JSON.parse(result);
}

const [first, second] = await Promise.all(game.tasks.slice(0, 2)
  .map((task, index) => issuePhoto(game, task, game.teams[index].id)));
const contextUrl = demo + '/staff-test-context';
const directory = { tournaments: [{ id: game.tournamentId, name: 'Олимпиада', games: [{
  id: game.id, name: game.name, tasks: game.tasks, teams: game.teams,
}] }] };
const sessions = new Sessions();
let handle;
const server = createServer((request, response) => { void handle(request, response); });
server.listen(0, '127.0.0.1');
await once(server, 'listening');
const origin = new URL(`http://127.0.0.1:${server.address().port}`);
handle = app({ origin, identityUrl: demo + '/auth/introspect', directoryUrl: contextUrl, services }, {}, {
  sessions, root: fileURLToPath(new URL('../dist/', import.meta.url)),
  send: (url, options) => url === contextUrl ? Promise.resolve(Response.json(directory)) : fetch(url, options),
});

let browser;
try {
  browser = await chromium.launch({ executablePath: process.env.STAFF_TEST_BROWSER });
  const sample = await browser.newPage();
  await sample.goto(demo + '/health');
  const filledSheet = await sample.evaluate(async ({ base64, fields }) => {
    const { drawAnswerSheet } = await import('/answer-sheet.js');
    const qr = new Image();
    qr.src = 'data:image/png;base64,' + base64;
    await qr.decode();
    const canvas = document.createElement('canvas');
    drawAnswerSheet(canvas, qr, fields);
    // Simulate camera grain on a real sheet while keeping the printed QR and answer readable.
    const ctx = canvas.getContext('2d');
    const pixels = ctx.getImageData(0, 0, canvas.width, canvas.height);
    let seed = 29;
    for (let i = 0; i < pixels.data.length; i += 4) {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      for (let k = 0; k < 3; k++) pixels.data[i + k] -= seed >>> 28;
    }
    ctx.putImageData(pixels, 0, 0);
    return canvas.toDataURL('image/png').split(',')[1];
  }, { base64: first.base64, fields: {
    teamName: game.teams[0].name, blankNumber: first.blank.number, taskNumber: first.blank.taskNumber,
    statement: game.tasks[0].statement, answer: game.tasks[0].referenceAnswer,
  } });
  await sample.close();
  async function workspace(role) {
    const context = await browser.newContext();
    context.setDefaultTimeout(20_000);
    const token = 'demo-' + role;
    await context.addCookies([{ name: 'staff-session', value: sessions.create({ actorId: token, token }, 300), url: origin.href }]);
    return context;
  }
  async function selectGame(page) {
    const response = await page.goto(origin.href);
    assert.ok(response?.ok(), `The cabinet page returned ${response?.status()}`);
    const picker = page.getByRole('banner').getByRole('combobox');
    try { await picker.selectOption(game.id); }
    catch (error) { throw new Error(`The game picker could not open: ${await page.locator('body').innerText()}`, { cause: error }); }
  }

  const observer = await workspace('observer');
  for (const path of ['/panel.js', '/demo/state', '/demo/switch', '/demo/outage']) {
    const options = { headers: { Origin: origin.origin, 'X-Demo-Role': 'admin' } };
    const response = ['/demo/switch', '/demo/outage'].includes(path)
      ? await observer.request.post(new URL(path, origin).href, options)
      : await observer.request.get(new URL(path, origin).href, options);
    assert.equal(response.status(), 404);
  }
  const inaccessible = await observer.request.get(new URL('/api/intake/receipts?gameId=outside', origin).href, {
    headers: { 'X-Staff-Actor': 'demo-observer', 'X-Staff-Game': 'outside', 'If-None-Match': '*' },
  });
  assert.equal(inaccessible.status(), 403);
  const submissions = [];
  let discard = true;
  let firstStatus;
  let firstOperation;
  await observer.route('**/api/intake/receipts', async route => {
    const request = route.request();
    if (request.method() !== 'POST') return route.continue();
    submissions.push({ key: request.headers()['idempotency-key'], body: request.postData() });
    if (!discard) return route.continue();
    if (submissions.length === 1) {
      const response = await route.fetch();
      const status = response.status();
      firstOperation = response.headers()['operation-location'];
      await response.dispose();
      await route.abort('connectionreset');
      firstStatus = status;
      return;
    }
    await route.abort('connectionreset');
  });
  const capture = await observer.newPage();
  await selectGame(capture);
  const secondCapture = await observer.newPage();
  await selectGame(secondCapture);
  // Both tabs may be ready before either has written an unconfirmed photo.
  await waitFor('The first camera input is not ready', () => capture.getByLabel('Загрузить фото').isEnabled());
  await waitFor('The second camera input is not ready', () => secondCapture.getByLabel('Загрузить фото').isEnabled());
  const preview = capture.waitForResponse(response => new URL(response.url()).pathname === '/api/intake/receipts/preview');
  await capture.getByLabel('Загрузить фото').setInputFiles({
    name: 'answer.png', mimeType: 'image/png', buffer: Buffer.from(filledSheet, 'base64'),
  });
  const previewResponse = await preview.catch(async error => {
    throw new Error(`QR preview did not run: ${await capture.locator('body').innerText()}`, { cause: error });
  });
  assert.ok(previewResponse.ok(), `QR preview returned ${previewResponse.status()}: ${await previewResponse.text()}`);
  await capture.getByText('· задача ' + game.tasks[0].number, { exact: false }).waitFor();
  // Until explicit confirmation the exact final photo and key must survive leaving the scan tab,
  // reopening the page, and opening a second tab (including all IndexedDB state).
  async function localCaptures(page) {
    return page.evaluate(({ actorId, gameId }) => new Promise((resolve, reject) => {
      const request = indexedDB.open('olympiad-staff');
      request.onerror = () => reject(request.error);
      request.onsuccess = () => {
        const db = request.result;
        const transaction = db.transaction('drafts');
        const stored = transaction.objectStore('drafts').index('scope').getAll(JSON.stringify([actorId, gameId]));
        transaction.oncomplete = () => { db.close(); resolve(stored.result.map(record => record.draft)); };
        transaction.onerror = () => { db.close(); reject(transaction.error); };
      };
    }), { actorId: 'demo-observer', gameId: game.id });
  }
  const [originalDraft] = await localCaptures(capture);
  assert.ok(originalDraft?.key);
  assert.equal(originalDraft.scan.imageMediaType, 'image/jpeg');
  assert.ok(originalDraft.scan.imageBase64.length < filledSheet.length);
  console.log('Compressed sheet bytes', originalDraft.scan.sourceBytes, originalDraft.scan.sentBytes);
  await capture.getByText('Настройки', { exact: true }).click();
  await capture.getByText('Оригиналы на устройстве', { exact: true }).click();
  const download = capture.waitForEvent('download');
  await capture.getByRole('button', { name: /Скачать оригинал/ }).first().click();
  const original = await download;
  assert.ok((await readFile(await original.path())).equals(Buffer.from(filledSheet, 'base64')));
  console.log('PASS Скачанный оригинал побайтно совпадает с файлом до сжатия');
  assert.equal(originalDraft.scan.qrToken, first.blank.qrToken);
  assert.equal(submissions.length, 0);
  await capture.getByText('Настройки', { exact: true }).click();
  await capture.locator('.navigation summary').click();
  await capture.getByRole('button', { name: 'Печать', exact: true }).click();
  await capture.getByRole('heading', { name: 'Печатные материалы', exact: true }).waitFor();
  await capture.locator('.navigation summary').click();
  await capture.getByRole('button', { name: 'Приём бланков', exact: true }).click();
  await capture.getByRole('img', { name: 'Снимок для отправки' }).waitFor();
  await capture.reload();
  await capture.getByRole('img', { name: 'Снимок для отправки' }).waitFor();
  const [restored] = await localCaptures(capture);
  assert.equal(restored?.key, originalDraft.key);
  assert.equal(restored?.scan.imageBase64, originalDraft.scan.imageBase64);
  assert.equal(submissions.length, 0);
  // A different photograph in a second tab must be durable immediately, not
  // merely kept in that page until the first draft is consumed.
  const secondPreview = secondCapture.waitForResponse(response => new URL(response.url()).pathname === '/api/intake/receipts/preview');
  await secondCapture.getByLabel('Загрузить фото').setInputFiles({
    name: 'second-answer.png', mimeType: 'image/png', buffer: Buffer.from(second.base64, 'base64'),
  });
  const secondPreviewResponse = await secondPreview;
  assert.ok(secondPreviewResponse.ok(), `Second QR preview returned ${secondPreviewResponse.status()}`);
  await secondCapture.getByRole('img', { name: 'Снимок для отправки' }).waitFor();
  const allDrafts = await localCaptures(secondCapture);
  assert.equal(allDrafts.length, 2);
  const additionalDraft = allDrafts.find(item => item.scan.qrToken === second.blank.qrToken);
  assert.ok(additionalDraft?.key && additionalDraft.key !== originalDraft.key);
  assert.equal(additionalDraft.scan.imageBase64, second.base64);
  assert.equal(submissions.length, 0);

  // Invalidate the actual server session, let both cabinets notice, then
  // sign in again as the same observer. Both photos and their keys must survive.
  const previousCookie = (await observer.cookies(origin.href)).find(cookie => cookie.name === 'staff-session');
  assert.ok(previousCookie);
  sessions.delete(previousCookie.value);
  for (const page of [capture, secondCapture]) {
    await page.evaluate(() => window.dispatchEvent(new Event('focus')));
    await page.getByText('Открыть кабинет заново').waitFor();
  }
  await observer.addCookies([{ name: 'staff-session',
    value: sessions.create({ actorId: 'demo-observer', token: 'demo-observer' }, 300), url: origin.href }]);
  await selectGame(capture);
  await selectGame(secondCapture);
  for (const page of [capture, secondCapture]) {
    await page.getByRole('img', { name: 'Снимок для отправки' }).waitFor();
    const saved = await localCaptures(page);
    assert.deepEqual(saved.map(item => [item.key, item.scan]).sort(), allDrafts.map(item => [item.key, item.scan]).sort());
    await page.getByText('Настройки', { exact: true }).click();
    const drafts = page.getByLabel('Сохранённые снимки');
    await drafts.selectOption(originalDraft.key);
    assert.equal(await page.getByAltText('Снимок для отправки').getAttribute('src'), originalDraft.scan.url);
    await drafts.selectOption(additionalDraft.key);
    assert.equal(await page.getByAltText('Снимок для отправки').getAttribute('src'), additionalDraft.scan.url);
    await page.getByText('Настройки', { exact: true }).click();
  }

  // Discard just the second photo so the existing delivery test continues to
  // exercise the first key (the second blank is submitted separately below).
  secondCapture.once('dialog', dialog => dialog.accept());
  await secondCapture.getByText('Переснять').click();
  await waitFor('Discard removed the wrong photograph', async () => {
    const saved = await localCaptures(secondCapture);
    return saved.length === 1 && saved[0].key === originalDraft.key;
  });
  await secondCapture.close();
  await capture.getByText('Настройки', { exact: true }).click();
  await capture.getByText('Обновить снимки').click();
  await capture.getByLabel('Сохранённые снимки').selectOption(originalDraft.key);
  await capture.getByText('Настройки', { exact: true }).click();
  assert.equal(submissions.length, 0);
  console.log('PASS Оба разных неподтверждённых снимка восстановились после истечения сессии и повторного входа');
  const unconfirmedTab = await observer.newPage();
  await selectGame(unconfirmedTab);
  assert.equal(await unconfirmedTab.getByRole('img', { name: 'Снимок для отправки' }).getAttribute('src'),
    await capture.getByRole('img', { name: 'Снимок для отправки' }).getAttribute('src'));
  await unconfirmedTab.close();
  console.log('PASS Браузер сохранил неподтверждённый снимок для отправки и ключ после переключения раздела, перезагрузки и второй вкладки');
  await capture.getByRole('button', { name: 'Снимок чёткий — отправить' }).click();
  await waitFor('The server did not accept the original submission', () => firstStatus);
  assert.equal(firstStatus, 202, "The original submission must acknowledge the saved upload");
  assert.match(firstOperation, /^\/operations\/[a-zA-Z0-9_-]+$/);
  const statusReply = await observer.request.get(new URL('/api/intake' + firstOperation, origin).href, {
    headers: { 'X-Staff-Actor': 'demo-observer', 'X-Staff-Game': game.id },
  });
  assert.equal(statusReply.status(), 200);
  assert.equal(statusReply.headers()['cache-control'], 'no-store');
  assert.equal((await statusReply.json()).operationId, firstOperation.split('/').at(-1));
  await observer.setOffline(true);
  await capture.getByText('Нет связи', { exact: true }).waitFor();
  await observer.setOffline(false);
  await capture.reload();
  await capture.getByText('Отправка · 1', { exact: true }).waitFor();
  const otherTab = await observer.newPage();
  await selectGame(otherTab);
  discard = false;
  await capture.getByText('Отправка · 0', { exact: true }).waitFor();
  await capture.getByText('Отправка · 0', { exact: true }).click();
  await capture.getByText(/Бланк .* · Завершено/).waitFor();
  await otherTab.getByText('Отправка · 0', { exact: true }).waitFor();
  assert.ok(submissions.length >= 2);
  assert.equal(submissions[0].key, originalDraft.key);
  assert.ok(submissions.every(entry => entry.key === submissions[0].key && entry.body === submissions[0].body));
  const receipts = await api(demo + '/api/intake/receipts?gameId=' + game.id);
  assert.deepEqual(receipts.items.map(receipt => receipt.blankId), [first.blank.id]);
  console.log('PASS Браузер восстановил принятую отправку после потери ответа и перезагрузки в двух вкладках');

  await submitPhoto(game, second);
  const checks = () => api(demo + '/api/review/checks?gameId=' + game.id).then(page => page.items);
  await waitFor('Both answers did not reach the review queue', async () => (await checks()).length === 2);
  const otherGame = await api(demo + '/demo/game', { body: { name: 'Активное назначение', system: 'bonuses' } });
  await submitPhoto(otherGame, await issuePhoto(otherGame, otherGame.tasks[0]));
  await waitFor('The other game did not receive its answer', async () =>
    (await api(demo + '/api/review/checks?gameId=' + otherGame.id)).items.length === 1);
  const held = await api(demo + '/api/review/checks/next', { role: 'checker-2', body: { gameId: otherGame.id } });
  assert.ok(held?.id);
  const checker = await workspace('checker-2');
  const review = await checker.newPage();
  const replies = [];
  review.on('response', response => {
    const path = new URL(response.url()).pathname;
    if (path.startsWith('/api/') && response.request().method() === 'POST')
      replies.push([path, response.status(), response.headers()['operation-status']]);
  });
  await selectGame(review);
  await review.getByRole('button', { name: 'Взять следующую карточку' }).click();
  try {
    await review.getByRole('img', { name: /Бланк задачи/ }).waitFor();
  } catch (error) {
    throw new Error(`The card photo is missing: ${await review.locator('body').innerText()}\n${JSON.stringify(replies)}`, { cause: error });
  }
  const current = await review.getByRole('heading', { name: /^Задача / }).innerText();
  await waitFor('The prefetch did not encounter the assignment limit', () =>
    replies.some(([path, status]) => path === '/api/review/checks/next' && status === 204));
  await review.keyboard.down('1');
  await review.getByRole('heading', { name: current, exact: true }).waitFor({ state: 'hidden' });
  try {
    await review.getByRole('img', { name: /Бланк задачи/ }).waitFor();
  } catch (error) {
    throw new Error(`The next photo is missing: ${await review.locator('body').innerText()}\n${JSON.stringify(replies)}`, { cause: error });
  }
  await review.keyboard.down('1');
  await review.keyboard.up('1');
  const decided = await waitFor('The verdict was not committed', async () => {
    const items = await checks();
    return items.some(item => item.verdict === 'correct') && items;
  });
  assert.equal(decided.filter(item => item.verdict).length, 1);
  await review.getByRole('button', { name: 'Вернуть задание' }).click();
  await review.getByRole('button', { name: 'Взять следующую карточку' }).waitFor();
  assert.equal((await checks()).filter(item => item.verdict).length, 1);
  console.log('PASS Браузер записал один вердикт и открыл следующую карточку после освобождения назначения');
} finally {
  await browser?.close();
  await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
}
