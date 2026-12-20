import { useEffect, useState } from 'react';
import { originals, downloadOriginal } from './originals';

export function Recent({ owner, game, revision }: { owner: string; game: string; revision: number }) {
  const [open, toggle] = useState(false);
  const [rows, update] = useState<Awaited<ReturnType<typeof originals>>>([]);
  const [error, fail] = useState(false);
  useEffect(() => {
    let active = true;
    update([]);
    if (open) void originals(owner, game).then(items => {
      if (active) { update(items); fail(false); }
    }, () => { if (active) fail(true); });
    return () => { active = false; };
  }, [open, owner, game, revision]);
  return <details onToggle={e => toggle(e.currentTarget.open)}>
    <summary>Оригиналы на устройстве</summary>
    <p>На устройстве хранятся три последних снимка на срок до семи дней. Здесь видны только ваши снимки этой игры.</p>
    {error ? <p>Не удалось открыть хранилище оригиналов.</p> :
      rows.length === 0 && <p>Нет доступных оригиналов.</p>}
    {rows.filter(row => row.owner === owner && row.game === game).map(row =>
      <button className="quiet" key={row.id} onClick={() => downloadOriginal(row)}>
        Скачать оригинал №{row.id} · {new Date(row.time).toLocaleString()} · {Math.ceil(row.file.size / 1024)} КБ
      </button>)}
  </details>;
}
