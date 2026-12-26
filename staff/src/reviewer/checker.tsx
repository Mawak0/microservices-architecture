import { Icon, useKeepAwake } from '../workspace';
import { useEffect, useRef, useState } from 'react';
import { ApiError, type Command } from '../api';
import { pendingAssignment } from '../queue';
import type { Workstation } from '../app';
import { message } from '../messages';
import { filterUrl, useScopedQuery, useQuery } from '../query';
import { Photo } from './photo';
import { pending, retakeCheckId, retakeJobs, RetakeConflicts } from './retake-request';
import { availableAssignments, completedActions, latestVerdict, acquireWork, opposite, renewOrRelease, sameAssignment, validLease, verdictText, withPhoto, type Activity, type Lane, type Verdict, type Work } from './work';

interface Counts { answers: number; appeals: number; complete?: boolean }
interface PendingTransition { key: string; completedToken?: string; lane: Lane }

export function Checker({ api, game, games, queue, online, jobs, setDirty }: Workstation) {
  const [work, show] = useState<Work>();
  const [past, inspect] = useState('');
  const earlier = useScopedQuery(game.id + '/' + past, async signal => {
    if (!past) return;
    const check = await api.read<Work['check']>('review', '/checks/' + encodeURIComponent(past), signal);
    if (check.id !== past) throw new Error('Дело изменилось');
    return withPhoto(api, { lane: 'checks', id: past, check }, signal);
  }, [api, jobs, online]);
  const guide = useScopedQuery(game.id + '/' + work?.check.id, async signal => {
    if (!work) return;
    return api.read<{ statement?: string; multipleAnswersAllowed?: boolean; checkerHint?: string }>(
      'review', '/checks/' + encodeURIComponent(work.check.id) + '/guide', signal);
  }, [api, online]);
  const [lane, setLane] = useState<Lane>('checks');
  const [paused, pause] = useState(false);
  const [historyOpen, setHistory] = useState(false);
  const history = useRef<HTMLElement>(null);
  const [busy, setBusy] = useState(false);
  const [reason, setReason] = useState('');
  const [disagreement, setDisagreement] = useState(false);
  const [status, setStatus] = useState('');
  const [error, fail] = useState('');
  const [recentOffset, setRecentOffset] = useState(0);
  const [leaseTick, setLeaseTick] = useState(0);
  const [transition, continueAfter] = useState<PendingTransition>();
  const action = useRef(false);
  const mounted = useRef(true);
  const next = useRef<Promise<Work | undefined> | undefined>(undefined);
  const handledRetakeConflicts = useRef(new Set<string>());
  const observedTransition = useRef<string>(undefined);
  const serverNow = () => api.serverNow?.() ?? Date.now();
  const leaseValid = (item: Work) => validLease(item, serverNow());
  const completedStamp = work ? completedActions(work, jobs, game.id) : '[]';
  const [revalidate, requireCheck] = useState<Work>();
  const needsConfirmation = !!work && (completedStamp !== (work.observedActions ?? '[]') ||
    !!revalidate && sameAssignment(work, revalidate));
  function closeHistory() {
    if (work && online) requireCheck(work);
    inspect('');
    setHistory(false);
    document.querySelector('.checker')?.scrollIntoView?.();
  }
  const currentWork = useRef(work);
  currentWork.current = work;

  const activityPath = filterUrl('/checks/activity', { gameId: game.id, offset: recentOffset, limit: 12 });
  const activity = useQuery(async signal => {
    // Only a request started with this exact card on screen can invalidate it.
    // A response started before a successful claim must not clear the new card.
    const requestedFor = currentWork.current;
    const data = await api.read<Activity>('review', activityPath, signal);
    return { data, requestedFor };
  }, [api, activityPath, online, jobs], 10_000);
  const counts = useQuery(signal => api.read<Counts>('review', filterUrl('/review-queues', { gameId: game.id }), signal),
    [api, game.id, online, jobs], 10_000);
  const checkerRetakes = retakeJobs(jobs, game.id, true);
  const gameScope = JSON.stringify((games ?? [game]).map(item => item.id));
  const assignments = useQuery(async signal => {
    if (!games) return [];
    const allJobs = await queue.list?.() ?? jobs;
    const results = await Promise.allSettled(games.map(async item => {
      const data = await api.read<Activity>('review', filterUrl('/checks/activity', { gameId: item.id, limit: 1 }), signal, item.id);
      return [...availableAssignments(data, allJobs, 'checks', serverNow()), ...availableAssignments(data, allJobs, 'appeals', serverNow())]
        .map(assigned => ({ game: item, assigned }));
    }));
    return results.flatMap(result => result.status === 'fulfilled' ? result.value : []);
  }, [api, gameScope, online, jobs], 10_000);
  const latestJobs = useRef(jobs);
  latestJobs.current = jobs;

  function acquire(targetLane: Lane, excludedToken?: string, reserveOnly = false) {
    return acquireWork(api, game.id, targetLane, async () => await queue.list?.() ?? latestJobs.current,
      serverNow, excludedToken, reserveOnly);
  }

  async function returnAssignment(item: Work, assignedGameId: string) {
    if (!leaseValid(item)) return;
    await queue.enqueue(assignedGameId, 'Возврат назначения · задача ' + item.check.taskNumber, {
      service: 'review', path: '/' + item.lane + '/' + encodeURIComponent(item.id) + '/release',
      token: item.check.lease?.token });
    if (online) void queue.flush().catch(problem => fail(message(problem)));
    activity.reload(); assignments.reload(); counts.reload();
  }

  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; next.current = undefined; };
  }, []);

  useEffect(() => {
    if (work?.lane === 'checks' && leaseValid(work) && !needsConfirmation && online && !paused && !next.current) {
      next.current = acquire(work.lane, work.check.lease?.token, true).catch(() => undefined);
    }
  }, [api, game.id, work, online, paused, needsConfirmation]);

  function clearAssignment(item: Work) {
    if (!sameAssignment(currentWork.current, item)) return;
    next.current = undefined;
    show(undefined);
    setReason('');
    setDisagreement(false);
    pause(false);
    setStatus('Назначение изменилось. Получите актуальную карточку.');
    counts.reload(); activity.reload(); assignments.reload();
  }

  // A focus refresh or poll can discover a completed or revoked assignment
  // even when another tab already removed every trace of its outbox command.
  useEffect(() => {
    const snapshot = activity.data;
    const expected = snapshot?.requestedFor;
    if (!expected || !sameAssignment(currentWork.current, expected) || !online || busy || action.current) return;
    const current = availableAssignments(snapshot!.data, latestJobs.current, expected.lane, serverNow())
      .find(item => sameAssignment(expected, item));
    if (!current) clearAssignment(expected);
  }, [activity.data, online, busy]);

  // A completed job can be visible without its preceding pending snapshot.
  // Its token has already been erased: verify the actual lease with the
  // server instead of assuming that an old completed row invalidates a new card.
  useEffect(() => {
    if (!work || !needsConfirmation || !online || busy) return;
    const expected = work;
    let closed = false;
    let timer: number | undefined;
    const controller = new AbortController();
    async function inspect() {
      try {
        const active = await api.read<Activity>('review', filterUrl('/checks/activity', { gameId: game.id, limit: 1 }),
          AbortSignal.any([controller.signal, AbortSignal.timeout(8_000)]));
        if (closed || !sameAssignment(currentWork.current, expected)) return;
        const current = availableAssignments(active, latestJobs.current, expected.lane, serverNow())
          .find(item => sameAssignment(expected, item));
        requireCheck(undefined);
        if (!current) clearAssignment(expected);
        else show(previous => sameAssignment(previous, expected)
          ? { ...previous!, check: current.check, observedActions: completedStamp } : previous);
      } catch {
        if (!closed) timer = window.setTimeout(() => void inspect(), 1000);
      }
    }
    void inspect();
    return () => { closed = true; controller.abort(); if (timer !== undefined) clearTimeout(timer); };
  }, [api, game.id, work, needsConfirmation, completedStamp, online, busy]);

  useEffect(() => {
    if (!work || !leaseValid(work)) return;
    const delay = Date.parse(work.check.lease!.expiresAt) - serverNow();
    const timer = window.setTimeout(() => setLeaseTick(value => value + 1), Math.max(1, Math.min(delay, 2_147_483_647)));
    return () => clearTimeout(timer);
  }, [api, work, leaseTick]);

  useEffect(() => {
    if (!work || paused || !online || needsConfirmation) return;
    const timer = window.setInterval(() => {
      if (!leaseValid(work) || action.current || latestJobs.current.some(job => pendingAssignment(job, work.check.lease?.token))) return;
      void renewOrRelease(api, work, 'renew').then(updated =>
        show(current => sameAssignment(current, work) ? { ...updated, observedActions: current?.observedActions } : current), problem => {
          if (!sameAssignment(currentWork.current, work)) return;
          if (problem instanceof ApiError && ['ASSIGNMENT_EXPIRED', 'STALE_ASSIGNMENT', 'CHECK_NOT_ASSIGNED_TO_YOU', 'NOT_FOUND'].includes(problem.code))
            clearAssignment(work);
          fail(message(problem));
        });
    }, 20_000);
    return () => clearInterval(timer);
  }, [api, work, paused, online, needsConfirmation]);

  async function run(operation: () => Promise<void>) {
    if (action.current) return;
    action.current = true;
    setBusy(true);
    fail('');
    try { await operation(); }
    catch (problem) { if (mounted.current) fail(message(problem)); }
    finally { action.current = false; if (mounted.current) setBusy(false); }
  }

  async function pick(exclude?: string) {
    const item = await acquire(lane, exclude);
    if (mounted.current) {
      show(item);
      setStatus(item ? '' : 'Доступных заданий пока нет.');
      counts.reload();
    }
  }

  async function stage(label: string, command: Command) {
    const job = await queue.enqueue(game.id, label, command);
    if (online) void queue.flush().catch(problem => fail(message(problem)));
    counts.reload();
    activity.reload();
    return job;
  }

  useEffect(() => {
    if (work && jobs.some(job => pendingAssignment(job, work.check.lease?.token))) {
      show(undefined);
      setReason('');
      setDisagreement(false);
      setStatus('Действие по этому назначению уже сохранено.');
    }
  }, [jobs, work]);
  const result = transition && jobs.find(job => job.key === transition.key);
  useEffect(() => {
    if (busy) return;
    const failures = checkerRetakes.filter(job => job.state === 'conflict' && !pending(job) && !handledRetakeConflicts.current.has(job.key));
    if (!failures.length) return;
    failures.forEach(job => handledRetakeConflicts.current.add(job.key));
    activity.reload();
    counts.reload();
    // Do not replace a new card which has already been acquired or prefetched.
    if (work && failures.some(job => retakeCheckId(job.path) === work.check.id &&
        job.token === work.check.lease?.token &&
        ((job.body as { imageVersion?: number } | undefined)?.imageVersion ?? 1) === work.check.imageVersion)) {
      next.current = undefined;
      show(undefined);
      setStatus('');
      pause(false);
    }
  }, [jobs, work, busy, activity.reload, counts.reload]);

  useEffect(() => {
    if (transition && result) observedTransition.current = transition.key;
    if (!transition || busy) return;
    if (!result && (!online || !queue.list && observedTransition.current !== transition.key)) return;
    let closed = false;
    let timer: number | undefined;
    function retry() {
      if (!closed) timer = window.setTimeout(() => void inspect(), 1000);
    }
    async function inspect() {
      let current = result;
      if (!current && queue.list) {
        try { current = (await queue.list()).find(job => job.key === transition!.key); }
        catch { retry(); return; }
      }
      if (closed || action.current) return;
      if (current && pending(current)) {
        // A newly saved job may not yet be in the cabinet snapshot. Even if another
        // tab finishes and removes it between snapshots, the durable queue is authoritative.
        if (!result) retry();
        return;
      }
      if (current?.state === 'conflict') {
        continueAfter(undefined);
        setStatus('');
        fail(message(current.error));
        return;
      }
      if (!online) return;
      const completed = current?.state === 'done';
      continueAfter(undefined);
      void run(async () => {
        // A missing entry is not proof of success: another tab may have removed
        // a completed or rejected command. Recover live server assignments first.
        const item = await acquire(transition!.lane, completed ? transition!.completedToken : undefined);
        if (mounted.current) {
          show(item);
          setStatus(completed
            ? item ? 'Действие записано сервером.' : 'Действие записано. Доступных заданий пока нет.'
            : item ? 'Актуальное назначение восстановлено.' : 'Актуальные назначения проверены. Доступных заданий пока нет.');
          counts.reload();
        }
      });
    }
    void inspect();
    return () => { closed = true; if (timer !== undefined) window.clearTimeout(timer); };
  }, [api, busy, counts.reload, game.id, online, queue, result, transition]);

  function finish(verdict: Verdict | 'retake' | 'upheld' | 'corrected') {
    if (!work || paused || !leaseValid(work) || needsConfirmation || action.current || jobs.some(job => pendingAssignment(job, work.check.lease?.token))) return;
    if (verdict !== 'retake' && !work.photo) return;
    if (work.lane === 'appeals' && verdict !== 'retake' && (!reason.trim() ||
      !window.confirm('Сохранить решение по апелляции?'))) return;
    void run(async () => {
      const token = work.check.lease!.token;
      let command: Command;
      if (verdict === 'retake') command = { service: 'review', path: '/checks/' + work.check.id + '/retakes', token,
        body: { revision: work.check.revision, imageVersion: work.check.imageVersion } };
      else if (work.lane === 'appeals') command = { service: 'review', path: '/appeals/' + work.id + '/resolve', token,
        body: { outcome: verdict === 'upheld' ? 'upheld' : 'jury-error-corrected', reason: reason.trim(),
          ...(verdict === 'upheld' ? {} : { verdict: opposite(latestVerdict(work.check)) }) } };
      else command = { service: 'review', path: '/checks/' + work.id + '/verdict', token, body: { verdict } };
      const job = await stage((verdict === 'retake' ? 'Пересъёмка' : work.lane === 'appeals' ? 'Решение апелляции' : 'Вердикт') +
        ' · задача ' + work.check.taskNumber, command);
      const reserved = next.current;
      next.current = undefined;
      const assignment = await reserved;
      const prepared = mounted.current && assignment && leaseValid(assignment) &&
        !(await queue.list?.() ?? latestJobs.current).some(row => pendingAssignment(row, assignment.check.lease?.token))
        ? await withPhoto(api, assignment) : undefined;
      if (mounted.current) {
        if (prepared && leaseValid(prepared) && !(await queue.list?.() ?? latestJobs.current).some(job => pendingAssignment(job, prepared.check.lease?.token))) show(prepared);
        else {
          show(undefined);
          continueAfter({ key: job.key, completedToken: work.check.lease?.token, lane: work.lane });
        }
        setStatus('Действие сохранено в очереди отправки.');
        setReason('');
        setDisagreement(false);
      }
    });
  }

  useKeepAwake(!!work && !paused && leaseValid(work));
  useEffect(() => {
    setDirty(!!work);
    return () => setDirty(false);
  }, [work, setDirty]);
  useEffect(() => {
    if (past) history.current?.scrollIntoView?.({ block: 'start' });
  }, [past]);
  useEffect(() => {
    function keyboard(event: KeyboardEvent) {
      if (past || historyOpen || document.querySelector('dialog[open],details.pop[open]')) return;
      if (lane !== 'checks' || !work || busy || event.repeat || event.ctrlKey || event.altKey || event.metaKey ||
          event.target instanceof HTMLElement && (event.target.matches('input, textarea, select, button') || event.target.isContentEditable)) return;
      if (event.key === '1' || event.key === '2') {
        event.preventDefault();
        finish(event.key === '1' ? 'correct' : 'incorrect');
      }
    }
    window.addEventListener('keydown', keyboard);
    return () => window.removeEventListener('keydown', keyboard);
  });

  function changeLane(value: Lane) {
    if (work || busy) return;
    continueAfter(undefined);
    setLane(value);
    setStatus('');
    setReason('');
  }

  const complete = online && !work && !counts.error && (game.reviewComplete || counts.data?.complete);
  return <div className="checker">
    <h1 className="sr">Проверка ответов</h1>
    <div className="row lane">
      <button className={lane === 'checks' ? '' : 'quiet'} hidden={!!work && lane !== 'checks'} disabled={!!work || busy} onClick={() => changeLane('checks')}>Ответы · {counts.data?.answers ?? '—'}</button>
      <button className={lane === 'appeals' ? '' : 'quiet'} hidden={!!work && lane !== 'appeals'} disabled={!!work || busy} onClick={() => changeLane('appeals')}>Апелляции · {counts.data?.appeals ?? '—'}</button>
      {(!online || counts.error != null) && <span role="status">Счётчики могут быть устаревшими.</span>}
      <button className="quiet pause" disabled={!work} onClick={() => pause(value => !value)}>{paused ? 'Продолжить проверку' : 'Пауза'}</button>
    </div>
    {error && <p role="alert">{error}</p>}
    <RetakeConflicts api={api} jobs={checkerRetakes} online={online}/>
    {complete ? <p role="status">Проверка завершена.</p> : status && online && <p role="status">{status}</p>}
    {!work && online && !counts.error && !complete && !status && <p role="status">{
      !counts.data ? 'Загрузка очередей…' : !counts.data[lane === 'checks' ? 'answers' : 'appeals']
          ? 'В очереди пока нет заданий. Список обновится автоматически.' : null
    }</p>}
    {!work ? <section className="panel start-check"><h2>{lane === 'checks' ? 'Очередь ответов' : 'Рассмотрение апелляций'}</h2><button disabled={complete || !online || busy || (!!transition && (!result || pending(result)))} onClick={() => void run(async () => {
      continueAfter(undefined);
      await pick(transition?.completedToken);
    })}>Взять следующую карточку</button></section> :
      <div className="split">
        <section className="canvas"><Photo key={JSON.stringify([work.check.id, work.check.imageVersion, work.check.lease?.token])} blob={work.photo} title={'Бланк задачи ' + work.check.taskNumber}/>
          {!work.photo && <button className="quiet" disabled={!online || busy} onClick={() => void run(async () => show(await withPhoto(api, work)))}>Повторить загрузку</button>}
        </section>
        <section className="decision stack">
          <h2>Задача {work.check.taskNumber}</h2>
          {work.check.recheckReason && <p role="status">Перепроверка · {work.check.recheckReason}</p>}
          <p className={work.lane === 'checks' ? 'reference' : ''}>Эталон <strong>{work.check.referenceAnswer}</strong></p>
          {guide.data?.multipleAnswersAllowed !== false && <p role="note">{guide.data?.multipleAnswersAllowed
            ? 'Допустимы другие решения. Эталон показывает один пример.'
            : 'Уточните допустимые варианты ответа перед решением.'}</p>}
          {guide.data?.checkerHint && <p>{guide.data.checkerHint}</p>}
          <details key={work.check.id}><summary>Условие задачи</summary>
            {guide.data?.statement || 'Условие недоступно.'}
            {!guide.data?.statement && <button className="quiet" onClick={guide.reload}>Загрузить условие</button>}
          </details>
          {!leaseValid(work) && <p role="alert">Срок назначения истёк.</p>}
          {needsConfirmation && <p role="status">Уточняем состояние назначения…</p>}
          {work.lane === 'checks' ? <div className="row verdicts">
            <button className="correct" disabled={busy || paused || needsConfirmation || !work.photo || !leaseValid(work)} onClick={() => finish('correct')}><Icon name="check"/>Верно · 1</button>
            <button className="incorrect" disabled={busy || paused || needsConfirmation || !work.photo || !leaseValid(work)} onClick={() => finish('incorrect')}><Icon name="x"/>Неверно · 2</button>
          </div> : <>
            <p>Исходный вердикт <strong>{verdictText(work.check.originalVerdict)}</strong></p>
            <p>Последнее решение <strong>{verdictText(latestVerdict(work.check))}</strong></p>
            <p className="quote"><b>Причина обращения</b><br/>{work.reason}</p>
            <label>Обоснование<textarea value={reason} onChange={e => setReason(e.target.value)}/></label>
            <label><input type="checkbox" checked={disagreement} onChange={e => setDisagreement(e.target.checked)}/>Исправить ошибку жюри</label>
            <button disabled={!reason.trim() || !work.photo || busy || paused || needsConfirmation || !leaseValid(work)}
              onClick={() => finish(disagreement ? 'corrected' : 'upheld')}>Сохранить решение</button>
          </>}
          <div className="row">
            <button className="quiet" disabled={busy || paused || needsConfirmation || !leaseValid(work)} onClick={() => finish('retake')}>Плохое фото</button>
            <button className="quiet" disabled={busy || !online || needsConfirmation} onClick={() => void run(async () => {
              await returnAssignment(work, game.id);
              const prepared = await next.current;
              next.current = undefined;
              if (prepared && leaseValid(prepared)) await returnAssignment(prepared, game.id);
              pause(false); show(undefined); counts.reload();
            })}>Вернуть задание</button>
          </div>
        </section>
      </div>}
    {!!assignments.data?.some(item => !sameAssignment(work, item.assigned)) && <details className="panel extra">
      <summary>Мои незавершённые назначения</summary>
      <p>Назначения сохраняются при смене рабочего места. Неиспользуемые карточки можно вернуть в очередь.</p>
      <ul className="records">{assignments.data.filter(item => !sameAssignment(work, item.assigned) &&
          !jobs.some(job => pendingAssignment(job, item.assigned.check.lease?.token))).map(({ game: assignedGame, assigned }) =>
        <li key={assignedGame.id + ':' + assigned.id}>
          <span>{assignedGame.name} · {assigned.lane === 'appeals' ? 'Апелляция' : 'Ответ'} · задача {assigned.check.taskNumber}</span>
          <button className="quiet" disabled={busy || !online} onClick={() => void run(async () => {
            await returnAssignment(assigned, assignedGame.id);
            // A locally prefetched card may have been explicitly returned here.
            const prepared = await next.current;
            if (sameAssignment(prepared, assigned)) next.current = undefined;
          })}>Вернуть в очередь</button>
        </li>)}</ul>
    </details>}
    <section className="history" ref={history}>
      <div className="row">
      <button className="quiet" aria-expanded={historyOpen} onClick={() => historyOpen || past ? closeHistory() : setHistory(true)}>Мои последние решения</button>
      <button className="quiet" disabled={busy || !activity.data?.data.decisions.length} onClick={() => {
        if (recentOffset) setRecentOffset(0);
        else inspect(activity.data!.data.decisions[0].id);
      }}>{recentOffset ? 'К последним решениям' : 'Предыдущий бланк'}</button>
      </div>
      {past && <section className="stack panel">
        <button className="quiet" onClick={closeHistory}>Закрыть просмотр</button>
        {earlier.error != null && <p role="alert">Не удалось обновить историю.</p>}
        {earlier.data && <><p>Задача {earlier.data.check.taskNumber} · {verdictText(earlier.data.check.verdict)} · фото {earlier.data.check.imageVersion}</p>
          <Photo key={past + '/' + earlier.data.check.imageVersion} blob={earlier.data.photo} title="Снимок из истории"/>
          {!earlier.data.photo && <button onClick={earlier.reload}>Загрузить снимок снова</button>}</>}
      </section>}
      <div className="panel" hidden={!historyOpen && !past}>
      <ul className="records">{activity.data?.data.decisions.filter(item => historyOpen || item.id === past).map(item => <li key={item.id}>
        <span>Задача {item.taskNumber} · {verdictText(item.verdict)}</span>
        <button className="quiet" onClick={() => inspect(item.id)}>Просмотреть снимок</button>
        {item.verdict && item.status === 'checked' && <button className="quiet" disabled={busy} onClick={() => void run(async () => {
          await stage('Исправление вердикта · задача ' + item.taskNumber, { service: 'review',
            path: '/checks/' + item.id + '/self-correction', body: { revision: item.revision, imageVersion: item.imageVersion, verdict: opposite(item.verdict) } });
        })}>Изменить на «{verdictText(opposite(item.verdict))}»</button>}
      </li>)}</ul>
      {recentOffset > 0 && <button className="quiet" onClick={() => setRecentOffset(recentOffset - 12)}>Назад</button>}
      {activity.data?.data.nextOffset != null && <button className="quiet" onClick={() => setRecentOffset(activity.data!.data.nextOffset!)}>Дальше</button>}
      </div>
    </section>
  </div>;
}
