import { useEffect, useState } from 'react';
import type { Workstation } from '../app';
import { message } from '../messages';
import { filterUrl, useScopedQuery } from '../query';
import type { Page } from '../types';
import { Subjects } from './lookup';
import { dataUrl, readScan } from './camera';

interface Blank { id: string; number: number }
interface ScanStatus { blankId: string; teamId: string; taskNumber: string; status: 'accepted' | 'processing' | 'unregistered' }
const labels = { accepted: 'Бланк уже принят', processing: 'Идёт обработка',
  unregistered: 'Регистрация пока не найдена. Если снимок недавно отправлен, повторите проверку позже.' };

export function Exceptions({ game, api, online, jobs, queue, setDirty }: Workstation) {
  const [team, setTeam] = useState('');
  const [task, setTask] = useState('');
  const [blank, choose] = useState('');
  const [photo, attach] = useState('');
  useEffect(() => {
    setDirty(!!photo);
    return () => setDirty(false);
  }, [photo, setDirty]);
  const [confirmed, confirm] = useState(false);
  const [offset, page] = useState(0);
  const [busy, lock] = useState(false);
  const [notice, tell] = useState('');
  const [status, report] = useState('');
  const path = filterUrl('/blanks', { gameId: game.id, teamId: team, taskId: task, offset, limit: 25 });
  const list = useScopedQuery(path, signal => team && task ? api.read<Page<Blank>>('materials', path, signal) :
    Promise.resolve({ items: [], nextOffset: null }), [api, jobs, online]);
  function reset() { choose(''); confirm(false); tell(''); }
  async function inspect(file: File) {
    lock(true); report('');
    try {
      const { qrToken } = await readScan(file, undefined, false);
      const result = await api.command<ScanStatus>({ service: 'intake', path: '/receipts/status',
        body: { gameId: game.id, qrToken } });
      const name = game.teams.find(t => t.id === result.teamId)?.name ?? result.teamId;
      report(name + ' · задача ' + result.taskNumber + ' · ' + result.blankId + ' · ' + labels[result.status]);
    } catch (e) { report(message(e)); } finally { lock(false); }
  }
  async function upload(file: File) {
    lock(true); attach(''); tell(''); confirm(false);
    try {
      if (!['image/jpeg', 'image/png'].includes(file.type) || !file.size || file.size > 15 * 1024 * 1024)
        tell('Выберите PNG или JPEG размером до 15 МБ.');
      else attach(await dataUrl(file));
    } catch (e) { tell(message(e)); } finally { lock(false); }
  }
  async function save() {
    lock(true);
    try {
      await queue.enqueue(game.id, 'Ручной приём · ' + blank, { service: 'intake', path: '/receipts/manual',
        body: { gameId: game.id, teamId: team, taskId: task, blankId: blank, legibilityConfirmed: confirmed,
          imageBase64: photo.split(',')[1], imageMediaType: photo.slice(5, photo.indexOf(';')) } });
      attach(''); reset(); tell('Снимок в очереди. Проверьте результат отправки в операциях.');
      if (online) await queue.flush();
    } catch (e) { tell(message(e)); } finally { lock(false); }
  }
  return <section className="panel stack">
    <details><summary>Проверить сдачу по копии</summary>
      <label>Фото QR запасного экземпляра<input type="file" accept="image/png,image/jpeg" disabled={busy || !online}
        onChange={e => { const f = e.target.files?.[0]; e.target.value = ''; if (f) void inspect(f); }}/></label>
      {status && <p role="status">{status}</p>}
    </details>
    <details><summary>Повреждён QR · ручной приём</summary>
      <p>Сверьте номер бланка с оригиналом. Если номер нельзя установить, обратитесь к организатору.</p>
      <Subjects game={game} team={team} task={task} disabled={busy}
        setTeam={v => { reset(); setTeam(v); page(0); }} setTask={v => { reset(); setTask(v); page(0); }}/>
      {list.error != null && <p role="alert">Список бланков недоступен.</p>}
      <label>Выпущенный бланк<select disabled={busy || !team || !task} value={blank} onChange={e => { reset(); choose(e.target.value); }}>
        <option value="">Выберите номер</option>
        {list.data?.items.map(b => <option key={b.id} value={b.id}>№ {b.number} · {b.id}</option>)}
      </select></label>
      {offset > 0 && <button disabled={busy} onClick={() => { reset(); page(offset - 25); }}>Назад</button>}
      {list.data?.nextOffset != null && <button disabled={busy} onClick={() => { reset(); page(list.data!.nextOffset!); }}>Дальше</button>}
      <label>Фотография ответа<input type="file" accept="image/png,image/jpeg" disabled={busy}
        onChange={e => { const f = e.target.files?.[0]; e.target.value = ''; if (f) void upload(f); }}/></label>
      {photo && <img className="scanner-preview" src={photo} alt="Снимок для ручного приёма"/>}
      <label><input type="checkbox" checked={confirmed} disabled={busy || !photo || !blank}
        onChange={e => confirm(e.target.checked)}/>Номер, команда и задача совпадают, ответ читается</label>
      <button disabled={busy || !confirmed || !photo || !list.data?.items.some(b => b.id === blank)}
        onClick={() => void save()}>Подтвердить ручную сдачу</button>
      {notice && <p role="status">{notice}</p>}
    </details>
  </section>;
}
