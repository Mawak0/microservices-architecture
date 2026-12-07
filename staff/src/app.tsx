import { type ComponentType, useEffect, useMemo, useState } from 'react';
import { ApiError, getDirectory, getSession, StaffApi } from './api';
import { message } from './messages';
import { OutboxStore } from './outbox-store';
import { OperationQueue, canRetryPhoto, pendingJob, type Job } from './queue';
import { can, type Actor, type Directory, type Game } from './types';

export interface Workstation {
  actor: Actor;
  game: Game;
  games?: Game[];
  api: StaffApi;
  queue: OperationQueue;
  jobs: Job[];
  online: boolean;
  setDirty(value: boolean): void;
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
    <h1>Кабинет олимпиады</h1>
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
  const queue = useMemo(() => new OperationQueue(api, new OutboxStore()), [api]);
  const gamePreference = 'staff-game:' + actor.id;
  const [preferredGameId, choose] = useState(() => accessibleGame(session.directory,
    sessionStorage.getItem(gamePreference) ?? '')?.id ?? '');
  const [section, open] = useState('');
  const [jobs, setJobs] = useState<Job[]>([]);
  const [dirty, setDirty] = useState(false);
  const [online, setOnline] = useState(navigator.onLine);
  const [failure, setFailure] = useState<string>();

  const visible = areas.filter(area => can(actor, area.role));
  const active = visible.find(area => area.id === section) ?? visible[0];
  const games = directory.tournaments.flatMap(tournament => tournament.games);
  const game = accessibleGame(directory, preferredGameId);
  const gameId = game?.id ?? '';
  useEffect(() => {
    if (gameId) sessionStorage.setItem(gamePreference, gameId);
    else sessionStorage.removeItem(gamePreference);
    if (gameId !== preferredGameId) {
      choose(gameId);
      setDirty(false);
    }
  }, [gamePreference, gameId, preferredGameId]);
  const gameApi = useMemo(() => api.forGame(gameId), [api, gameId]);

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
        if (!closed) setJobs(latest);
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
        if (!closed && !api.sessionExpired) setDirectory(previous =>
          JSON.stringify(previous) === JSON.stringify(refreshed) ? previous : refreshed);
      } catch (error) {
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

  function changeGame(id: string) {
    const pending = jobs.some(job => job.gameId === gameId && pendingJob(job));
    if ((dirty || pending) && !window.confirm('Есть незавершённая работа. Сменить игру?')) return;
    setDirty(false);
    sessionStorage.setItem('staff-game:' + actor.id, id);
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
    if (dirty && !window.confirm('У вас открыт несохранённый снимок. Выйти?')) return;
    try {
      const result = await fetch('/auth/logout', { method: 'POST' });
      if (!result.ok) throw new Error();
      window.location.assign('/');
    } catch {
      setFailure('Выход недоступен. Проверьте подключение.');
    }
  }

  return <>
    <header className="topbar">
      <a className="brand" href="/">Кабинет олимпиады</a>
      <label className="game-picker">Игра
        <select value={game?.id ?? ''} disabled={sessionExpired || !games.length} onChange={e => changeGame(e.target.value)}>
          <option value="" disabled>Выберите игру</option>
          {!sessionExpired && directory.tournaments.map(tournament => <optgroup key={tournament.id} label={tournament.name}>
            {tournament.games.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
          </optgroup>)}
        </select>
      </label>
      <span className="status" role="status">{online ? 'На связи' : 'Нет связи'}</span>
      <button className="quiet" onClick={() => void logout()}>Выйти</button>
    </header>
    <div className="layout">
      <nav aria-label="Рабочие места">
        {visible.map(area => <button key={area.id} disabled={sessionExpired} onClick={() => open(area.id)}
          aria-current={active?.id === area.id ? 'page' : undefined}>{area.title}</button>)}
      </nav>
      <main className="content">
        {failure && <p role="alert">{failure}</p>}
        {sessionExpired ? <p role="alert">Сеанс изменился. <a href="/">Открыть кабинет заново</a></p>
          : game && active ? <active.view key={game.id + ':' + active.id} actor={actor}
              game={game} games={games} api={gameApi} queue={queue} jobs={jobs.filter(job => job.gameId === game.id)}
              online={online} setDirty={setDirty}/>
            : <h1>{game ? 'Рабочие места' : 'Выберите игру'}</h1>}
        {!sessionExpired && <details className="outbox">
          <summary>Отправка · {jobs.filter(pendingJob).length}</summary>
          {jobs.length === 0 ? <p>Очередь пуста.</p> : <ul>
            {jobs.slice().reverse().map(job => <li key={job.key}>
              <span>{job.label} · {labels[job.state]} {job.error && '· ' + message(job.error)}</span>
              {canRetryPhoto(job) && !sessionExpired && games.some(game => game.id === job.gameId) &&
                <button onClick={() => void retryPhoto(job)}>Повторить отправку</button>}
              {!pendingJob(job) && <button className="quiet"
                onClick={() => void removeJob(job)}>Убрать</button>}
            </li>)}
          </ul>}
        </details>}
      </main>
    </div>
  </>;
}
