import type { Workstation } from '../app';
import { filterUrl, useQuery } from '../query';

interface Totals { taskId: string; attempts: number; correct: number; pending: number; successRate: number }

export function Statistics({ api, game, online }: Pick<Workstation, 'api' | 'game' | 'online'>) {
  const path = filterUrl('/task-statistics', { gameId: game.id });
  const result = useQuery(signal => api.read<{ items: Totals[] }>('review', path, signal),
    [api, game.id, online], 30_000);
  const items = result.data?.items;
  const counts = new Map(items?.map(row => [row.taskId, row]));
  return <section className="panel stack">
    <div className="row">
      <h2>Статистика по задачам</h2>
      <button className="quiet" disabled={!online} onClick={result.reload}>Обновить статистику</button>
    </div>
    {result.error != null || !online ? <p role="status">Не удалось обновить статистику. Данные могут устареть.</p>
      : !items && <p>Получаем статистику…</p>}
    {items && <>
      <div className="statistics"><table>
        <thead><tr><th>Задача</th><th>Попытки</th><th>Верно</th><th>Ждут решения</th><th>Успех</th></tr></thead>
        <tbody>{game.tasks.map(task => {
          const row = counts.get(task.id);
          return <tr key={task.id}>
            <th scope="row">№ {task.number}</th><td>{row?.attempts ?? 0}</td>
            <td>{row?.correct ?? 0}</td><td>{row?.pending ?? 0}</td>
            <td>{row?.attempts ? (100 * row.successRate).toLocaleString('ru-RU', { maximumFractionDigits: 1 }) + '%' : '—'}</td>
          </tr>;
        })}</tbody>
      </table></div>
      <small>Доля верных среди всех сданных попыток, включая ожидающие проверки.</small>
    </>}
  </section>;
}
