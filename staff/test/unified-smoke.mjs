import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { chromium } from 'playwright';

const base = 'http://127.0.0.1:19180';
async function api(path, data) {
  const response = await fetch(base + path, {
    method: data ? 'POST' : 'GET', body: data && JSON.stringify(data),
    headers: { 'Content-Type': 'application/json', 'X-Demo-Role': 'admin' },
  });
  assert.ok(response.ok, path + ' ' + response.status);
  return response.json();
}
async function until(read) {
  for (let i = 0; i < 100; i++) {
    if (await read()) return;
    await delay(200);
  }
  assert.fail('Timed out: ' + read);
}
const game = await api('/demo/game', { name: 'Финал', system: 'bonuses' });
const other = await api('/demo/game', { name: 'Тренировка', system: 'bonuses' });
const browser = await chromium.launch({ executablePath: process.env.STAFF_TEST_BROWSER });
const page = await browser.newPage();
page.setDefaultTimeout(20_000);
page.on('dialog', dialog => dialog.accept());
const errors = [];
page.on('pageerror', error => errors.push(error.message));
const button = name => page.getByRole('button', { name, exact: true });
const click = name => button(name).click();
const picker = page.locator('.game-picker select');
const preview = page.getByAltText('Снимок для отправки');
const confirm = 'Снимок чёткий — отправить';
const shutter = button('Снять бланк');
const settings = () => page.getByText('Настройки', { exact: true }).click();
const show = url => page.evaluate(url => window.present(url), url);
async function login(role) {
  await page.locator('.demo-open').click();
  await page.locator('[data-role="' + role + '"]').click();
  await page.locator('workspace-tools[data-actor="demo-' + role + '"]').waitFor();
  if (await picker.inputValue() !== game.id) await picker.selectOption(game.id);
}
async function menu(label) {
  await page.locator('.navigation summary').click();
  await click(label);
}
async function sizes(section) {
  for (const w of [320, 360, 390, 430, 768, 820, 834, 1024, 1280, 1440]) {
    const h = w < 768 ? 740 : 1100;
    for (const [width, height] of w < 1100 ? [[w,h],[h,w]] : [[w,900]]) {
      await page.setViewportSize({ width, height });
      const overflow = await page.evaluate(() => {
        const bad = [...document.querySelectorAll('button,select,textarea,summary')].filter(el => {
          const r = el.getBoundingClientRect();
          return el.checkVisibility() && r.width && (r.left < -1 || r.right > innerWidth + 1) && !el.closest('table');
        });
        return [document.documentElement.scrollWidth - innerWidth, ...bad.map(x => x.outerHTML.slice(0,100))];
      });
      assert.deepEqual(overflow, [0], section + ' ' + width + '×' + height + ' ' + overflow);
    }
  }
  console.log('PASS Размеры и ориентации · ' + section);
}
try {
  // Exercise the actual video, decoder, storage and upload paths. Only the camera is synthetic.
  function testCamera() {
    const canvas = document.createElement('canvas');
    canvas.width = 900;
    canvas.height = 700;
    const ctx = canvas.getContext('2d');
    window.present = async src => {
      const img = new Image();
      img.src = src;
      await img.decode();
      ctx.fillStyle = '#fff';
      ctx.fillRect(0,0,900,700);
      ctx.drawImage(img,40,110,480,480);
      ctx.fillStyle = '#000';
      ctx.font = '96px sans-serif';
      ctx.fillText('5',640,370);
    };
    // Same frame must remain available for successive video samples.
    setInterval(() => ctx.fillRect(0,0,1,1), 100);
    navigator.mediaDevices.getUserMedia = async () => {
      window.camera = canvas.captureStream(12);
      return window.camera;
    };
    const put = IDBObjectStore.prototype.put;
    IDBObjectStore.prototype.put = function (...args) {
      if (this.name === 'drafts' && window.failSave)
        throw new DOMException('Full', 'QuotaExceededError');
      return put.apply(this, args);
    };
  }
  await page.addInitScript(testCamera);
  await page.goto(base);
  await login('admin');
  await menu('Печать');
  await page.locator('.area-print select').first().selectOption(game.teamId);
  await page.locator('.more-print summary').click();
  await click('Создать комплект');
  const blanks = async () => (await api('/api/materials/blanks?gameId=' + game.id)).items;
  await until(async () => (await blanks()).length === 3);
  await page.locator('.more-print summary').click();
  await click('Весь комплект');
  await until(async () => {
    await click('Обновить список');
    return button('Скачать PDF').isVisible();
  });
  const download = page.waitForEvent('download');
  await click('Скачать PDF');
  assert.equal((await readFile(await (await download).path())).subarray(0,4).toString(), '%PDF');
  await sizes('Печать');
  const codes = await Promise.all((await blanks()).slice(0,2).map(async item => {
    const blank = await api('/api/materials/blanks/' + item.id);
    return (await api('/demo/qr', { token: blank.qrToken })).image;
  }));
  await login('observer');
  await shutter.waitFor();
  await sizes('Камера');
  await click('Полноэкранный режим');
  assert.ok(await page.locator('.status').isVisible());
  await click('Выйти из полноэкранного режима');
  await settings();
  await page.getByLabel('Автосъёмка по QR').check();
  await settings();
  await page.evaluate(() => { window.failSave = true; });
  await show(codes[0]);
  await button('Повторить сохранение снимка').waitFor();
  assert.ok(await button(confirm).isDisabled());
  await page.evaluate(() => { window.failSave = false; });
  await click('Повторить сохранение снимка');
  await until(() => button(confirm).isEnabled());
  const src = await preview.getAttribute('src');
  await sizes('Подтверждение');
  assert.equal(await preview.getAttribute('src'), src);
  await picker.selectOption(other.id);
  await shutter.waitFor();
  assert.equal(await preview.count(), 0);
  await picker.selectOption(game.id);
  await preview.waitFor();
  await menu('Журнал приёма');
  assert.equal(await page.evaluate(() => window.camera.getTracks()[0].readyState), 'ended');
  await menu('Приём бланков');
  await preview.waitFor();
  await login('organizer');
  await page.getByText('Нет доступных разделов').waitFor();
  assert.equal(await preview.count(), 0);
  const denied = await page.request.post(base + '/api/review/checks/next', {
    headers: { 'X-Staff-Actor': 'demo-organizer', 'X-Staff-Game': game.id, Origin: base },
    data: { gameId: game.id },
  });
  assert.equal(denied.status(), 403);
  await login('observer');
  assert.equal(await preview.getAttribute('src'), src);
  assert.ok(await page.getByLabel('Автосъёмка по QR').isChecked());
  const checks = async () => (await api('/api/review/checks?gameId=' + game.id)).items;
  assert.equal((await checks()).length, 0);
  await click(confirm);
  await shutter.waitFor();
  await until(async () => (await checks()).length === 1);
  await show(codes[1]);
  await preview.waitFor();
  await click(confirm);
  await shutter.waitFor();
  await delay(1600);
  assert.equal(await preview.count(), 0);
  await until(async () => (await checks()).length === 2);
  console.log('PASS Черновик, отказ хранилища, изоляция, автосъёмка и смена QR');
  await login('checker');
  await click('Взять следующую карточку');
  const photo = page.getByAltText(/Бланк задачи/);
  await photo.waitFor();
  await sizes('Карточка');
  const task = await photo.getAttribute('alt');
  await page.keyboard.press('2');
  await until(async () => (await photo.getAttribute('alt')) !== task);
  await click('Повернуть');
  await click('Предыдущий бланк');
  await page.getByAltText('Снимок из истории').waitFor();
  await click('Закрыть просмотр');
  assert.match(await photo.getAttribute('style'), /rotate\(90deg\)/);
  // A different browser session is already taking photos while the jury asks for a retake.
  const watching = await browser.newPage();
  await watching.addInitScript(testCamera);
  await watching.goto(base);
  await watching.locator('.demo-open').click();
  await watching.locator('[data-role=observer]').click();
  await watching.locator('.game-picker select').selectOption(game.id);
  await watching.locator('.shutter:enabled').waitFor();
  await watching.locator('.scan-tools summary').filter({ hasText: /^Пересъёмки\s*$/ }).waitFor();
  await click('Плохое фото');
  await until(async () => (await api('/api/review/retakes?gameId=' + game.id)).items.length > 0);
  await watching.bringToFront();
  await watching.locator('.scan-tools summary').filter({ hasText: /Пересъёмки 1/ }).waitFor();
  assert.equal(await watching.evaluate(() => window.camera.getTracks()[0].readyState), 'live');
  await watching.close();
  await login('observer');
  await page.locator('.scan-tools summary').filter({ hasText: /Пересъёмки 1/ }).waitFor();
  await click('Журнал');
  await page.locator('li').filter({ hasText: 'задача ' + task.split(' ').at(-1) }).getByRole('button', { name: 'Апелляция' }).click();
  const reason = 'Ответ совпадает с эталоном';
  await page.getByLabel('Причина').fill(reason);
  await sizes('Журнал');
  assert.equal(await page.getByLabel('Причина').inputValue(), reason);
  await click('Подать апелляцию');
  await until(async () => (await api('/api/review/appeal-quotas/' + game.id)).remaining === 1);
  await login('checker-2');
  await click('Апелляции · 1');
  await click('Взять следующую карточку');
  await page.getByText(reason).waitFor();
  assert.equal(await button('Подать апелляцию').count(), 0);
  await page.getByLabel('Обоснование').fill('Исправляем ошибку');
  await page.getByLabel('Исправить ошибку жюри').check();
  await sizes('Апелляция');
  await click('Сохранить решение');
  await until(async () => (await checks()).some(x => x.verdict === 'correct'));
  await login('admin');
  await menu('Администрирование');
  await sizes('Обзор');
  await picker.selectOption(other.id);
  await page.locator('.demo-open').click();
  await click('Сценарии');
  // Click immediately, while the list of available blanks may still be loading.
  await click('Закрыть приём');
  await page.locator('dialog [role=status]').filter({ hasText: 'Приём закрыт' }).waitFor();
  await page.locator('[data-close]').click();
  await menu('Проверка ответов');
  await page.getByText('Проверка завершена.').waitFor({ timeout: 35_000 });
  assert.deepEqual(errors, []);
  console.log('PASS Вердикт, история, пересъёмка и апелляция другого сотрудника');
} catch (error) {
  console.error(await page.locator('body').innerText());
  throw error;
} finally {
  await browser.close();
}
