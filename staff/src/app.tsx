import { Icon, usePreference } from './workspace';
import { createElement, type ComponentType, useEffect, useMemo, useRef, useState } from 'react';
import { ApiError, getDirectory, getSession, StaffApi } from './api';
import { message } from './messages';
import { OutboxStore } from './outbox-store';
import { OperationQueue, canRetryPhoto, pendingJob, type Job } from './queue';
import { can, type Actor, type Directory, type Game } from './types';
import type { CaptureDrafts, PendingActions, StaffClient } from './ports';

export interface Workstation {
  actor: Actor;
  game: Game;
  games?: Game[];
  api: StaffClient;
  queue: PendingActions;
  drafts: CaptureDrafts;
  jobs: Job[];
  online: boolean;
  setDirty(value: boolean): void;
  setCaptureUnsafe?(value: boolean): void;
  verifyIdentity?(): Promise<boolean>;
}

export interface Area {
  id: string;
  title: string;
  role: string;
  view: ComponentType<Workstation>;
}

interface Session { actor: Actor; directory: Directory }

function accessibleGame(directory: Directory, preferred: string) {
  const games = directory.tournaments.flatMap(tournament => tournament.games);
  return games.find(game => game.id === preferred) ?? (games.length === 1 ? games[0] : undefined);
}

export function StaffApp({ areas }: { areas: Area[] }) {
  const [session, setSession] = useState<Session>();
  const [state, setState] = useState<'loading' | 'login' | 'error'>('loading');

  async function open() {
    setState('loading');
    try {
      const actor = await getSession();
      const directory = await getDirectory(actor.id);
      setSession({ actor, directory });
    } catch (error) {
      setState(error instanceof ApiError && error.status === 401 ? 'login' : 'error');
    }
  }

  useEffect(() => { void open(); }, []);
  if (session) return <Cabinet key={session.actor.id} session={session} areas={areas}/>;
  return <main className="welcome">
    <h1>Кабинет сотрудников</h1>
    {createElement('workspace-tools')}
    {state === 'loading' && <p role="status">Загрузка кабинета…</p>}
    {state === 'login' && <a className="button" href="/auth/login">Войти</a>}
    {state === 'error' && <>
      <p role="alert">Кабинет временно недоступен.</p>
      <button onClick={() => void open()}>Повторить</button>
    </>}
  </main>;
}

const labels: Record<Job['state'], string> = {
  queued: 'На устройстве',
  accepted: 'Принято в обработку',
  done: 'Завершено',
  conflict: 'Требует внимания',
};

function Cabinet({ session, areas }: { session: Session; areas: Area[] }) {
  const { actor } = session;
  const [directory, setDirectory] = useState(session.directory);
  const [sessionExpired, setSessionExpired] = useState(false);
  const api = useMemo(() => new StaffApi(actor.id, undefined, undefined, () => setSessionExpired(true)), [actor.id]);
  const store = useMemo(() => new OutboxStore(), [actor.id]);
  const queue = useMemo(() => new OperationQueue(api, store), [api, store]);
  const gamePreference = 'staff-game:' + actor.id;
  const [lastGame, rememberGame] = usePreference(actor.id, 'game');
  const [mode, saveMode] = usePreference(actor.id, 'area');
  const [focus, setFocus] = useState(false);
  function toggleFocus() {
    setFocus(!focus);
    if (document.fullscreenElement) void document.exitFullscreen().catch(() => {});
    else if (!focus) void document.documentElement.requestFullscreen?.().catch(() => {});
  }
  useEffect(() => {
    function exited() { if (!document.fullscreenElement) setFocus(false); }
    document.addEventListener('fullscreenchange', exited);
    return () => document.removeEventListener('fullscreenchange', exited);
  }, []);
  const menu = useRef<HTMLDetailsElement>(null);
  const [preferredGameId, choose] = useState(() => {
    let preferred = lastGame;
    try { preferred = sessionStorage.getItem(gamePreference) ?? lastGame; } catch { /* private browsing */ }
    return accessibleGame(session.directory, preferred)?.id ?? '';
  });
  const [section, open] = useState(mode);
  const [jobs, setJobs] = useState<Job[]>([]);
  const [dirty, setDirty] = useState(false);
  const [captureUnsafe, setCaptureUnsafe] = useState(false);
  const [online, setOnline] = useState(navigator.onLine);
  const [unreachable, setUnreachable] = useState(false);
  const [failure, setFailure] = useState<string>();

  const visible = areas.filter(area => can(actor, area.role));
  const active = visible.find(area => area.id === section) ?? visible[0];
  const games = directory.tournaments.flatMap(tournament => tournament.games);
  const availableGame = accessibleGame(directory, preferredGameId);
  const previousGame = useRef<Game | undefined>(undefined);
  // Keep the current capture mounted until its draft is safely persisted, even if
  // access to the selected game was revoked while the camera was reading it.
  const game = captureUnsafe ? previousGame.current ?? availableGame : availableGame;
  useEffect(() => { if (!captureUnsafe) previousGame.current = availableGame; }, [captureUnsafe, availableGame]);
  const revoked = !!game && !games.some(item => item.id === game.id);
  useEffect(() => {
    if (captureUnsafe) return;
    const id = availableGame?.id ?? '';
    try {
      if (id) sessionStorage.setItem(gamePreference, id);
      else sessionStorage.removeItem(gamePreference);
    } catch { /* Keep working with the current in-memory selection. */ }
    if (id !== preferredGameId) {
      choose(id);
      setDirty(false);
    }
    // Also remember an automatically chosen game (the only accessible one or a
    // fallback after access was revoked), not just an explicit picker change.
    if (id && id !== lastGame) rememberGame(id);
  }, [captureUnsafe, preferredGameId, availableGame, gamePreference, lastGame]);
  const gameId = game?.id ?? '';
  const gameApi = useMemo(() => api.forGame(gameId), [api, gameId]);
  const gameJobs = useMemo(() => jobs.filter(job => job.gameId === gameId), [jobs, gameId]);

  async function verifyIdentity() {
    if (api.sessionExpired) return false;
    try {
      const latest = await getSession(actor.id);
      if (latest.id !== actor.id || [...latest.roles].sort().join() !== [...actor.roles].sort().join()) {
        api.invalidateSession();
        return false;
      }
      return !api.sessionExpired;
    } catch (error) {
      if (error instanceof ApiError && (error.status === 401 || error.code === 'SESSION_CHANGED')) {
        api.invalidateSession();
        return false;
      }
      throw error;
    }
  }

  useEffect(() => {
    let closed = false;
    async function update() {
      try {
        const latest = await queue.list();
        if (!closed) setJobs(previous => previous.length === latest.length && previous.every((job, i) =>
          job.key === latest[i].key && job.state === latest[i].state && job.operation === latest[i].operation &&
          job.error === latest[i].error && job.resultId === latest[i].resultId) ? previous : latest);
      } catch {
        if (!closed) setFailure('Хранилище браузера недоступно.');
      }
    }
    function tick() {
      if (navigator.onLine && !sessionExpired) void queue.flush().catch(() => setFailure('Очередь не удалось сохранить.'));
      void update();
    }
    function connected() { setOnline(navigator.onLine); tick(); void checkSession(); }
    let checkingSession = false;
    async function checkSession() {
      if (checkingSession || sessionExpired || !navigator.onLine) return;
      checkingSession = true;
      try {
        if (!await verifyIdentity() || closed) return;
        const refreshed = await getDirectory(actor.id);
        if (!closed) setUnreachable(false);
        if (!closed && !api.sessionExpired) setDirectory(previous =>
          JSON.stringify(previous) === JSON.stringify(refreshed) ? previous : refreshed);
      } catch (error) {
        if (!closed) setUnreachable(true);
        if (!closed && error instanceof ApiError) {
          if (error.status === 401 || error.code === 'SESSION_CHANGED') api.invalidateSession();
          else if (error.status === 403) setDirectory({ tournaments: [] });
        }
      } finally { checkingSession = false; }
    }
    queue.changed.addEventListener('change', update);
    window.addEventListener('online', connected);
    window.addEventListener('offline', connected);
    window.addEventListener('focus', checkSession);
    const interval = window.setInterval(tick, 2000);
    const sessionTimer = window.setInterval(checkSession, 30_000);
    tick();
    return () => {
      closed = true;
      clearInterval(interval);
      clearInterval(sessionTimer);
      queue.changed.removeEventListener('change', update);
      window.removeEventListener('online', connected);
      window.removeEventListener('offline', connected);
      window.removeEventListener('focus', checkSession);
    };
  }, [actor, api, queue, sessionExpired]);

  useEffect(() => {
    if (!captureUnsafe) return;
    function warn(event: BeforeUnloadEvent) {
      event.preventDefault();
      event.returnValue = '';
    }
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [captureUnsafe]);

  function changeGame(id: string) {
    if (captureUnsafe) return;
    const pending = jobs.some(job => job.gameId === gameId && pendingJob(job));
    if ((dirty || pending) && !window.confirm('Есть незавершённая работа. Сменить игру?')) return;
    setDirty(false);
    rememberGame(id);
    choose(id);
  }

  async function retryPhoto(job: Job) {
    if (api.sessionExpired || !games.some(game => game.id === job.gameId)) return;
    if (!window.confirm('Повторно отправить сохранённый снимок?')) return;
    try {
      if (!await verifyIdentity()) return;
      if (await queue.retryPhoto(job) && navigator.onLine) await queue.flush();
    } catch {
      setFailure('Не удалось повторить отправку. Снимок сохранён в очереди.');
    }
  }

  async function removeJob(job: Job) {
    if (api.sessionExpired || pendingJob(job)) return;
    if (job.state !== 'done' && !window.confirm('Удалить сохранённое действие?')) return;
    try {
      // A different tab may have logged in since the last refresh; do not modify
      // the old account's IndexedDB records until the server confirms the identity.
      if (await verifyIdentity()) await queue.remove(job);
    } catch {
      setFailure('Не удалось подтвердить учётную запись. Сохранённое действие не удалено.');
    }
  }

  async function logout() {
    if (captureUnsafe) return;
    if ((dirty || jobs.some(pendingJob)) && !window.confirm('Есть незавершённая работа. Выйти?')) return;
    try {
      const result = await fetch('/auth/logout', { method: 'POST' });
      if (!result.ok) throw new Error();
      window.location.assign('/');
    } catch {
      setFailure('Выход недоступен. Проверьте подключение.');
    }
  }

  useEffect(() => {
    function dismiss(event: Event) {
      document.querySelectorAll<HTMLDetailsElement>('details.pop[open]').forEach(item => {
        if (!item.contains(event.target as Node) || event instanceof KeyboardEvent && event.key === 'Escape') item.open = false;
      });
    }
    function key(event: KeyboardEvent) {
      if (event.key === 'Escape') { dismiss(event); if (!document.fullscreenElement) setFocus(false); }
    }
    document.addEventListener('pointerdown', dismiss);
    document.addEventListener('keydown', key);
    return () => {
      document.removeEventListener('pointerdown', dismiss);
      document.removeEventListener('keydown', key);
    };
  }, []);

  return <div className={focus ? 'work focus' : 'work'}>
    <header className="topbar">
      <span className="brand">Кабинет сотрудников</span>
      <label className="game-picker"><span className="sr">Игра</span>
        <select value={gameId} onChange={e => changeGame(e.target.value)} disabled={sessionExpired || captureUnsafe || games.length === 0}>
          <option value="" disabled>Выберите игру</option>
          {!sessionExpired && directory.tournaments.map(tournament => <optgroup key={tournament.id} label={tournament.name}>
            {tournament.games.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
          </optgroup>)}
        </select>
      </label>
      {createElement('workspace-tools', { 'data-game': gameId, 'data-locked': String(captureUnsafe),
        'data-pending': String(dirty || jobs.some(pendingJob)), 'data-actor': actor.id })}
      <span className={online && !unreachable ? 'status online' : 'status offline'} role="status">{online && !unreachable ? 'Онлайн' : 'Нет связи'}</span>
        {!sessionExpired && <details className="outbox pop">
          <summary className={jobs.some(j => j.state === 'conflict') ? 'attention' : ''}>
          <Icon name="cloud"/><span>Отправка · {jobs.filter(pendingJob).length}</span>
          <b className="compact-count" aria-hidden="true">{jobs.filter(pendingJob).length}</b>
          {jobs.some(j => j.state === 'conflict') && <b>!</b>}
        </summary><div className="flyout">
          <h2>Очередь отправки</h2>
          {jobs.length === 0 ? <p>Очередь пуста.</p> : <ul>
            {jobs.slice().reverse().map(job => <li key={job.key}>
              <span>{games.find(item => item.id === job.gameId)?.name} · {job.label} · {labels[job.state]} {job.error && '· ' + message(job.error)}</span>
              {canRetryPhoto(job) && !sessionExpired && games.some(game => game.id === job.gameId) &&
                <button onClick={() => void retryPhoto(job)}>Повторить отправку</button>}
              {!pendingJob(job) && <button className="quiet"
                onClick={() => void removeJob(job)}>Убрать</button>}
            </li>)}
          </ul>}
        </div></details>}
      {active?.id === 'observer' && game && !focus && !sessionExpired &&
        <button className="quiet journal-link" disabled={captureUnsafe} onClick={() => open('journal')}><Icon name="list"/>Журнал</button>}
      {(focus || game && ['observer', 'checker'].includes(active?.id ?? '')) &&
        <button className="icon quiet" aria-label={focus ? 'Выйти из полноэкранного режима' : 'Полноэкранный режим'}
          onClick={toggleFocus}><Icon name={focus ? 'exit' : 'full'}/></button>}
      <details className="pop navigation" ref={menu}>
        <summary aria-label="Меню"><Icon name="menu"/></summary>
        <nav className="flyout" aria-label="Рабочие места">
          {visible.map(area => <button key={area.id} disabled={sessionExpired || captureUnsafe} onClick={() => {
            if (menu.current) menu.current.open = false;
            setFocus(false);
            open(area.id);
            saveMode(area.id);
          }} aria-current={active?.id === area.id ? 'page' : undefined}>{area.title}</button>)}
          <button disabled={captureUnsafe} onClick={() => void logout()}>Выйти</button>
        </nav>
      </details>
    </header>
    <main className={'content area-' + active?.id}>
        {failure && <p role="alert">{failure}</p>}
        {revoked && captureUnsafe && <p role="alert">Доступ к игре изменился. Сначала завершите сохранение снимка на устройстве.</p>}
        {sessionExpired && captureUnsafe && <p role="alert">Сеанс изменился. Сначала завершите сохранение снимка на устройстве.</p>}
        {sessionExpired && !captureUnsafe ? <p role="alert">Сеанс изменился. <a href="/">Открыть кабинет заново</a></p>
          : game && active ? <active.view key={game.id + ':' + active.id} actor={actor}
              game={game} games={games} api={gameApi} queue={queue} drafts={store} jobs={gameJobs}
              online={online && !unreachable && !sessionExpired && !revoked} setDirty={setDirty} setCaptureUnsafe={setCaptureUnsafe} verifyIdentity={verifyIdentity}/>
            : active ? <section className="panel stack">
                <h1>{active.title}</h1>
                <p>{games.length > 0 ? 'Выберите игру в верхней панели.' : 'Нет доступных игр.'}</p>
              </section>
              : <h1>Нет доступных разделов</h1>}
    </main>
  </div>;
}
