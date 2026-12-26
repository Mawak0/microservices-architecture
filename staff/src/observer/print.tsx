import { useRef, useState } from 'react';
import type { Workstation } from '../app';
import { message } from '../messages';
import { filterUrl, useScopedQuery } from '../query';
import { can, type Page } from '../types';
import { Subjects } from './lookup';

interface Blank { id: string; number: number; taskNumber: string }
interface Kit { id: string; blankIds: string[]; taskCardCount: number; taskCardsShared: boolean }
interface PrintJob { id: string; teamId?: string; status: string }

export function download(blob: Blob, filename: string) {
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.download = filename;
  link.href = url;
  link.click();
  window.setTimeout(() => URL.revokeObjectURL(url), 5000);
}

export function Printing({ game, actor, api, queue, jobs, online }: Workstation) {
  const [team, setTeam] = useState('');
  const [task, setTask] = useState('');
  const [selected, select] = useState<string[]>([]);
  const [taskCards, showCards] = useState(true);
  const [offset, setOffset] = useState(0);
  const [printOffset, setPrintOffset] = useState(0);
  const [problem, setProblem] = useState('');
  const [notice, setNotice] = useState('');
  const [working, setWorking] = useState(false);
  const [count, setCount] = useState(1);
  const [modifier, setModifier] = useState('');
  const sending = useRef(false);
  const printPath = filterUrl('/print-jobs', { gameId: game.id, teamId: team, offset: printOffset, limit: 30 });
  const blankPath = filterUrl('/blanks', { gameId: game.id, teamId: team, taskId: task, offset, limit: 25 });
  const list = useScopedQuery(printPath, signal => api.read<Page<PrintJob>>('materials', printPath, signal), [api, jobs, online], 15_000);
  const blanks = useScopedQuery(blankPath, signal => api.read<Page<Blank>>('materials', blankPath, signal), [api, jobs, online]);

  async function enqueue(label: string, path: string, body: object) {
    setProblem('');
    await queue.enqueue(game.id, label, { service: 'materials', path, body });
    if (online) void queue.flush().catch(error => setProblem(message(error)));
  }

  async function safely(work: () => Promise<void>) {
    if (sending.current) return;
    sending.current = true;
    setWorking(true);
    try { await work(); }
    catch (error) { setProblem(message(error)); }
    finally { sending.current = false; setWorking(false); }
  }

  function prepare(blankIds: string[]) {
    if (!team && !can(actor, 'admin')) { setProblem('Для печати выберите команду.'); return Promise.resolve(); }
    if (!blanks.data) { setProblem('Дождитесь списка бланков по выбранным фильтрам.'); return Promise.resolve(); }
    const taskIds = taskCards ? (task ? [task] : game.tasks.map(item => item.id)) : [];
    return enqueue('Печатные материалы', '/print-jobs', { gameId: game.id, teamId: team || null, blankIds, taskIds });
  }

  async function tournament() {
    setProblem('');
    const path = filterUrl('/tournament-pdf', { gameId: game.id, teamId: team });
    const blob = await api.artifact('materials', path);
    download(blob, 'tournament-' + team + '.pdf');
  }

  async function warmUp() {
    if (!window.confirm('Подготовить PDF для всех команд с выпущенными комплектами?')) return;
    let prepared = 0;
    for (const item of game.teams) {
      const kits = await api.read<Page<Kit>>('materials', filterUrl('/kits', { gameId: game.id, teamId: item.id }));
      if (kits.items.length !== 1 || kits.nextOffset != null) continue;
      await enqueue('Подготовка PDF · ' + item.name, '/print-jobs', { gameId: game.id, teamId: item.id,
        kitId: kits.items[0].id, blankIds: [], taskIds: [] });
      prepared++;
    }
    setNotice('Поставлено в очередь ' + prepared + ' из ' + game.teams.length + '. Команды без однозначного комплекта пропущены.');
  }

  async function entireKit() {
    const kits = await api.read<Page<Kit>>('materials', filterUrl('/kits', { gameId: game.id, teamId: team }));
    if (!kits.items.length) { setProblem('Комплект команды ещё не выпущен.'); return; }
    const kit = await api.read<Kit>('materials', '/kits/' + encodeURIComponent(kits.items[0].id));
    setNotice(kit.taskCardsShared ? 'В комплект включены бланки команды. Общие карточки задач печатаются отдельно через выбор условий.' : 'Количество карточек берётся из настроек комплекта.');
    if (!kit.blankIds.length && (kit.taskCardsShared || kit.taskCardCount === 0)) { setProblem('В комплекте нет индивидуальных материалов. Выберите условия задач для отдельной печати.'); return; }
    await enqueue('Комплект команды', '/print-jobs', { gameId: game.id, teamId: team,
      kitId: kits.items[0].id, blankIds: [], taskIds: [] });
  }

  async function issue() {
    if (!window.confirm('Выпустить ' + count + ' новых бланков для выбранной команды и задачи?')) return;
    const selectedModifier = modifier ? { kind: modifier, value: modifier === 'add' ? 3 : 2 } : null;
    await enqueue('Дополнительные бланки', '/blanks', { gameId: game.id, teamId: team,
      taskId: task, count, modifier: selectedModifier });
  }

  function printRow(job: PrintJob) {
    return <li key={job.id}>
        <details><summary>{game.teams.find(t => t.id === job.teamId)?.name ?? 'Задание печати'}</summary>{job.id}</details>
        <span>{job.status === 'completed' ? 'PDF готов' : job.status === 'failed' ? 'Ошибка подготовки' : 'Готовится'}</span>
        {job.status === 'completed' && <button className="quiet" disabled={working || !online} onClick={() => void safely(async () => {
          const pdf = await api.artifact('materials', '/print-jobs/' + encodeURIComponent(job.id) + '/artifact');
          download(pdf, 'olympiad-' + job.id + '.pdf');
        })}>Скачать PDF</button>}
      </li>;
  }

  const filters = {
    game, team, task, disabled: working,
    setTeam(value: string) { setTeam(value); setOffset(0); setPrintOffset(0); select([]); setNotice(''); },
    setTask(value: string) { setTask(value); setOffset(0); select([]); setNotice(''); },
  };
  return <div className="columns printing">
    <section className="panel stack">
      <h1>Печатные материалы</h1>
      <div className="row">
        <Subjects {...filters} only="team"/>
      </div>
        <button className="primary" disabled={working || !team || !online} onClick={() => void safely(entireKit)}>Весь комплект</button>
      {problem && <p role="alert">{problem}</p>}
      {notice && <p role="status">{notice}</p>}
      <details className="more-print"><summary>Другие варианты печати и выпуск</summary>
      <div className="stack">
      {can(actor, 'admin') && <button className="quiet" disabled={working || !online || !team}
        onClick={() => void safely(tournament)}>Скачать PDF команды за турнир</button>}
      <Subjects {...filters} only="task"/>
      {blanks.error != null && <p role="status">Список бланков недоступен.</p>}
      {!blanks.data && !blanks.error && <p role="status">Загрузка бланков…</p>}
      <fieldset disabled={working || !blanks.data}>
        <legend>Бланки в PDF</legend>
        {blanks.data?.items.length === 0 && blanks.error == null && <p>Бланки по этим фильтрам не найдены.</p>}
        {(blanks.data?.items ?? []).map(blank => <label key={blank.id}>
          <input type="checkbox" checked={selected.includes(blank.id)}
            onChange={e => select(e.target.checked ? [...selected, blank.id] : selected.filter(id => id !== blank.id))}/>
          № {blank.number} · задача {blank.taskNumber}
        </label>)}
      </fieldset>
      <label><input type="checkbox" checked={taskCards} onChange={e => showCards(e.target.checked)}/>Добавить условия задач</label>
      <div className="row">
        {offset > 0 && <button className="quiet" onClick={() => setOffset(offset - 25)}>Предыдущие бланки</button>}
        {blanks.data?.nextOffset != null && <button className="quiet" onClick={() => setOffset(blanks.data!.nextOffset!)}>Следующие бланки</button>}
        <button disabled={working || !blanks.data || !selected.length && !taskCards || !team && !can(actor, 'admin')} onClick={() => void safely(() => prepare(selected))}>Подготовить PDF</button>
        {can(actor, 'admin') && <button className="quiet" disabled={working || !online}
          onClick={() => void safely(warmUp)}>Подготовить PDF всех команд</button>}
        <p>Повторная печать того же комплекта использует готовый PDF. Скачать его можно в списке заданий.</p>
      </div>
      {!team && !can(actor, 'admin') && <p role="status">Для печати выберите команду.</p>}
      {can(actor, 'admin') && <fieldset className="stack">
        <legend>Выпуск бланков</legend>
        <button className="quiet" disabled={working || !team} onClick={() => {
          if (window.confirm('Подготовить комплект выбранной команды?'))
            void safely(() => enqueue('Комплект команды', '/kits', { gameId: game.id, teamId: team }));
        }}>Создать комплект</button>
        <label>Количество<input type="number" min={1} max={10000} value={count} onChange={e => setCount(e.target.valueAsNumber || 1)}/></label>
        {game.capabilities?.modifiersAllowed && <label>Модификатор<select value={modifier} onChange={e => setModifier(e.target.value)}>
          <option value="">Без модификатора</option><option value="add">+3</option><option value="multiply">×2</option>
        </select></label>}
        <button disabled={working || !team || !task || count < 1 || count > 10000} onClick={() => void safely(issue)}>Выпустить дополнительные</button>
      </fieldset>}
      </div></details>
    </section>
    <section className="panel">
      <h2>Задания печати</h2>
      {online && !list.data && !list.error && <p role="status">Загрузка заданий…</p>}
      <button className="quiet" onClick={list.reload}>Обновить список</button>
      {list.error != null && <p role="status">Список печати недоступен.</p>}
      {online && list.data?.items.length === 0 && list.error == null && <p>Заданий печати пока нет.</p>}
      {list.data?.items[0] && <ul className="records">{printRow(list.data.items[0])}</ul>}
      <details>
        <summary>История печати</summary>
        <ul className="records">{list.data?.items.slice(1).map(printRow)}</ul>
      <div className="row">
        {printOffset > 0 && <button className="quiet" onClick={() => setPrintOffset(printOffset - 30)}>Предыдущие PDF</button>}
        {list.data?.nextOffset != null && <button className="quiet" onClick={() => setPrintOffset(list.data!.nextOffset!)}>Следующие PDF</button>}
      </div>
      </details>
    </section>
  </div>;
}
