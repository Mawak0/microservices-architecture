import { useState } from 'react';
import { filterUrl, useScopedQuery } from '../query';
import { message } from '../messages';
import type { Workstation } from '../app';

type Preview = { count: number; inProgress: number; blocked: number; selection: string };
type Props = Pick<Workstation, 'api' | 'game' | 'online' | 'queue' | 'jobs'>;

export function Rechecks({ api, game, online, queue, jobs }: Props) {
  const [task, select] = useState('');
  const [reason, explain] = useState('');
  const [busy, lock] = useState(false);
  const [notice, tell] = useState('');
  const path = filterUrl('/rechecks', { gameId: game.id, taskId: task });
  const result = useScopedQuery(path, signal => task ? api.read<Preview>('review', path, signal) :
    Promise.resolve(undefined), [api, jobs, online]);
  const preview = result.data;
  async function submit() {
    if (!preview || !window.confirm('Повторно проверить работ: ' + preview.count + '? Причина: ' + reason.trim())) return;
    lock(true);
    try {
      await queue.enqueue(game.id, 'Массовая перепроверка', { service: 'review', path: '/rechecks',
        body: { gameId: game.id, taskId: task, reason: reason.trim(), selection: preview.selection } });
      explain(''); tell('Запрос сохранён. Статус запуска доступен в операциях.');
      await queue.flush();
    } catch (e) { tell(message(e)); } finally { lock(false); result.reload(); }
  }
  return <details className="panel"><summary>Перепроверка по задаче</summary>
    <p>Работы вернутся в очередь жюри. Квота апелляций не изменится.</p>
    <label>Задача для перепроверки<select disabled={busy} value={task} onChange={e => {
      select(e.target.value); tell(''); explain('');
    }}><option value="">Выберите задачу</option>
      {game.tasks.map(t => <option key={t.id} value={t.id}>{t.number}</option>)}</select></label>
    {task && <button className="quiet" disabled={busy || !online} onClick={result.reload}>Обновить количество</button>}
    {result.error != null && <p role="alert">Нельзя получить выборку. Проверьте доступ и публикацию итогов.</p>}
    {preview && <><p>Доступно {preview.count} · На перепроверке {preview.inProgress} · Заблокировано {preview.blocked}</p>
      {!!preview.blocked && <p>Дождитесь завершения апелляций и пересъёмок.</p>}
      <label>Причина для жюри<textarea disabled={busy} maxLength={500} value={reason} onChange={e => explain(e.target.value)}/></label>
      <button disabled={busy || !online || result.error != null || !reason.trim() || !preview.count || !!preview.inProgress || !!preview.blocked}
        onClick={() => void submit()}>Подтвердить перепроверку</button></>}
    {notice && <p role="status">{notice}</p>}
  </details>;
}
