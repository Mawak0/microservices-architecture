import { Icon, Sheet } from '../icons';
import { Exceptions } from './manual';
import { Lookup } from './lookup';
import { originals } from './originals';
import { Recent } from './recent';
import { useEffect, useRef, useState } from 'react';
import { ApiError } from '../api';
import type { Workstation } from '../app';
import { message } from '../messages';
import { filterUrl, useQuery } from '../query';
import type { Page } from '../types';
import { frame, readScan } from './camera';
import { useCaptureDraft } from './capture-draft';

export interface Retake {
  id: string; checkId: string; receiptId: string; blankId: string; teamId: string; taskNumber: string;
  requiresApproval: boolean; approved: boolean; imageVersion: number;
}
export function ScanWorkplace(ctx: Workstation) {
  const { game, queue, online, api } = ctx;
  const capture = useCaptureDraft(ctx);
  const { draft, restoring, storageError, unsaved, validation } = capture;
  const [retakeOffset, setRetakeOffset] = useState(0);
  const retakes = useQuery(signal => api.read<Page<Retake>>('review', filterUrl('/retakes', { gameId: game.id, offset: retakeOffset, limit: 30 }), signal),
    [api, game.id, retakeOffset, online, ctx.jobs], 10_000);
  const [selectedRetake, pickRetake] = useState<Retake>();
  const retake = draft ? draft.retake : selectedRetake;
  const [uncompressed, keepSize] = useState(false);
  const [archiveRevision, refreshArchive] = useState(0);
  const [archiveError, warn] = useState(false);
  function remember(file: Blob) {
    void originals(ctx.actor.id, game.id, file).then(() => {
      refreshArchive(value => value + 1);
      warn(false);
    }, () => warn(true));
  }
  const [sentKey, setSentKey] = useState('');
  const sent = ctx.jobs.find(job => job.key === sentKey);
  const [problem, setProblem] = useState('');
  const [busy, setBusy] = useState(false);
  const [camera, setCamera] = useState(false);
  const [cameraStarting, setCameraStarting] = useState(false);
  const [devices, setDevices] = useState<MediaDeviceInfo[]>([]);
  const [device, setDevice] = useState('');
  const video = useRef<HTMLVideoElement>(null);
  const stream = useRef<MediaStream>(undefined);
  const active = useRef(true);
  const locked = useRef(false);
  const cameraLocked = useRef(false);

  useEffect(() => {
    active.current = true;
    return () => {
      active.current = false;
      stream.current?.getTracks().forEach(track => track.stop());
      stream.current = undefined;
    };
  }, []);

  function stopCamera() {
    stream.current?.getTracks().forEach(track => track.stop());
    stream.current = undefined;
    if (video.current) video.current.srcObject = null;
    setCamera(false);
  }

  async function startCamera(nextDevice = device) {
    if (cameraLocked.current) return;
    cameraLocked.current = true;
    setCameraStarting(true);
    setProblem('');
    try {
      const feed = await navigator.mediaDevices.getUserMedia({
        video: nextDevice ? { deviceId: { exact: nextDevice } } : { facingMode: { ideal: 'environment' }, width: { ideal: 1920 } }, audio: false,
      });
      if (!active.current || !video.current) { feed.getTracks().forEach(track => track.stop()); return; }
      stream.current?.getTracks().forEach(track => track.stop());
      stream.current = feed;
      video.current.srcObject = feed;
      setDevice(nextDevice);
      setCamera(true);
      const available = await navigator.mediaDevices.enumerateDevices();
      if (active.current) setDevices(available.filter(item => item.kind === 'videoinput'));
    } catch {
      if (active.current) setProblem('Камера недоступна. Проверьте разрешение или загрузите фотографию.');
    } finally {
      cameraLocked.current = false;
      if (active.current) setCameraStarting(false);
    }
  }

  async function inspect(source: () => Promise<Blob>) {
    if (locked.current || restoring || storageError || draft) return;
    locked.current = true;
    setSentKey('');
    capture.beginCapture();
    setBusy(true);
    setProblem('');
    try {
      const original = await source();
      const latest = await readScan(original, undefined, !uncompressed);
      const alreadyQueued = ctx.jobs.some(job => job.state !== 'conflict' &&
        job.service === 'intake' && job.gameId === game.id &&
        (job.body as { qrToken?: string; retakeId?: string } | undefined)?.qrToken === latest.qrToken &&
        (job.body as { retakeId?: string } | undefined)?.retakeId === selectedRetake?.id);
      if (alreadyQueued) {
        if (active.current) setProblem('Этот бланк уже находится в очереди отправки.');
        return;
      }
      // Commit the final photo before requesting its online preview; even leaving this tab or game
      // while the request is in flight cannot lose the already staged capture.
      if (await capture.create({ key: crypto.randomUUID(), scan: latest, retake: selectedRetake }))
        remember(original);
    } catch (error) { if (active.current) setProblem(message(error)); }
    finally {
      capture.finishCapture();
      locked.current = false;
      if (active.current) setBusy(false);
    }
  }

  async function retrySave() {
    if (!unsaved || locked.current) return;
    locked.current = true;
    setBusy(true);
    try { await capture.retrySave(); }
    finally { locked.current = false; if (active.current) setBusy(false); }
  }

  const canSend = !!draft && !restoring && !storageError && !unsaved && validation !== 'checking' && validation !== 'rejected';
  async function send() {
    if (!draft || !canSend || locked.current) return;
    locked.current = true;
    setBusy(true);
    setProblem('');
    try {
      const { qrToken, imageBase64, imageMediaType } = draft.scan;
      const upload = { qrToken, imageBase64, imageMediaType, legibilityConfirmed: true };
      const request = draft.retake;
      await queue.enqueue(game.id, request ? 'Пересъёмка · задача ' + request.taskNumber : 'Бланк ' + (draft.blank?.taskNumber ?? ''),
        { service: 'intake', key: draft.key,
          path: request ? '/receipts/' + encodeURIComponent(request.receiptId) + '/retakes' : '/receipts',
          body: request ? { ...upload, retakeId: request.id, checkId: request.checkId } : { ...upload, gameId: game.id } }, true);
      if (active.current) setSentKey(draft.key);
      await capture.forget(draft.key);
      if (active.current) pickRetake(undefined);
      if (online) void queue.flush().catch(error => { if (active.current) setProblem(message(error)); });
    } catch (error) {
      if (error instanceof ApiError && error.code === 'STALE_DRAFT') {
        if (active.current) { setProblem(message(error)); await capture.reload(); }
      } else if (active.current) setProblem('Не удалось поместить снимок в очередь. Сохранённый снимок не удалён.');
    } finally { locked.current = false; if (active.current) setBusy(false); }
  }

  async function discard() {
    if (!draft || locked.current || !window.confirm('Удалить сохранённый снимок и снять заново?')) return;
    locked.current = true;
    setBusy(true);
    try {
      // A persisted draft belongs to the captured account, not to whichever
      // account happens to be logged in now. Without confirmation keep the photo.
      if (!unsaved && ctx.verifyIdentity && !await ctx.verifyIdentity()) {
        if (active.current) setProblem('Не удалось подтвердить учётную запись. Снимок не удалён.');
        return;
      }
      const deleted = await capture.discard(draft.key);
      if (active.current) {
        if (deleted) pickRetake(draft.retake);
        setProblem(deleted ? '' : message('STALE_DRAFT'));
      }
    } catch { if (active.current) setProblem('Не удалось удалить снимок. Попробуйте ещё раз.'); }
    finally { locked.current = false; if (active.current) setBusy(false); }
  }

  const captureDisabled = busy || restoring || storageError || !!draft;
  const blank = draft?.blank;
  const [tool, setTool] = useState('');
  const [journalOpened, setJournalOpened] = useState(false);
  const recent = <Recent owner={ctx.actor.id} game={game.id} revision={archiveRevision}/>;
  const refreshDrafts = <button className="quiet" disabled={busy || restoring || unsaved} onClick={() => void capture.reload()}>Обновить снимки</button>;
  const tools = [
    { id: 'journal', title: 'Журнал приёма' },
    { id: 'qr', title: 'Помощь с QR' },
    { id: 'settings', title: 'Настройки' },
  ];

  return <section className="panel scanner">
    <div className={'capture stack' + (camera || draft ? ' active' : '')}>
      {!camera && !draft && <Sheet/>}
      <h1>Приём бланков</h1>
      {capture.saved.length > 0 && (
        <div className="row">
          <label>Сохранённые снимки<select value={unsaved ? '' : draft?.key ?? ''}
            disabled={busy || restoring || storageError || unsaved} onChange={e => {
              capture.select(e.target.value);
              pickRetake(undefined);
              setProblem('');
            }}>
            <option value="">Новый снимок</option>
            {capture.saved.map((item, index) => {
              const binding = item.blank ?? item.retake;
              const team = binding && (game.teams.find(t => t.id === binding.teamId)?.name ?? binding.teamId);
              return <option key={item.key} value={item.key}>Снимок {index + 1}{binding && ' · ' + team + ', № ' + binding.taskNumber}</option>;
            })}
          </select></label>
          {refreshDrafts}
        </div>
      )}
      {(retake || !!retakes.data?.items.length || retakeOffset > 0 || retakes.data?.nextOffset != null) && <div className="row">
        <label>Пересъёмка<select value={retake?.id ?? ''} disabled={captureDisabled}
          onChange={e => { pickRetake(retakes.data?.items.find(item => item.id === e.target.value)); setProblem(''); }}>
          <option value="">Первичная сдача</option>
          {retake && !retakes.data?.items.some(item => item.id === retake.id) && <option value={retake.id}>
            {game.teams.find(team => team.id === retake.teamId)?.name ?? retake.teamId} · {retake.taskNumber} · сохранённый выбор
          </option>}
          {(retakes.data?.items ?? []).map(item => <option key={item.id} value={item.id} disabled={item.requiresApproval && !item.approved}>
            {game.teams.find(t => t.id === item.teamId)?.name ?? item.teamId} · {item.taskNumber}
            {item.requiresApproval && !item.approved ? ' · ждёт разрешения' : ''}
          </option>)}
        </select></label>
        <div className="row">
          {retakeOffset > 0 && <button className="quiet" disabled={busy || !!draft} onClick={() => { pickRetake(undefined); setRetakeOffset(retakeOffset - 30); }}>Предыдущие пересъёмки</button>}
          {retakes.data?.nextOffset != null && <button className="quiet" disabled={busy || !!draft} onClick={() => { pickRetake(undefined); setRetakeOffset(retakes.data!.nextOffset!); }}>Следующие пересъёмки</button>}
        </div>
      </div>}
      {retakes.error != null && <p role="status">Список пересъёмок недоступен.</p>}
      <video ref={video} className="scanner-preview" hidden={!camera || !!draft} autoPlay muted playsInline/>
      {!draft && <>
        {sent ? <p role={sent.state === 'conflict' ? 'alert' : 'status'} className={sent.state === 'done' ? 'success' : ''}>
          {sent.label} · {sent.state === 'done' ? 'Принято' : sent.state === 'conflict' ? message(sent.error)
            : sent.state === 'accepted' ? 'В обработке' : 'В очереди на отправку'}
        </p> : <p>Снимите QR-код и ответ вместе.</p>}
        <div className="row capture-actions">
          {camera
            ? <button onClick={() => { if (video.current) void inspect(() => frame(video.current!)); }} disabled={captureDisabled || cameraStarting}><Icon name="observer"/>Снять бланк</button>
            : <button disabled={cameraStarting || busy} onClick={() => void startCamera()}><Icon name="observer"/>{cameraStarting ? 'Включаем…' : 'Включить камеру'}</button>}
          <label className="upload quiet"><Icon name="upload"/>Загрузить фото<input type="file" accept="image/png,image/jpeg" disabled={captureDisabled} onChange={e => {
            const file = e.target.files?.[0];
            e.target.value = '';
            if (file) void inspect(async () => file);
          }}/></label>
        </div>
      </>}
      {camera && <button className="plain" disabled={cameraStarting || busy} onClick={stopCamera}><Icon name="stop"/>Выключить камеру</button>}
      {busy && !draft && !restoring && <p role="status">Сохраняем снимок…</p>}
      {restoring && <p role="status">Восстановление снимка…</p>}
      {storageError && <div>
        <p role="alert">Не удалось проверить локальное хранилище. Сохранённый снимок не заменяется.</p>
        <button className="quiet" disabled={restoring || busy} onClick={() => void capture.reload()}>Восстановить снимок</button>
      </div>}
      {problem && <p role="alert">{problem}</p>}
      {draft && <div className="stack draft">
        {unsaved ? <div className="stack">
          <p role="alert">Снимок пока не сохранён на устройстве. Не закрывайте страницу и повторите сохранение.</p>
          <button className="quiet" disabled={busy} onClick={() => void retrySave()}>Повторить сохранение снимка</button>
        </div> : <p role="status">Снимок сохранён на устройстве до подтверждения отправки.</p>}
        {draft.scan.sourceBytes && draft.scan.sentBytes && <small>
          {Math.ceil(draft.scan.sourceBytes / 1024)} КБ → {Math.ceil(draft.scan.sentBytes / 1024)} КБ · Проверьте читаемость ответа
        </small>}
        <img className="scanner-preview" src={draft.scan.url} alt="Снимок для отправки"/>
        <p>{blank || retake
          ? (game.teams.find(t => t.id === (blank ?? retake)?.teamId)?.name ?? (blank ?? retake)?.teamId) + ' · задача ' + (blank ?? retake)?.taskNumber
          : 'QR прочитан.'}
          {blank?.modifier && ' · ' + (blank.modifier.kind === 'add' ? '+' : '×') + blank.modifier.value}
        </p>
        {!unsaved && validation === 'checking' && <p role="status">Проверяем бланк и доступность отправки…</p>}
        {!unsaved && validation === 'unverified' && <p role="status">Проверка сервером пока недоступна. Подтверждённый снимок останется в очереди до проверки.</p>}
        {!unsaved && validation === 'rejected' && <p role="alert">{message(draft.validationError ?? 'RETAKE_CONFLICT')}</p>}
        <div className="row">
          <button disabled={busy || !canSend} onClick={() => void send()}>Снимок чёткий — отправить</button>
          {!unsaved && validation !== 'verified' && <button className="quiet" disabled={busy || !online || validation === 'checking' || storageError}
            onClick={capture.refresh}>Повторить проверку</button>}
          <button className="quiet" disabled={busy || restoring} onClick={() => void discard()}>Снять заново</button>
        </div>
      </div>}

      {archiveError && <p role="status">Копию оригинала сохранить не удалось. Снимок для отправки доступен.</p>}
      {draft && recent}
    </div>
    <div className="tools">
      {tools.map(({ id, title }) => <button key={id} className="plain" aria-expanded={tool === id}
        aria-controls={'tool-' + id} onClick={() => {
          if (id === 'journal') setJournalOpened(true);
          setTool(tool === id ? '' : id);
        }}><Icon name={id}/>{title}</button>)}
    </div>
    <div id="tool-journal" hidden={tool !== 'journal'}>{journalOpened && <Lookup {...ctx}/>}</div>
    <div id="tool-qr" hidden={tool !== 'qr'}><Exceptions {...ctx}/></div>
    <div id="tool-settings" className="panel stack" hidden={tool !== 'settings'}>
      {camera && devices.length > 1 && <label>Камера<select disabled={busy || cameraStarting} value={device}
        onChange={e => void startCamera(e.target.value)}>
        <option value="">По умолчанию</option>
        {devices.map((d, i) => <option key={d.deviceId} value={d.deviceId}>{d.label || 'Камера ' + (i + 1)}</option>)}
      </select></label>}
      <label><input type="checkbox" checked={uncompressed} disabled={busy}
        onChange={event => keepSize(event.target.checked)}/>Снимать без сжатия</label>
      <div className="row">
        {!capture.saved.length && refreshDrafts}
        <button className="quiet" disabled={busy || restoring || unsaved} onClick={() => { retakes.reload(); if (draft) capture.refresh(); }}>Обновить пересъёмки</button>
      </div>
      {!draft && recent}
    </div>
  </section>;
}
