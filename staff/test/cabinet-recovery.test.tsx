import 'fake-indexeddb/auto';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { IDBFactory } from 'fake-indexeddb';
import { afterEach, expect, it, vi } from 'vitest';
import { StaffApp, type Area } from '../src/app';
import { ApiError, StaffApi } from '../src/api';
import { OutboxStore } from '../src/outbox-store';
import { advance, canRetryPhoto, OperationQueue, type Job } from '../src/queue';

const game = { id: 'g', name: 'Игра А', teams: [], tasks: [] };
const second = { ...game, id: 'other', name: 'Игра Б' };
const directory = (...games: typeof game[]) => ({ tournaments: [{ id: 't', name: 'Финал', games }] });
const answer = (body: unknown, status = 200) => Response.json(body, { status });
const area: Area = { id: 'checker', role: 'checker', title: 'Проверка',
  view: ({ game }) => <h1>{game.name} · рабочая карточка</h1> };
const photo: Job = { key: 'photo', actorId: 'audit', gameId: 'g', service: 'intake', path: '/receipts',
  label: 'Снимок', state: 'queued', createdAt: 0, body: { gameId: 'g', qrToken: 'qr',
    imageBase64: 'AA==', imageMediaType: 'image/jpeg', legibilityConfirmed: true } };

afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.restoreAllMocks(); sessionStorage.clear(); });

async function renderReadyCabinet() {
  const listen = vi.spyOn(window, 'addEventListener');
  render(<StaffApp areas={[area]}/>);
  await screen.findByText('Игра А · рабочая карточка');
  // The heading may be committed before the passive effect installs its focus listener.
  await waitFor(() => expect(listen).toHaveBeenCalledWith('focus', expect.any(Function)));
}

it('keeps the automatically selected game when access to a second game is granted', async () => {
  let available = directory(game);
  const actor = { id: 'auto-selection', roles: ['checker'] };
  vi.stubGlobal('fetch', vi.fn(async (path: string) => path === '/api/session' ? answer(actor) : answer(available)));
  await renderReadyCabinet();
  available = directory(game, second);
  fireEvent.focus(window);
  await screen.findByRole('option', { name: 'Игра Б' });
  expect(screen.getByText('Игра А · рабочая карточка')).toBeDefined();
  expect(sessionStorage.getItem('staff-game:' + actor.id)).toBe('g');
});

it('binds every directory refresh to the expected account and invalidates a switched session', async () => {
  let replacement = false;
  const actor = { id: 'directory-owner', roles: ['checker'] };
  const fetcher = vi.fn(async (path: string, init?: RequestInit) => {
    if (path === '/api/session') return answer(actor);
    expect(new Headers(init?.headers).get('X-Staff-Actor')).toBe(actor.id);
    return replacement ? answer({ code: 'SESSION_CHANGED' }, 409) : answer(directory(game));
  });
  vi.stubGlobal('fetch', fetcher);
  await renderReadyCabinet();
  replacement = true;
  fireEvent.focus(window);
  await screen.findByText(/Сеанс изменился/);
  expect(screen.queryByRole('option', { name: 'Игра А' })).toBeNull();
  expect(screen.queryByRole('option', { name: 'Игра Б' })).toBeNull();
});

it.each(['INTAKE_CLOSED', 'TEAM_NOT_ADMITTED'])('keeps the exact definitively rejected first photo retryable for %s', async code => {
  const rejected = await advance(photo, { submit: vi.fn(async () => answer({ code }, 409)), read: vi.fn() });
  expect(rejected.state).toBe('conflict');
  expect(rejected.body).toEqual(photo.body);
  expect(canRetryPhoto(rejected)).toBe(true);
  expect(canRetryPhoto({ ...rejected, body: { ...photo.body, gameId: 'another' } })).toBe(false);
  expect(canRetryPhoto({ ...rejected, error: 'GAME_ACCESS_DENIED' })).toBe(false);
  const store = new OutboxStore(new IDBFactory());
  await store.create(rejected);
  const client = { actorId: photo.actorId, submit: vi.fn(async () => answer({ id: 'receipt' })), read: vi.fn() };
  const queue = new OperationQueue(client, store);
  expect(await queue.retryPhoto(rejected)).toBe(true);
  const [replacement] = await queue.list();
  expect(replacement.key).not.toBe(photo.key);
  expect(replacement.body).toEqual(photo.body);
  expect(replacement.state).toBe('queued');
  expect(await queue.retryPhoto(rejected)).toBe(false);
  await queue.flush();
  expect(client.submit.mock.calls[0][0]).toMatchObject({ key: replacement.key, body: photo.body });
  expect((await queue.list())[0].state).toBe('done');
});

it('replays a denied photo with the same key and bytes after access is restored', async () => {
  const submit = vi.fn(async () => answer({ id: 'receipt' }));
  submit.mockResolvedValueOnce(answer({ code: 'GAME_ACCESS_DENIED' }, 403));
  const client = { actorId: photo.actorId, submit, read: vi.fn() };
  const denied = await advance(photo, client);
  expect(denied).toEqual({ ...photo, error: 'GAME_ACCESS_DENIED' });
  expect(canRetryPhoto(denied)).toBe(false);
  const done = await advance(denied, client);
  expect(done).toMatchObject({ state: 'done', key: photo.key, resultId: 'receipt' });
  expect(done.error).toBeUndefined();
  expect(submit.mock.calls[0][0]).toMatchObject({ key: photo.key, body: photo.body });
  expect(submit.mock.calls[1][0]).toMatchObject({ key: photo.key, body: photo.body });
});

it('recovers a stored legacy access conflict and preserves an accepted operation while its status is denied', async () => {
  const store = new OutboxStore(new IDBFactory());
  await store.create({ ...photo, state: 'conflict', error: 'GAME_ACCESS_DENIED' });
  const client = { actorId: photo.actorId, submit: vi.fn(async () => answer({ id: 'receipt' })), read: vi.fn() };
  const queue = new OperationQueue(client, store);
  await queue.remove((await queue.list())[0]);
  await queue.flush();
  expect((await queue.list())[0]).toMatchObject({ state: 'queued', key: photo.key, body: photo.body });
  await queue.flush();
  expect((await queue.list())[0]).toMatchObject({ state: 'done', key: photo.key });

  const accepted: Job = { ...photo, state: 'accepted', operation: '/operations/accepted' };
  client.read.mockRejectedValueOnce(new ApiError(403, 'GAME_ACCESS_DENIED'));
  const denied = await advance(accepted, client);
  expect(denied).toEqual({ ...accepted, error: 'GAME_ACCESS_DENIED' });
  client.read.mockResolvedValueOnce({ status: 'Running' });
  expect(await advance(denied, client)).toEqual({ ...accepted, error: undefined });
});

it('sets an upper bound on read and artifact requests while preserving caller cancellation', async () => {
  const signals: AbortSignal[] = [];
  const send = vi.fn(async (_: RequestInfo | URL, init?: RequestInit) => {
    signals.push(init!.signal!);
    return answer({ id: 'result' });
  });
  const api = new StaffApi('checker', send).forGame('g');
  await api.artifact('intake', '/receipts/receipt/image');
  await api.read('review', '/checks/check');
  const caller = new AbortController();
  await api.artifact('intake', '/receipts/receipt/image', caller.signal);
  expect(signals.every(signal => signal instanceof AbortSignal)).toBe(true);
  expect(signals[2]).not.toBe(caller.signal);
  caller.abort();
  expect(signals[2].aborted).toBe(true);
});

it('cannot delete a previous account’s image after a session replacement, even before a periodic check', async () => {
  const actorId = 'old-owner-of-image';
  const key = 'old-image';
  const store = new OutboxStore();
  await store.create({ ...photo, actorId, key, state: 'conflict', error: 'QR_MISMATCH', label: 'Старый снимок' });
  let current = actorId;
  vi.stubGlobal('fetch', vi.fn(async (path: string) => path === '/api/session'
    ? answer({ id: current, roles: ['checker'] }) : answer(directory(game))));
  vi.spyOn(window, 'confirm').mockReturnValue(true);
  render(<StaffApp areas={[area]}/>);
  await screen.findByText(/Старый снимок/);
  current = 'new-account';
  fireEvent.click(screen.getByRole('button', { name: 'Убрать', hidden: true }));
  await screen.findByText(/Сеанс изменился/);
  expect(screen.queryByText(/Старый снимок/)).toBeNull();
  expect(screen.queryByRole('button', { name: 'Убрать', hidden: true })).toBeNull();
  expect((await store.list(actorId)).some(item => item.key === key)).toBe(true);
});
