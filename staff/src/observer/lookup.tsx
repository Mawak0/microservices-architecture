import { useRef, useState } from 'react';
import type { Workstation } from '../app';
import { message } from '../messages';
import { filterUrl, useScopedQuery } from '../query';
import type { Game, Page } from '../types';

interface Receipt { id: string; blankId: string; teamId: string; taskNumber: string; acceptedAt: string }
interface ReviewCase { id: string; receiptId: string; gameId: string; teamId: string; taskNumber: string; status: string }
interface AppealPermission { allowed: boolean; remaining: number; code?: string }
interface Selection { receipt: Receipt; attempt: number }

type Filters = { game: Game; team: string; task: string; setTeam(team: string): void; setTask(task: string): void; disabled?: boolean };

export function Subjects({ game, team, task, setTeam, setTask, disabled }: Filters) {
  return <>
    <TeamField {...{ game, team, setTeam, disabled }}/>
    <TaskField {...{ game, task, setTask, disabled }}/>
  </>;
}

export function TeamField({ game, team, setTeam, disabled }: Pick<Filters, 'game' | 'team' | 'setTeam' | 'disabled'>) {
  return <label>Команда<select value={team} disabled={disabled} onChange={e => setTeam(e.target.value)}>
      <option value="">Все команды</option>
      {game.teams.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
    </select></label>;
}

export function TaskField({ game, task, setTask, disabled }: Pick<Filters, 'game' | 'task' | 'setTask' | 'disabled'>) {
  return <label>Задача<select value={task} disabled={disabled} onChange={e => setTask(e.target.value)}>
      <option value="">Все задачи</option>
      {game.tasks.map(item => <option key={item.id} value={item.id}>{item.number}</option>)}
    </select></label>;
}

export function Lookup({ game, api, queue, online, jobs }: Workstation) {
  const [team, setTeam] = useState('');
  const [task, setTask] = useState('');
  const [blank, setBlank] = useState('');
  const [offset, setOffset] = useState(0);
  const [selected, select] = useState<Selection>();
  const attempt = useRef(0);
  const [reason, setReason] = useState('');
  const [problem, setProblem] = useState('');
  const [saving, setSaving] = useState(false);
  const sending = useRef(false);
  const path = filterUrl('/receipts', { gameId: game.id, teamId: team, taskId: task, blankId: blank.trim(), offset, limit: 20 });
  const list = useScopedQuery(path, signal => api.read<Page<Receipt>>('intake', path, signal), [api, online, jobs]);
  const receipt = selected?.receipt;
  const checkPath = receipt ? filterUrl('/checks/search', { gameId: game.id, receiptId: receipt.id }) : '';
  const selectionScope = JSON.stringify([checkPath, selected?.attempt]);
  const check = useScopedQuery(selectionScope, signal => receipt
    ? api.read<Page<ReviewCase>>('review', checkPath, signal)
    : Promise.resolve(undefined), [api, online, jobs]);
  const caseItem = receipt && !check.error ? check.data?.items.find(item => item.receiptId === receipt.id &&
    item.gameId === game.id && item.teamId === receipt.teamId && item.taskNumber === receipt.taskNumber) : undefined;
  const permissionPath = caseItem ? '/checks/' + encodeURIComponent(caseItem.id) + '/appeal-availability' : '';
  const permission = useScopedQuery(JSON.stringify([selectionScope, permissionPath]), signal => caseItem
    ? api.read<AppealPermission>('review', permissionPath, signal)
    : Promise.resolve(undefined), [api, online, jobs]);
  const allowed = !!caseItem && !!permission.data?.allowed && permission.error == null;
  const teamName = (item: Receipt) => game.teams.find(t => t.id === item.teamId)?.name ?? item.teamId;

  function findCase(item: Receipt) {
    if (sending.current) return;
    setProblem('');
    setReason('');
    select({ receipt: item, attempt: ++attempt.current });
  }

  function clearSelection() {
    select(undefined);
    setReason('');
    setProblem('');
  }

  function changeFilter(update: () => void) {
    if (sending.current) return;
    clearSelection();
    update();
  }

  async function appeal() {
    if (!caseItem || !receipt || !reason.trim() || sending.current || !allowed ||
        !window.confirm('Подать апелляцию: ' + teamName(receipt) + ', задача ' + receipt.taskNumber +
          ', бланк ' + receipt.blankId + '? Будет использовано одно обращение из общей квоты.')) return;
    sending.current = true;
    setSaving(true);
    try {
      await queue.enqueue(game.id, 'Апелляция · задача ' + caseItem.taskNumber, {
        service: 'review', path: '/appeals', body: { checkId: caseItem.id, reason: reason.trim() },
      });
      clearSelection();
      if (online) void queue.flush().catch(error => setProblem(message(error)));
    } catch (error) { setProblem(message(error)); }
    finally { sending.current = false; setSaving(false); }
  }

  return <section className="panel stack">
    <h2>Принятые бланки</h2>
    <div className="row">
      <Subjects game={game} team={team} task={task} disabled={saving}
        setTeam={value => changeFilter(() => { setTeam(value); setOffset(0); })}
        setTask={value => changeFilter(() => { setTask(value); setOffset(0); })}/>
      <label>ID бланка<input value={blank} disabled={saving}
        onChange={e => changeFilter(() => { setBlank(e.target.value); setOffset(0); })}/></label>
      <button className="quiet" onClick={list.reload}>Обновить журнал</button>
    </div>
    {problem && <p role="alert">{problem}</p>}
    {list.error != null && <p role="status">Журнал не обновился. Проверьте связь.</p>}
    {!list.data && !list.error && <p role="status">Загрузка журнала…</p>}
    {list.data?.items.length === 0 ? <p>Нет принятых бланков.</p> : <ul className="records">
      {list.data?.items.map(item => <li key={item.id}>
        <div className="receipt">
          {teamName(item)} · задача {item.taskNumber}
          <details><summary>ID бланка</summary><small>{item.blankId}</small></details>
        </div>
        <time dateTime={item.acceptedAt}>{new Date(item.acceptedAt).toLocaleTimeString('ru-RU')}</time>
        {game.capabilities?.appealsAllowed !== false &&
          <button className="quiet" disabled={saving} onClick={() => findCase(item)}>Апелляция</button>}
      </li>)}
    </ul>}
    <div className="row">
      {offset > 0 && <button className="quiet" disabled={saving}
        onClick={() => changeFilter(() => setOffset(offset - 20))}>Назад</button>}
      {list.data?.nextOffset != null && <button className="quiet" disabled={saving}
        onClick={() => changeFilter(() => setOffset(list.data!.nextOffset!))}>Дальше</button>}
    </div>
    {receipt && <div className="stack">
      <h3>Апелляция · {teamName(receipt)} · задача {receipt.taskNumber}</h3>
      <p>Бланк {receipt.blankId}</p>
      {check.error != null ? <p role="alert">{message(check.error)}</p>
        : check.data && !caseItem ? <p role="status">Бланк ещё передаётся в проверку.</p>
        : !caseItem && <p role="status">Поиск дела…</p>}
      {caseItem && <>
        {permission.data && <p>Доступно обращений в игре — {permission.data.remaining}</p>}
        {!permission.data && !permission.error && <p role="status">Проверка доступности апелляции…</p>}
        {permission.error != null && <p role="alert">{message(permission.error)}</p>}
        {permission.data?.code && <p role="status">{message(permission.data.code)}</p>}
      </>}
      <form className="stack" onSubmit={e => { e.preventDefault(); void appeal(); }}>
        {caseItem && <label>Причина<textarea required disabled={saving} value={reason}
          onChange={e => setReason(e.target.value)}/></label>}
        <div className="row">
          <button disabled={!allowed || saving}>Подать апелляцию</button>
          <button type="button" className="quiet" disabled={saving} onClick={clearSelection}>Закрыть</button>
        </div>
      </form>
    </div>}
  </section>;
}
