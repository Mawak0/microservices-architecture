import { useEffect, useRef, useState } from 'react';
import type { Command } from '../api';
import type { Workstation } from '../app';
import { message } from '../messages';
import { filterUrl, useQuery, useScopedQuery } from '../query';
import type { Job } from '../queue';
import type { Page } from '../types';
import { Subjects } from '../observer/lookup';
import type { Retake } from '../observer/scan-workplace';
import { Statistics } from './statistics';
import { Rechecks } from './rechecks';
import { Photo } from './photo';
import { pending, retakeCheckId, retakeJobs, RetakeConflicts } from './retake-request';
import { opposite, verdictText, type Check } from './work';

interface Quota { remaining: number; limit: number }
interface Counts { answers: number; appeals: number }

export function Administration({ game, api, online, queue, jobs }: Workstation) {
  const [team, setTeam] = useState('');
  const [task, setTask] = useState('');
  const [statisticsOpen, showStatistics] = useState(false);
  const decision = useRef<HTMLElement>(null);
  const [checkId, setCheckId] = useState('');
  const [offset, setOffset] = useState(0);
  const [retakeOffset, setRetakeOffset] = useState(0);
  const [reason, setReason] = useState('');
  const [limit, setLimit] = useState('');
  const [problem, setProblem] = useState('');
  const [inspectedVersion, setVersion] = useState<number>();
  const [working, setWorking] = useState(false);
  const [selection, setSelection] = useState(0);
  const selectionRef = useRef(0);
  const sending = useRef(false);
  const [localRetakes, setLocalRetakes] = useState<Job[]>([]);
  const [reconciled, setReconciled] = useState(0);
  const retakeActions = retakeJobs(jobs, game.id);
  const jobStamp = (items: Job[]) => JSON.stringify(items.map(job => [job.key, job.state, job.error]));
  const retakeScope = JSON.stringify([game.id, retakeOffset, reconciled, jobStamp(retakeActions)]);
  const selectedScope = JSON.stringify([game.id, checkId, selection, reconciled,
    jobStamp(retakeActions.filter(job => retakeCheckId(job.path) === checkId))]);
  const key = { gameId: game.id };
  const path = filterUrl('/checks/search', { ...key, teamId: team, taskId: task, limit: 20, offset });
  const checks = useScopedQuery(path, signal => api.read<Page<Check>>('review', path, signal), [api, jobs, online]);
  const retakes = useQuery(async signal => ({
    scope: retakeScope,
    page: await api.read<Page<Retake>>('review', filterUrl('/retakes', { ...key, offset: retakeOffset, limit: 30 }), signal),
  }), [api, retakeScope, online, jobs], 10_000);
  const currentRetakes = retakes.error == null && retakes.data?.scope === retakeScope ? retakes.data.page : undefined;
  const quota = useQuery(signal => api.read<Quota>('review', '/appeal-quotas/' + game.id, signal), [api, game.id, online, jobs]);
  const counts = useQuery(signal => api.read<Counts>('review', filterUrl('/review-queues', key), signal), [api, game.id, online, jobs], 10_000);
  const selected = useQuery(async signal => ({
    scope: selectedScope, check: checkId ? await api.read<Check>('review', '/checks/' + encodeURIComponent(checkId), signal) : undefined,
  }), [api, selectedScope, online, jobs]);
  // A changed job state (including a rejection) must never leave a stale snapshot actionable while reloading.
  const check = selected.error == null && selected.data?.scope === selectedScope && selected.data.check?.id === checkId
    ? selected.data.check : undefined;
  const retakePath = checkId && '/checks/' + encodeURIComponent(checkId) + '/retakes';
  const hasRetake = check && (check.status === 'awaiting-retake' || currentRetakes?.items.some(
    item => item.checkId === check.id && item.imageVersion === check.imageVersion));
  const pendingRetakes = [...retakeActions.filter(pending), ...localRetakes.filter(
    job => !jobs.some(serverJob => serverJob.key === job.key))];
  const retakeQueued = pendingRetakes.some(job => job.path === retakePath);
  const currentVersion = check?.imageVersion ?? 1;
  const version = inspectedVersion != null && inspectedVersion <= currentVersion ? inspectedVersion : currentVersion;
  const photoKey = selectedScope + ':' + version;
  const photo = useQuery(async signal => {
    if (!check) return;
    try {
      const blob = await api.artifact('intake', '/receipts/' + encodeURIComponent(check.receiptId) + '/image/versions/' + version, signal);
      return { key: photoKey, blob };
    } catch {
      // An unavailable current photo is itself a valid reason to request a retake.
      // Correlate the failed load with this exact version, not a previous selection.
      return { key: photoKey };
    }
  }, [api, photoKey, check?.id, check?.imageVersion]);
  const currentPhoto = photo.data?.key === photoKey ? photo.data : undefined;
  const requestAvailable = !!check && version === currentVersion && !!currentPhoto && !hasRetake && !retakeQueued;

  // Bridge the interval before the cabinet sees the written command. A row
  // may already have been processed and removed by another tab; IndexedDB
  // confirms that absence before allowing a fresh read of the case.
  useEffect(() => {
    const unseen = localRetakes.filter(job => !jobs.some(serverJob => serverJob.key === job.key));
    if (unseen.length !== localRetakes.length) {
      setLocalRetakes(unseen);
      return;
    }
    if (!unseen.length || !queue.list) return;
    let closed = false;
    let timer: number;
    async function inspect() {
      try {
        const stored = await queue.list!();
        if (closed) return;
        const terminal = new Set(unseen.filter(job => {
          const current = stored.find(item => item.key === job.key);
          return !current || !pending(current);
        }).map(job => job.key));
        if (terminal.size) {
          setReconciled(value => value + 1);
          setLocalRetakes(previous => previous.filter(job => !terminal.has(job.key)));
          return;
        }
      } catch { /* Preserve the bridge if storage is temporarily unavailable. */ }
      if (!closed) timer = window.setTimeout(() => void inspect(), 500);
    }
    timer = window.setTimeout(() => void inspect(), 500);
    return () => { closed = true; window.clearTimeout(timer); };
  }, [jobs, localRetakes, queue]);

  async function send(label: string, command: Command, text: string) {
    if (sending.current || !window.confirm(text)) return;
    const retakeCheck = retakeCheckId(command.path);
    const selectedAtSubmit = selectionRef.current;
    const reasonAtSubmit = reason;
    sending.current = true;
    setWorking(true);
    setProblem('');
    try {
      const job = await queue.enqueue(game.id, label, command);
      if (retakeCheck) {
        setLocalRetakes(previous => [...previous.filter(item => item.path !== job.path), job]);
        if ((command.path.endsWith('/approve') || command.path.endsWith('/cancel')) && selectionRef.current === selectedAtSubmit)
          setReason(value => value === reasonAtSubmit ? '' : value);
      } else setReason('');
      if (online) void queue.flush().catch(error => setProblem(message(error)));
    } catch (error) { setProblem(message(error)); }
    finally { sending.current = false; setWorking(false); }
  }

  useEffect(() => {
    if (checkId) decision.current?.focus();
  }, [selection, checkId]);

  function openCheck(id: string) {
    setCheckId(id);
    setSelection(++selectionRef.current);
    setVersion(undefined);
    setReason('');
  }

  function canCancel(item: Retake) {
    return !!check && check.id === item.checkId &&
      check.status === 'awaiting-retake' && item.imageVersion === currentVersion &&
      version === currentVersion && !!currentPhoto && !!reason.trim() && !working &&
      !pendingRetakes.some(job => job.path.startsWith('/checks/' + item.checkId + '/retakes/' + item.id + '/'));
  }
  function canApprove(item: Retake) {
    return item.requiresApproval && !item.approved && canCancel(item);
  }

  const teamName = (id: string) => game.teams.find(team => team.id === id)?.name ?? id;
  const showRequests = !!currentRetakes?.items.length || retakeOffset > 0 || retakes.error != null;
  return <div className="stack">
    <h1>Администрирование проверки</h1>
    <div className="panel overview">
      <dl>
        <div><dt>Ответы в очереди</dt><dd>{counts.data?.answers ?? '—'}</dd></div>
        <div><dt>Апелляции</dt><dd>{counts.data?.appeals ?? '—'}</dd></div>
        <div><dt>Остаток квоты</dt><dd>{quota.data?.remaining ?? '—'} <small>из {quota.data?.limit ?? '—'}</small></dd></div>
      </dl>
      {(counts.error != null || quota.error != null) && <p role="status">Не удалось обновить очереди или квоту.</p>}
      <details>
        <summary>Лимит апелляций</summary>
        <form className="row" onSubmit={e => {
          e.preventDefault();
          const value = Number(limit);
          if (!limit || !Number.isSafeInteger(value) || value < 0) return;
          void send('Лимит апелляций', { service: 'review', method: 'PUT', path: '/appeal-quotas/' + game.id, body: { limit: value } },
            'Установить лимит апелляций ' + value + '?');
        }}><label>Новый лимит<input required type="number" min="0" max="2147483647" value={limit}
          placeholder={String(quota.data?.limit ?? '')} onChange={e => setLimit(e.target.value)}/></label>
          <button disabled={working}>Установить</button>
        </form>
      </details>
      <details onToggle={event => showStatistics(event.currentTarget.open)}>
        <summary>Статистика по задачам</summary>
        {statisticsOpen && <Statistics key={game.id} {...{ api, game, online }}/>}

      </details>
      <Rechecks key={game.id} {...{ api, game, online, jobs, queue }}/>
    </div>
    {problem && <p role="alert">{problem}</p>}
    <RetakeConflicts api={api} jobs={retakeActions} online={online} open={openCheck}/>
    <div className={checkId ? 'columns cases' : 'stack'}>
      <section className="panel stack">
        {showRequests && <h2>Запросы пересъёмки</h2>}
        {retakes.error != null && <p role="alert">{message(retakes.error)} <button className="quiet" onClick={retakes.reload}>Обновить список</button></p>}
        <ul className="records">{currentRetakes?.items.map(item => <li key={item.id}>
          <span>{teamName(item.teamId)} · задача {item.taskNumber} · {item.approved ? 'Разрешено' : item.requiresApproval ? 'Ждёт разрешения' : 'Ожидает снимка'}</span>
          <button className="quiet" onClick={() => openCheck(item.checkId)}>Открыть дело</button>
        </li>)}</ul>
        <div className="row">
          {retakeOffset > 0 && <button className="quiet" onClick={() => setRetakeOffset(retakeOffset - 30)}>Предыдущие пересъёмки</button>}
          {currentRetakes?.nextOffset != null && <button className="quiet" onClick={() => setRetakeOffset(currentRetakes.nextOffset!)}>Следующие пересъёмки</button>}
        </div>
        <h2>Дела проверки</h2>
        <div className="row"><Subjects game={game} team={team} task={task}
          setTeam={value => { setTeam(value); setOffset(0); openCheck(''); }} setTask={value => { setTask(value); setOffset(0); openCheck(''); }}/></div>
        {checks.error != null && <p role="alert">{message(checks.error)} <button className="quiet" onClick={checks.reload}>Обновить</button></p>}
        {!checks.error && checks.data?.items.length === 0 && <p>Нет дел по выбранным фильтрам.</p>}
        <ul className="records">{checks.data?.items.map(item => <li key={item.id}>
          <span>{teamName(item.teamId)} · {verdictText(item.verdict)}</span>
          <button className="quiet" aria-pressed={checkId === item.id} onClick={() => openCheck(item.id)}>Открыть задачу {item.taskNumber}</button>
        </li>)}</ul>
        <div className="row">
          {offset > 0 && <button className="quiet" onClick={() => setOffset(offset - 20)}>Назад</button>}
          {checks.data?.nextOffset != null && <button className="quiet" onClick={() => setOffset(checks.data!.nextOffset!)}>Дальше</button>}
        </div>
      </section>
      {checkId && <section ref={decision} tabIndex={-1} className="panel stack decision" aria-label="Решение администратора">
        <div className="row spread">
          <h2>Решение администратора</h2>
          <button className="plain" onClick={() => openCheck('')}>Закрыть</button>
        </div>
        {selected.error != null && <p role="alert">{message(selected.error)}</p>}
        {checkId && !check && selected.error == null && <p role="status">Уточняем состояние выбранного дела…</p>}
        {check && <>
          <strong>{teamName(check.teamId)} · {verdictText(check.verdict)}</strong>
          <p>Задача {check.taskNumber} · ревизия {check.revision}</p>
          <label>Версия снимка<select value={version} onChange={e => setVersion(Number(e.target.value))}>
            {Array.from({ length: check.imageVersion || 1 }, (_, index) => <option key={index} value={index + 1}>{index + 1}</option>)}
          </select></label>
          <Photo key={photoKey} blob={currentPhoto?.blob} title={'Версия ' + version}/>
          <label>Причина<textarea value={reason} onChange={e => setReason(e.target.value)}/></label>
        </>}
        <div className="row">
          {check && <button disabled={!reason.trim() || !check.verdict || working || version !== currentVersion || !currentPhoto?.blob || check.status === 'awaiting-retake'} onClick={() => void send('Административное исправление', {
            service: 'review', path: '/checks/' + check.id + '/corrections',
            body: { revision: check.revision, imageVersion: check.imageVersion, reason: reason.trim(), verdict: opposite(check.verdict) },
          }, 'Исправить вердикт в выбранном деле?')}>Исправить вердикт</button>}
          <button className="quiet" disabled={!requestAvailable || working} onClick={() => {
            if (!check || !retakePath || !requestAvailable) return;
            const teamName = game.teams.find(item => item.id === check.teamId)?.name ?? check.teamId;
            void send('Запрос пересъёмки', { service: 'review', path: retakePath,
              body: { revision: check.revision, imageVersion: check.imageVersion } },
              'Запросить пересъёмку бланка (задача ' + check.taskNumber + ', ' + teamName + ')?');
          }}>Запросить пересъёмку</button>
        </div>
        {retakeQueued && <p role="status">Запрос пересъёмки в очереди отправки.</p>}
        {check && <>
          {hasRetake && <p>Для выбранного бланка уже запрошена пересъёмка.</p>}
          {check && version !== currentVersion && <p>Запросить пересъёмку можно только для текущей версии снимка ({currentVersion}).</p>}
          {currentRetakes?.items.filter(item => item.checkId === check.id).map(item =>
            <div className="row" key={item.id}>
              {item.requiresApproval && !item.approved && <button className="quiet" disabled={!canApprove(item)} onClick={() => {
                if (!canApprove(item)) return;
                void send('Разрешение на пересъёмку', { service: 'review', body: { reason: reason.trim() },
                  path: '/checks/' + item.checkId + '/retakes/' + item.id + '/approve' }, 'Разрешить пересъёмку этого бланка?');
              }}>Разрешить пересъёмку</button>}
              <button className="quiet" disabled={!canCancel(item)} onClick={() => {
                if (!canCancel(item)) return;
                void send('Отмена пересъёмки', { service: 'review', body: { reason: reason.trim() },
                  path: '/checks/' + item.checkId + '/retakes/' + item.id + '/cancel' }, 'Отменить запрос пересъёмки этого бланка?');
              }}>Отменить пересъёмку</button>
            </div>)}
          {!!check.history?.length && <details>
            <summary>История решений</summary>
            <ul className="records">{check.history?.map((item, index) => <li key={index}>
              <span>{verdictText(item.verdict)} · {item.actorId}</span><time>{item.recordedAt}</time>{item.reason}
            </li>)}</ul>
          </details>}
        </>}
      </section>}
    </div>
  </div>;
}
