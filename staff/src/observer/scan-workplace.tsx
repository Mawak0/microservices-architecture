import { useEffect, useRef, useState } from 'react';
import { type Workstation } from '../app';
import { message } from '../messages';
import { filterUrl, useQuery } from '../query';
import type { Page } from '../types';
import { frame, readScan, type Scan } from './camera';

export interface Retake {
  id: string; checkId: string; receiptId: string; blankId: string; teamId: string; taskNumber: string;
  requiresApproval: boolean; approved: boolean; imageVersion: number;
}
interface Blank {
  blankId: string; teamId: string; taskNumber: string; modifier?: { kind: string; value: number };
}
export function ScanWorkplace(ctx: Workstation) {
  const { api, actor, game, queue, drafts, online, setDirty } = ctx;
  const [retakeOffset, setRetakeOffset] = useState(0);
  const retakes = useQuery(signal => api.read<Page<Retake>>('review', filterUrl('/retakes', { gameId: game.id, offset: retakeOffset, limit: 30 }), signal),
    [api, game.id, retakeOffset, online, ctx.jobs]);
  const [retake, pickRetake] = useState<Retake>();
  const [scan, setScan] = useState<Scan>();
  const [draftKey, setDraftKey] = useState<string>();
  const [blank, setBlank] = useState<Blank>();
  const [problem, setProblem] = useState('');
  const [busy, setBusy] = useState(false);
  const [restoring, setRestoring] = useState(true);
  const [camera, setCamera] = useState(false);
  const [devices, setDevices] = useState<MediaDeviceInfo[]>([]);
  const [device, setDevice] = useState('');
  const video = useRef<HTMLVideoElement>(null);
  const stream = useRef<MediaStream>(undefined);
  const active = useRef(true);
  const locked = useRef(false);

  useEffect(() => {
    active.current = true;
    return () => { active.current = false; stream.current?.getTracks().forEach(track => track.stop()); setDirty(false); };
  }, [setDirty]);

  useEffect(() => {
    let closed = false;
    void drafts.loadDraft(actor.id, game.id).then(draft => {
      if (closed) return;
      setScan(draft?.scan);
      setDraftKey(draft?.key);
      setBlank(draft?.blank);
      pickRetake(draft?.retake);
      setDirty(!!draft);
    }).catch(() => { if (!closed) setProblem('Не удалось восстановить сохранённый снимок. Проверьте хранилище браузера.'); })
      .finally(() => { if (!closed) setRestoring(false); });
    return () => { closed = true; };
  }, [drafts, actor.id, game.id, setDirty]);

  async function startCamera() {
    try {
      const feed = await navigator.mediaDevices.getUserMedia({
        video: device ? { deviceId: { exact: device } } : { width: { ideal: 1920 } }, audio: false,
      });
      if (!active.current || !video.current) { feed.getTracks().forEach(track => track.stop()); return; }
      stream.current?.getTracks().forEach(track => track.stop());
      stream.current = feed;
      video.current.srcObject = feed;
      setCamera(true);
      setDevices((await navigator.mediaDevices.enumerateDevices()).filter(item => item.kind === 'videoinput'));
    } catch {
      setProblem('Камера недоступна. Проверьте разрешение или загрузите фотографию.');
    }
  }

  async function inspect(source: () => Promise<Blob>) {
    if (locked.current || restoring || scan) return;
    locked.current = true;
    setBusy(true);
    setScan(undefined);
    setBlank(undefined);
    setProblem('');
    try {
      const latest = await readScan(await source());
      const alreadyQueued = ctx.jobs.some(job => job.state !== 'conflict' &&
        (job.body as { qrToken?: string; retakeId?: string } | undefined)?.qrToken === latest.qrToken &&
        (job.body as { retakeId?: string }).retakeId === retake?.id);
      if (alreadyQueued) { setProblem('Этот бланк уже находится в очереди отправки.'); return; }
      const key = crypto.randomUUID();
      await drafts.saveDraft(actor.id, game.id, { key, scan: latest, retake });
      if (!active.current) return;
      setScan(latest);
      setDraftKey(key);
      setDirty(true);
      if (online && !retake) {
        try {
          const preview = await api.command<Blank>({ service: 'intake', path: '/receipts/preview', body: { gameId: game.id, qrToken: latest.qrToken } });
          if (!active.current) return;
          await drafts.saveDraft(actor.id, game.id, { key, scan: latest, blank: preview });
          if (active.current) setBlank(preview);
        } catch (error) {
          if (error && typeof error === 'object' && 'status' in error && Number(error.status) < 500) setProblem(message(error));
        }
      }
    } catch (error) {
      setProblem(message(error));
      setScan(undefined);
      setDirty(false);
    } finally { setBusy(false); locked.current = false; }
  }

  async function send() {
    if (!scan || !draftKey || locked.current) return;
    locked.current = true;
    setBusy(true);
    try {
      const { qrToken, imageBase64, imageMediaType } = scan;
      const upload = { qrToken, imageBase64, imageMediaType, legibilityConfirmed: true };
      await queue.enqueue(game.id, retake ? 'Пересъёмка · задача ' + retake.taskNumber : 'Бланк ' + (blank?.taskNumber ?? ''),
        { service: 'intake', key: draftKey, path: retake ? '/receipts/' + encodeURIComponent(retake.receiptId) + '/retakes' : '/receipts',
          body: retake ? { ...upload, retakeId: retake.id, checkId: retake.checkId } : { ...upload, gameId: game.id } }, true);
      setScan(undefined);
      setDraftKey(undefined);
      setBlank(undefined);
      pickRetake(undefined);
      setDirty(false);
      if (online) void queue.flush().catch(error => setProblem(message(error)));
    } catch { setProblem('Не удалось сохранить снимок на устройстве. Проверьте свободное место.'); }
    finally { setBusy(false); locked.current = false; }
  }

  async function discard() {
    if (busy || !window.confirm('Удалить сохранённый снимок и снять заново?')) return;
    setBusy(true);
    try {
      await drafts.clearDraft(actor.id, game.id);
      setScan(undefined); setDraftKey(undefined); setBlank(undefined); setDirty(false);
    } catch { setProblem('Не удалось удалить снимок. Попробуйте ещё раз.'); }
    finally { setBusy(false); }
  }

  return <section className="panel stack">
    <h2>Сканирование бланков</h2>
    <div className="row">
      {devices.length > 1 && <label>Камера<select value={device} onChange={e => setDevice(e.target.value)}>
        <option value="">По умолчанию</option>
        {devices.map(d => <option key={d.deviceId} value={d.deviceId}>{d.label || 'Камера'}</option>)}
      </select></label>}
      <button className="quiet" onClick={() => void startCamera()}>{camera ? 'Переключить камеру' : 'Включить камеру'}</button>
      <label>Загрузить фото<input type="file" accept="image/png,image/jpeg" disabled={busy || restoring || !!scan} onChange={e => {
        const file = e.target.files?.[0];
        e.target.value = '';
        if (file) void inspect(async () => file);
      }}/></label>
    </div>
    <video ref={video} className="scanner-preview" hidden={!camera} autoPlay muted playsInline/>
    {camera && <button onClick={() => void inspect(() => frame(video.current!))} disabled={busy || restoring || !!scan}>Снять бланк</button>}
    {restoring && <p role="status">Восстановление снимка…</p>}
    <label>Пересъёмка<select value={retake?.id ?? ''} disabled={busy || restoring || !!scan}
      onChange={e => pickRetake(retakes.data?.items.find(item => item.id === e.target.value))}>
      <option value="">Первичная сдача</option>
      {retake && !retakes.data?.items.some(item => item.id === retake.id) && <option value={retake.id}>
        {game.teams.find(team => team.id === retake.teamId)?.name ?? retake.teamId} · {retake.taskNumber} · сохранённый снимок
      </option>}
      {(retakes.data?.items ?? []).map(item => <option key={item.id} value={item.id} disabled={item.requiresApproval && !item.approved}>
        {game.teams.find(t => t.id === item.teamId)?.name ?? item.teamId} · {item.taskNumber}
        {item.requiresApproval && !item.approved ? ' · ждёт разрешения' : ''}
      </option>)}
    </select></label>
    <div className="row">
      <button className="quiet" disabled={busy || !!scan} onClick={retakes.reload}>Обновить пересъёмки</button>
      {retakeOffset > 0 && <button className="quiet" disabled={busy || !!scan} onClick={() => { pickRetake(undefined); setRetakeOffset(retakeOffset - 30); }}>Предыдущие пересъёмки</button>}
      {retakes.data?.nextOffset != null && <button className="quiet" disabled={busy || !!scan} onClick={() => { pickRetake(undefined); setRetakeOffset(retakes.data!.nextOffset!); }}>Следующие пересъёмки</button>}
    </div>
    {retakes.error != null && <p role="status">Список пересъёмок недоступен.</p>}
    {problem && <p role="alert">{problem}</p>}
    {scan && <div className="stack">
      <p role="status">Снимок сохранён на устройстве до подтверждения отправки.</p>
      <img className="scanner-preview" src={scan.url} alt="Снимок для отправки"/>
      <p>{blank || retake
        ? (game.teams.find(t => t.id === (blank ?? retake)?.teamId)?.name ?? (blank ?? retake)?.teamId) + ' · задача ' + (blank ?? retake)?.taskNumber
        : 'QR прочитан. Данные бланка проверит сервер.'}
        {blank?.modifier && ' · ' + (blank.modifier.kind === 'add' ? '+' : '×') + blank.modifier.value}
      </p>
      <div className="row">
        <button disabled={busy} onClick={() => void send()}>Снимок чёткий — отправить</button>
        <button className="quiet" disabled={busy} onClick={() => void discard()}>Снять заново</button>
      </div>
    </div>}
  </section>;
}
