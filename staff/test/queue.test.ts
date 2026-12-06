import { describe, expect, it, vi } from 'vitest';
import { IDBFactory } from 'fake-indexeddb';
import { ApiError, json, StaffApi } from '../src/api';
import { message } from '../src/messages';
import { OutboxStore } from '../src/outbox-store';
import { advance, OperationQueue, type Job } from '../src/queue';

const job: Job = {
  actorId: 'olga', gameId: 'game-2', key: 'same-key', service: 'intake', path: '/receipts',
  state: 'queued', body: { photo: 'original' }, label: 'Бланк', createdAt: 0,
};
const response = (body: unknown, init?: ResponseInit) => new Response(JSON.stringify(body), init);
const mock = () => ({
  submit: vi.fn(async () => response({ id: 'receipt-1' })),
  read: vi.fn(async () => ({ status: 'Completed', resourceId: 'receipt-1' })) as any,
});

describe('outbox', () => {
  it('reloads by account, repeats the same command after an interruption, and stores no body on completion', async () => {
    const factory = new IDBFactory();
    const client = { ...mock(), actorId: 'olga' };
    const store = new OutboxStore(factory);
    const queue = new OperationQueue(client, store, async (_, submit) => submit());
    const notification = vi.fn();
    queue.changed.addEventListener('change', notification);
    const entry = await queue.enqueue(job.gameId, job.label, job);
    await queue.remove(entry);
    expect(await store.list('another-user')).toEqual([]);
    client.submit.mockRejectedValueOnce(new TypeError('network'));
    await Promise.all([queue.flush(), queue.flush()]);
    expect((await queue.list())[0]).toMatchObject({ key: job.key, body: job.body, state: 'queued' });

    const reopened = new OperationQueue(client, new OutboxStore(factory));
    await reopened.flush();
    const [finished] = await reopened.list();
    expect(finished).toMatchObject({ state: 'done', resultId: 'receipt-1' });
    expect(finished.body).toBeUndefined();
    expect(client.submit.mock.calls[0][0]).toEqual(client.submit.mock.calls[1][0]);
    expect(notification).toHaveBeenCalled();
    await reopened.remove(finished);
    expect(await reopened.list()).toEqual([]);
  });

  it('polls a durable operation and exposes conflicts without switching identity', async () => {
    const server = mock();
    server.submit.mockResolvedValueOnce(response({}, { status: 202, headers: {
      'Operation-Location': '/operations/server-1', 'Operation-Status': 'AwaitingCheckpoint',
    } }));
    const accepted = await advance(job, server);
    expect(accepted.state).toBe('accepted');
    server.read.mockResolvedValueOnce({ status: 'Running' });
    expect(await advance(accepted, server)).toEqual(accepted);
    expect((await advance(accepted, server)).resultId).toBe('receipt-1');
    server.read.mockResolvedValueOnce({ status: 'Failed', lastError: 'ASSIGNMENT_EXPIRED' });
    expect(await advance(accepted, server)).toMatchObject({ state: 'conflict', error: 'ASSIGNMENT_EXPIRED' });
    server.read.mockRejectedValueOnce(new ApiError(404, 'MISSING'));
    expect(await advance(accepted, server)).toMatchObject({ state: 'queued', operation: undefined });
    server.submit.mockResolvedValueOnce(response({ code: 'SESSION_CHANGED' }, { status: 409 }));
    expect(await advance(job, server)).toBe(job);
    server.submit.mockResolvedValueOnce(response({ code: 'REVISION_CONFLICT' }, { status: 409 }));
    expect(await advance(job, server)).toMatchObject({ state: 'conflict', error: 'REVISION_CONFLICT' });
    server.submit.mockResolvedValueOnce(response({ code: 'ERROR' }, { status: 503 }));
    expect(await advance(job, server)).toBe(job);
  });
});

it('forwards operation parameters through the authorized same-origin API', async () => {
  const send = vi.fn<typeof fetch>().mockImplementation(async () => response({ id: '1' }));
  const api = new StaffApi('olga', send);
  expect(await api.command({ ...job, token: 'lease', method: 'PUT' })).toEqual({ id: '1' });
  const [path, options] = send.mock.calls[0];
  expect(path).toBe('/api/intake/receipts');
  expect(new Headers(options?.headers).get('X-Staff-Actor')).toBe('olga');
  expect(new Headers(options?.headers).get('Assignment-Token')).toBe('lease');
  expect(new Headers(options?.headers).get('Idempotency-Key')).toBe(job.key);
  expect(new Headers(options?.headers).get('X-Staff-Game')).toBe(job.gameId);
  expect(await api.forGame('visible').read('intake', '/receipts/1')).toEqual({ id: '1' });
  expect(new Headers(send.mock.calls[1][1]?.headers).get('X-Staff-Game')).toBe('visible');
  expect((await api.artifact('intake', '/receipts/1/image')).size).toBeGreaterThan(0);
  expect(await json(new Response(null, { status: 204 }))).toBeUndefined();
  await expect(json(response({ code: 'INACCESSIBLE' }, { status: 403 }))).rejects.toMatchObject({ code: 'INACCESSIBLE' });
  expect(message(new ApiError(409, 'ASSIGNMENT_EXPIRED'))).toMatch(/истёк/);
  expect(message('UNKNOWN')).toMatch(/UNKNOWN/);
  expect(message(null)).toMatch(/подключение/);
});

it('calls the browser fetch without using the API client as its receiver', async () => {
  const browserFetch = vi.fn(function (this: unknown) {
    expect(this).toBeUndefined();
    return Promise.resolve(response({ count: 1 }));
  });
  vi.stubGlobal('fetch', browserFetch);
  try {
    const api = new StaffApi('olga');
    expect(await api.read('review', '/review-queues')).toEqual({ count: 1 });
  } finally { vi.unstubAllGlobals(); }
});

it('replays a pending assignment with the original key until the allocated card is returned', async () => {
  const send = vi.fn<typeof fetch>()
    .mockResolvedValueOnce(response({ operationId: 'work' }, { status: 202, headers: {
      'Operation-Location': '/operations/work', 'Operation-Status': 'Running',
    } }))
    .mockResolvedValueOnce(response({ id: 'assignment' }, { headers: { 'Operation-Status': 'Completed' } }));
  const api = new StaffApi('olga', send).forGame('g');
  expect(await api.command({ service: 'review', path: '/checks/next', body: { gameId: 'g' } }))
    .toEqual({ id: 'assignment' });
  expect(send).toHaveBeenCalledTimes(2);
  const [first, last] = send.mock.calls.map(([, options]) => options);
  expect(new Headers(first?.headers).get('Idempotency-Key')).toBe(new Headers(last?.headers).get('Idempotency-Key'));
  expect(first?.body).toBe(last?.body);
});

it('allows only one pending disposition per lease across tabs', async () => {
  const factory = new IDBFactory();
  const first = new OutboxStore(factory), second = new OutboxStore(factory);
  const assignment = { ...job, service: 'review' as const, key: 'verdict', path: '/checks/c/verdict', token: 'lease', body: { verdict: 'correct' } };
  const results = await Promise.allSettled([first.create(assignment),
    second.create({ ...assignment, key: 'release', path: '/checks/c/release', body: undefined })]);
  expect(results.filter(result => result.status === 'fulfilled')).toHaveLength(1);
  expect(results.find(result => result.status === 'rejected')).toMatchObject({ reason: { code: 'ASSIGNMENT_ACTION_PENDING' } });
  expect(await first.list(job.actorId)).toHaveLength(1);
});

it.each([401, 409])('invalidates the whole session after status %i and retains queued data', async status => {
  const send = vi.fn<typeof fetch>().mockResolvedValueOnce(response({ code: 'SESSION_CHANGED' }, { status }));
  const expired = vi.fn();
  const api = new StaffApi(job.actorId, send, undefined, expired);
  expect(await advance(job, api.forGame(job.gameId))).toEqual(job);
  expect(expired).toHaveBeenCalledTimes(1);
  expect(await advance(job, api)).toEqual(job);
  expect(send).toHaveBeenCalledTimes(1);
});

it('atomically replaces one definitively rejected photo across tabs without resurrecting stale records', async () => {
  const factory = new IDBFactory();
  const first = new OutboxStore(factory), second = new OutboxStore(factory);
  const rejected: Job = { ...job, path: '/receipts/receipt/retakes', state: 'conflict',
    error: 'RETAKE_APPROVAL_REQUIRED', body: { qrToken: 'qr', imageBase64: 'cGhvdG8=',
      imageMediaType: 'image/jpeg', legibilityConfirmed: true, retakeId: 'r', checkId: 'c' } };
  await first.create(rejected);
  expect(await Promise.all([first.retryPhoto(rejected, 'new-1', 1),
    second.retryPhoto(rejected, 'new-2', 1)])).toEqual(expect.arrayContaining([true, false]));
  const entries = await first.list(job.actorId);
  expect(entries).toHaveLength(1);
  expect(entries[0]).toMatchObject({ state: 'queued', body: rejected.body });
  expect(entries[0].key).not.toBe(rejected.key);
  expect(await second.update(rejected, { ...rejected, state: 'done' })).toBe(false);
  expect(await second.delete(rejected)).toBe(false);
});
