import { drawAnswerSheet } from './answer-sheet.js';

const users = [
  ['observer', 'Наблюдатель'], ['checker', 'Проверяющий № 1'],
  ['checker-2', 'Проверяющий № 2'], ['admin', 'Администратор'],
  ['organizer', 'Организатор команды'],
];

async function request(path, data, role) {
  const response = await fetch(path, { method: data ? 'POST' : 'GET',
    headers: { 'Content-Type': 'application/json', 'X-Demo-Role': role ?? 'admin' },
    body: data && JSON.stringify(data) });
  if (!response.ok) throw Error((await response.json().catch(() => ({}))).code || 'Запрос отклонён');
  return response.status === 204 ? null : response.json();
}

// Add developer controls only to the isolated stand. No UI for staff tasks is duplicated.
class DemoTools extends HTMLElement {
  connectedCallback() {
    this.innerHTML = `
      <button class="demo-open">Демо<span>режим</span></button>
      <dialog class="demo-panel" aria-label="Демонстрация">
        <div class="row"><h2>Демонстрация</h2><button class="quiet" data-close aria-label="Закрыть">×</button></div>
        <div class="row tabs"><button class="quiet">Пользователь</button><button class="quiet">Сценарии</button><button class="quiet">События и HTTP</button></div>
        <p role="status"></p>
        <section class="stack"><h3>Кем войти в кабинет?</h3></section>
        <section class="stack" hidden>
          <form class="stack"><label>Название игры<input name="title" required maxlength="90" value="Финал"></label>
            <label>Система<select name="system"><option value="bonuses">Бонусы</option><option value="domino">Домино</option><option value="tic-tac-toe">Крестики-нолики</option></select></label>
            <button>Создать игру</button>
          </form>
          <div class="stack" data-game>
            <h3></h3>
            <div class="row"><button class="quiet" data-close-game>Закрыть приём</button>
              <button class="quiet" data-reopen>Открыть позднюю сдачу</button></div>
            <label>Бланк<select data-blank></select></label>
            <label>Ответ на снимке<input data-answer value="5" maxlength="60"></label>
            <button data-shot>Подставить снимок</button>
            <button class="quiet" data-invalid>Проверить поддельный QR</button>
            <small>Откройте приём бланков. После генерации подтвердите снимок в кабинете.</small>
          </div>
          <button class="quiet" data-fault>Отключить приём событий стендом на 30 с</button>
        </section>
        <section class="stack" hidden>
          <button class="quiet" data-update>Обновить</button>
          <div data-health></div><h3>События</h3><ol data-events></ol>
          <h3>HTTP</h3><ol data-requests></ol>
        </section>
      </dialog>`;
    const q = selector => this.querySelector(selector);
    const dialog = q('dialog');
    const status = q('[role=status]');
    const tabs = [...this.querySelectorAll('.tabs button')];
    const pages = [...this.querySelectorAll('section')];
    const current = () => this.dataset.game;
    let locked = false;
    const run = async action => {
      if (locked) return;
      locked = true;
      const controls = [...dialog.querySelectorAll('button:not([data-close])')];
      controls.forEach(button => { button.disabled = true; });
      status.textContent = '';
      try { await action(); }
      catch (error) { status.textContent = error.message; }
      finally {
        controls.forEach(button => { button.disabled = false; });
        locked = false;
      }
    };
    const switching = () => {
      if (this.dataset.locked === 'true') throw Error('Завершите сохранение снимка.');
      return this.dataset.pending !== 'true' || confirm('Есть незавершённая работа. Продолжить?');
    };
    const selectGame = (id, actor = this.dataset.actor) => {
      if (id && actor) sessionStorage.setItem('staff-game:' + actor, id);
      location.reload();
    };
    for (const [role, title] of users) {
      const button = document.createElement('button');
      button.className = 'quiet';
      button.textContent = title;
      button.dataset.role = role;
      button.onclick = () => run(async () => {
        if (!switching()) return;
        await request('/demo/switch', {}, role);
        selectGame(current(), 'demo-' + role);
      });
      pages[0].append(button);
    }
    const log = (list, rows) => {
      list.replaceChildren();
      for (const line of rows.slice(0, 25)) {
        const item = document.createElement('li');
        item.textContent = line;
        list.append(item);
      }
    };
    const refresh = async index => {
      tabs.forEach((tab, i) => {
        pages[i].hidden = i !== index;
        tab.setAttribute('aria-pressed', String(index === i));
      });
      if (!index) {
        for (const item of this.querySelectorAll('[data-role]'))
          item.setAttribute('aria-pressed', String('demo-' + item.dataset.role === this.dataset.actor));
        return;
      }
      const view = await request('/demo/state');
      if (index === 2) {
        q('[data-health]').textContent = view.health.map(h => h.service + (h.healthy ? ' ✓' : ' недоступен')).join(' · ');
        log(q('[data-events]'), view.events.map(e => e.type + ' · ' + e.eventId));
        log(q('[data-requests]'), view.requests.map(r => r.status + ' · ' + r.method + ' ' + r.service + r.path + ' · ' + r.ms + ' мс'));
        return;
      }
      const game = view.games.find(g => g.id === current());
      q('[data-game]').hidden = !game;
      if (!game) return;
      q('[data-game] h3').textContent = game.name;
      const blanks = q('[data-blank]');
      blanks.replaceChildren();
      let offset = 0;
      do {
        const page = await request('/api/materials/blanks?gameId=' + game.id + '&limit=25&offset=' + offset);
        for (const entry of page.items) {
          const team = game.teams?.find(t => t.id === entry.teamId);
          blanks.add(new Option((team?.name ?? game.teamName) + ' · № ' + entry.number + ' · задача ' + entry.taskNumber, entry.id));
        }
        offset = page.nextOffset;
      } while (offset != null && blanks.length < 100);
      if (!blanks.length) blanks.add(new Option('Сначала выпустите комплект в разделе «Печать»', ''));
    }
    tabs.forEach((button,i) => button.onclick = () => run(() => refresh(i)));
    q('[data-update]').onclick = () => run(() => refresh(2));
    q('.demo-open').onclick = () => {
      dialog.showModal();
      void run(() => refresh(0));
    };
    q('[data-close]').onclick = () => dialog.close();
    q('form').onsubmit = event => {
      event.preventDefault();
      void run(async () => {
        if (!switching()) return;
        const form = new FormData(q('form'));
        const game = await request('/demo/game', { name: form.get('title'), system: form.get('system') });
        selectGame(game.id);
      });
    };
    const deadline = reopen => run(async () => {
      if (!confirm(reopen ? 'Разрешить позднюю сдачу?' : 'Завершить сроки сдачи и апелляций?')) return;
      await request('/demo/deadline', { gameId: current(), reopen });
      status.textContent = reopen ? 'Поздняя сдача открыта' : 'Приём закрыт';
      window.dispatchEvent(new Event('focus'));
    });
    q('[data-close-game]').onclick = () => deadline(false);
    q('[data-reopen]').onclick = () => deadline(true);
    q('[data-fault]').onclick = () => run(async () => {
      await request('/demo/outage', {});
      status.textContent = 'Приём событий возобновится автоматически через 30 секунд.';
    });
    const picture = invalid => run(async () => {
      const input = document.querySelector('.file-picker input');
      if (!input || input.disabled) throw Error('Откройте камеру и завершите текущий снимок.');
      const id = q('[data-blank]').value;
      if (!id) throw Error('Сначала выпустите бланк.');
      const blank = await request('/api/materials/blanks/' + encodeURIComponent(id));
      const game = (await request('/demo/state')).games.find(g => g.id === current());
      const qr = new Image();
      qr.src = (await request('/demo/qr', { token: invalid ? 'invalid-' + crypto.randomUUID() : blank.qrToken })).image;
      await qr.decode();
      const canvas = document.createElement('canvas');
      drawAnswerSheet(canvas, qr, { teamName: game.teams?.find(t=>t.id===blank.teamId)?.name ?? game.teamName,
        blankNumber: blank.number, taskNumber: blank.taskNumber,
        statement: game.tasks.find(t=>t.id===blank.taskId)?.statement, answer:q('[data-answer]').value });
      const image = await new Promise(resolve => canvas.toBlob(resolve));
      if (!image || !input.isConnected || input.disabled) throw Error('Повторите создание снимка.');
      const files = new DataTransfer();
      files.items.add(new File([image], 'answer.png', { type:'image/png' }));
      input.files = files.files;
      dialog.close();
      input.dispatchEvent(new Event('change', { bubbles: true }));
    });
    q('[data-shot]').onclick = () => picture(false);
    q('[data-invalid]').onclick = () => picture(true);
  }
}
customElements.define('workspace-tools', DemoTools);
