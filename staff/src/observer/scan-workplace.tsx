import { Icon, useKeepAwake, usePreference } from '../workspace';
import { useAutomatic } from './automatic';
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
  const [compression, keepSize] = usePreference(ctx.actor.id, 'original');
  const [automatic, setAuto] = usePreference(ctx.actor.id, 'auto');
  const [feedback, vibrate] = usePreference(ctx.actor.id, 'vibrate', 'yes');
  const uncompressed = compression === 'yes';
  const [archiveRevision, refreshArchive] = useState(0);
  const [archiveError, warn] = useState(false);
  function remember(file: Blob) {
    void originals(ctx.actor.id, game.id, file).then(() => {
      refreshArchive(value => value + 1);
      warn(false);
    }, () => warn(true));
  }
  const [problem, setProblem] = useState('');
  const [busy, setBusy] = useState(false);
  const [camera, setCamera] = useState(false);
  const [cameraStarting, setCameraStarting] = useState(false);
  const [devices, setDevices] = useState<MediaDeviceInfo[]>([]);
  const [device, setDevice] = usePreference(ctx.actor.id, 'camera');
  const video = useRef<HTMLVideoElement>(null);
  const stream = useRef<MediaStream>(undefined);
  const active = useRef(true);
  const locked = useRef(false);
  const cameraLocked = useRef(false);

  useEffect(() => {
    active.current = true;
    if (typeof navigator.mediaDevices?.getUserMedia === 'function') void startCamera();
    return () => {
      active.current = false;
      stream.current?.getTracks().forEach(track => track.stop());
      stream.current = undefined;
    };
  }, []);

  async function startCamera(wanted = device) {
    if (cameraLocked.current) return;
    cameraLocked.current = true;
    setCameraStarting(true);
    setProblem('');
    try {
      const feed = await navigator.mediaDevices.getUserMedia({
        video: { width: { ideal: 1920 }, ...(wanted ? { deviceId: { ideal: wanted } } : { facingMode: { ideal: 'environment' } }) },
        audio: false,
      });
      if (!active.current || !video.current) { feed.getTracks().forEach(track => track.stop()); return; }
      stream.current?.getTracks().forEach(track => track.stop());
      stream.current = feed;
      video.current.srcObject = feed;
      setCamera(true);
      const actual = feed.getVideoTracks?.()[0]?.getSettings?.().deviceId;
      if (actual) setDevice(actual);
      const available = await navigator.mediaDevices.enumerateDevices?.() ?? [];
      if (active.current) setDevices(available.filter(item => item.kind === 'videoinput'));
    } catch {
      if (active.current) setProblem('Камера недоступна. Проверьте разрешение или загрузите фотографию.');
    } finally {
      cameraLocked.current = false;
      if (active.current) setCameraStarting(false);
    }
  }

  async function inspect(source: () => Promise<Blob>, detected?: string) {
    if (locked.current || restoring || storageError || draft) return;
    locked.current = true;
    capture.beginCapture();
    setBusy(true);
    setProblem('');
    try {
      const original = await source();
      const latest = await readScan(original, undefined, !uncompressed);
      if (detected && latest.qrToken !== detected) {
        if (active.current) setProblem('Бланк сменился. Проверьте кадр и снимите ещё раз.');
        return;
      }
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

  const canSend = !!draft && (!game.submissionClosed || !!retake) && !restoring && !storageError && !unsaved && validation !== 'checking' && validation !== 'rejected';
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
      if (feedback === 'yes') {
        try { navigator.vibrate?.(45); } catch { /* Optional device feedback. */ }
      }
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

  const captureDisabled = busy || restoring || storageError || !!draft || (!!game.submissionClosed && !selectedRetake);
  const blank = draft?.blank;
  useKeepAwake(camera && !draft && !storageError);
  useAutomatic(video.current, automatic === 'yes' && camera && !captureDisabled && !selectedRetake, draft?.scan.qrToken, token => {
    if (video.current) void inspect(() => frame(video.current!), token);
  });
  const submitted = ctx.jobs.filter(job => job.service === 'intake');
  const latest = submitted.at(-1);
  const accepted = submitted.filter(job => job.state === 'done' && !job.path.endsWith('/retakes')).length;
  const state = latest?.state === 'conflict'
    ? (latest.error === 'BLANK_ALREADY_ACCEPTED' ? 'Уже сдавался' : 'Требуется действие')
    : latest?.state === 'accepted' ? 'Обрабатывается' : latest?.state === 'queued' ? 'Ожидает отправки'
    : latest?.state === 'done' ? (latest.path.endsWith('/retakes') ? 'Снимок обновлён' : 'Бланк принят') : '';
  return <section className="scanner">
    <div className="scan-tools row">
      <h2 className="sr">Сканирование бланков</h2>
      <span role="status" className={!draft && latest?.state === 'conflict' ? 'attention' : 'scan-state'}>
        {(draft || state) && <Icon name={draft ? 'pic' : latest?.state === 'done' ? 'check' : latest?.state === 'conflict' ? 'x' : 'cloud'}/>}
        {draft ? 'Черновик' : state} {accepted > 0 && '· Принято ' + accepted}
      </span>
      <details className="pop"><summary aria-live="polite">Пересъёмки {retakes.data?.items.length || ''}{retakes.data?.nextOffset != null && '+'}<Icon name="down"/></summary>
        <div className="flyout stack">
          <label>Пересъёмка<select value={retake?.id ?? ''} disabled={busy || restoring || storageError || !!draft}
            onChange={e => { pickRetake(retakes.data?.items.find(item => item.id === e.target.value)); e.currentTarget.closest('details')?.removeAttribute('open'); setProblem(''); }}>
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
            <button className="quiet" disabled={busy || restoring || unsaved} onClick={() => { retakes.reload(); if (draft) capture.refresh(); }}>Обновить пересъёмки</button>
            {retakeOffset > 0 && <button className="quiet" disabled={busy || !!draft} onClick={() => { pickRetake(undefined); setRetakeOffset(retakeOffset - 30); }}>Предыдущие пересъёмки</button>}
            {retakes.data?.nextOffset != null && <button className="quiet" disabled={busy || !!draft} onClick={() => { pickRetake(undefined); setRetakeOffset(retakes.data!.nextOffset!); }}>Следующие пересъёмки</button>}
          </div>
          {retakes.error != null && <p role="status">Список пересъёмок недоступен.</p>}
        </div>
      </details>
      <details className="pop"><summary>Настройки<Icon name="settings"/></summary>
        <div className="flyout stack">
          <label><input type="checkbox" checked={automatic === 'yes'} onChange={e => setAuto(e.target.checked ? 'yes' : 'no')}/>Автосъёмка по QR</label>
          <label><input type="checkbox" checked={feedback === 'yes'} onChange={e => vibrate(e.target.checked ? 'yes' : 'no')}/>Вибрация при добавлении в очередь</label>
          {capture.saved.length > 0 && <div className="row saved"><label>Сохранённые снимки<select value={unsaved ? '' : draft?.key ?? ''}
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
            <button className="quiet" disabled={busy || restoring || unsaved} onClick={() => void capture.reload()}>Обновить снимки</button>
          </div>}
          <Recent owner={ctx.actor.id} game={game.id} revision={archiveRevision}/>
          {archiveError && <p role="status">Не удалось сохранить отдельную копию оригинала. Снимок для отправки доступен.</p>}
          <label><input type="checkbox" checked={uncompressed} disabled={busy}
            onChange={event => keepSize(event.target.checked ? 'yes' : 'no')}/>Снимать без сжатия</label>
            <div className="row">
            {devices.length > 1 && <label>Камера<select value={device} onChange={e => { setDevice(e.target.value); void startCamera(e.target.value); }}>
              <option value="">По умолчанию</option>
              {devices.map(d => <option key={d.deviceId} value={d.deviceId}>{d.label || 'Камера'}</option>)}
            </select></label>}
            <button className="quiet" disabled={cameraStarting} onClick={() => void startCamera()}>{camera ? 'Переключить камеру' : 'Включить камеру'}</button>
          </div>
        </div>
      </details>
    </div>
    {game.submissionClosed && !retake && <div className="notice">Приём закрыт</div>}
    {retake && <div className="notice">Пересъёмка · задача {retake.taskNumber}</div>}
    {problem && <p role="alert">{problem}</p>}
    {!draft && latest?.state === 'conflict' && latest.error && <p role="alert">{message(latest.error)} Откройте очередь отправки.</p>}
    {busy && !draft && !restoring && <p role="status">Сохраняем снимок. Дождитесь окончания записи…</p>}
    {restoring && <p role="status">Восстановление снимка…</p>}
    {storageError && <div>
      <p role="alert">Не удалось проверить локальное хранилище. Сохранённый снимок не заменяется.</p>
      <button className="quiet" disabled={restoring || busy} onClick={() => void capture.reload()}>Восстановить снимок</button>
    </div>}
    <div className="viewfinder" hidden={!!draft}>
      <video ref={video} hidden={!camera} autoPlay muted playsInline/>
      {camera ? <>
        <div className="guides" aria-hidden="true"><i/><i/><i/><i/></div>
        <div className="shutter-bar">
          {devices.length > 1 && <button className="round" aria-label="Сменить камеру" disabled={cameraStarting || captureDisabled}
            onClick={() => void startCamera(devices[(devices.findIndex(d => d.deviceId === device) + 1) % devices.length].deviceId)}><Icon name="flip"/></button>}
          <button className="shutter" aria-label="Снять бланк" onClick={() => { if (video.current) void inspect(() => frame(video.current!)); }} disabled={captureDisabled}/>
        </div>
      </> : <div className="empty-camera stack">
        <Icon name="camera"/>
        <button disabled={cameraStarting} onClick={() => void startCamera()}>{cameraStarting ? 'Подключаем камеру…' : 'Открыть камеру'}</button>
      </div>}
      <label className="file-picker" title="Загрузить фото"><Icon name="pic"/><span>Загрузить фото</span><input type="file" aria-label="Загрузить фото" accept="image/png,image/jpeg" disabled={captureDisabled} onChange={e => {
        const file = e.target.files?.[0];
        e.target.value = '';
        if (file) void inspect(async () => file);
      }}/></label>

    </div>
    {draft && <div className="split">
      <div className="canvas"><img className="scanner-preview" src={draft.scan.url} alt="Снимок для отправки"/></div>
      <div className="decision stack">
      <h2>Проверка снимка</h2>
      {unsaved ? <div className="stack">
        <p role="alert">Снимок пока не сохранён на устройстве. Не закрывайте страницу; повторите сохранение.</p>
        <button className="quiet" disabled={busy} onClick={() => void retrySave()}>Повторить сохранение снимка</button>
      </div> : <p className="saved-info" role="status">Снимок сохранён на устройстве до подтверждения отправки.</p>}
      <p>{blank || retake
        ? (game.teams.find(t => t.id === (blank ?? retake)?.teamId)?.name ?? (blank ?? retake)?.teamId) + ' · задача ' + (blank ?? retake)?.taskNumber
        : 'QR прочитан.'}
        {blank?.modifier && ' · ' + (blank.modifier.kind === 'add' ? '+' : '×') + blank.modifier.value}
      </p>
      {!unsaved && validation === 'checking' && <p role="status">Проверяем бланк и доступность отправки…</p>}
      {!unsaved && validation === 'unverified' && <p role="status">Проверка сервером пока недоступна. Подтверждённый снимок останется в очереди до проверки.</p>}
      {!unsaved && validation === 'rejected' && <p role="alert">{message(draft.validationError ?? 'RETAKE_CONFLICT')}</p>}
      <div className="stack actions">
        <button disabled={busy || !canSend} onClick={() => void send()}>Снимок чёткий — отправить</button>
        {!unsaved && validation !== 'verified' && validation !== 'checking' && <button className="quiet" disabled={busy || !online || storageError}
          onClick={capture.refresh}>Повторить проверку</button>}
        <button className="quiet" disabled={busy || restoring} onClick={() => void discard()}>Переснять</button>
      </div>
      </div>
    </div>}
  </section>;
}
