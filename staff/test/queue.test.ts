import { describe, expect, it, vi } from 'vitest';
import { IDBFactory } from 'fake-indexeddb';
import { ApiError, json, pendingOperation, StaffApi } from '../src/api';
import { message } from '../src/messages';
import { OutboxStore } from '../src/outbox-store';
import type { CaptureDraft } from '../src/ports';
import { advance, OperationQueue, type Job } from '../src/queue';

const draft: CaptureDraft = { key: 'same-key',
  scan: { qrToken: 'qr', imageBase64: 'AA==', imageMediaType: 'image/png', url: 'data:image/png;base64,AA==' } };
const job: Job = {
  actorId: 'olga', gameId: 'game-2', key: 'same-key', service: 'intake', path: '/receipts',
  state: 'queued', body: { gameId: 'game-2', qrToken: draft.scan.qrToken, imageBase64: draft.scan.imageBase64,
    imageMediaType: draft.scan.imageMediaType, legibilityConfirmed: true }, label: 'Бланк', createdAt: 0,
};
const response = (body: unknown, init?: ResponseInit) => new Response(JSON.stringify(body), init);
const mock = () => ({
  submit: vi.fn(async () => response({ id: 'receipt-1' })),
  read: vi.fn(async () => ({ status: 'Completed', resourceId: 'receipt-1' })) as any,
});

describe('outbox', () => {
  it('isolates capture drafts by user and game and atomically replaces a draft with an outgoing command', async () => {
    const factory = new IDBFactory();
    const store = new OutboxStore(factory);
    await store.saveDraft('olga', 'game-2', draft);
    expect(await store.loadDrafts('other', 'game-2')).toEqual([]);
    expect(await store.loadDrafts('olga', 'another-game')).toEqual([]);
    const reopened = new OutboxStore(factory);
    expect(await reopened.loadDrafts('olga', 'game-2')).toEqual([draft]);
    const queue = new OperationQueue({ ...mock(), actorId: 'olga' }, reopened);
    const pending = await queue.enqueue('game-2', 'Снимок', job, true);
    expect(await store.loadDrafts('olga', 'game-2')).toEqual([]);
    expect(await queue.list()).toHaveLength(1);
    await store.saveDraft('olga', 'game-2', { ...draft, key: 'newer-capture' });
    expect(await store.update(pending, { ...pending, state: 'done', body: undefined })).toBe(true);
    expect((await store.loadDrafts('olga', 'game-2'))[0]?.key).toBe('newer-capture');
  });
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
    expect(server.read).toHaveBeenLastCalledWith('intake', '/operations/server-1', expect.anything(), job.gameId);
    expect((await advance(accepted, server)).resultId).toBe('receipt-1');
    server.read.mockResolvedValueOnce({ status: 'Failed', lastError: 'ASSIGNMENT_EXPIRED' });
    expect(await advance(accepted, server)).toMatchObject({ state: 'conflict', error: 'ASSIGNMENT_EXPIRED' });
    server.read.mockRejectedValueOnce(new ApiError(404, 'MISSING'));
    expect(await advance(accepted, server)).toMatchObject({
      state: 'queued', operation: undefined, gameId: job.gameId, key: job.key, body: job.body,
    });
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

it('uses compare-and-swap for the original capture, preview metadata and its atomic promotion', async () => {
  const factory = new IDBFactory();
  const first = new OutboxStore(factory), second = new OutboxStore(factory);
  const actor = job.actorId, game = job.gameId;
  const replacement = { ...draft, key: 'different-key', scan: { ...draft.scan, qrToken: 'other' } };
  const results = await Promise.all([first.saveDraft(actor, game, draft), second.saveDraft(actor, game, replacement)]);
  expect(results).toEqual([true, true]);
  expect(await second.loadDrafts(actor, game)).toEqual(expect.arrayContaining([draft, replacement]));
  expect(await first.saveDraft(actor, game, { ...draft, scan: replacement.scan }, draft.key)).toBe(false);
  expect(await first.saveDraft(actor, game, draft)).toBe(false);

  expect(await first.saveDraft(actor, game, { ...draft, validationError: 'RETAKE_CONFLICT' }, draft.key)).toBe(true);
  expect(await second.saveDraft(actor, game, { ...draft, blank: { blankId: 'b', taskNumber: '1', teamId: 't' } }, draft.key)).toBe(false);
  expect(await second.loadDrafts(actor, game)).toEqual(expect.arrayContaining([
    { ...draft, localVersion: 1, validationError: 'RETAKE_CONFLICT' }, replacement,
  ]));
  await expect(second.create(job, true)).rejects.toMatchObject({ code: 'STALE_DRAFT' });
  expect(await first.saveDraft(actor, game, draft, draft.key, 1)).toBe(true);
  await expect(second.create({ ...job, body: { ...job.body, imageBase64: 'DIFFERENT' } }, true))
    .rejects.toMatchObject({ code: 'STALE_DRAFT' });
  expect(await first.loadDrafts(actor, game)).toEqual(expect.arrayContaining([
    { ...draft, localVersion: 2 }, replacement,
  ]));
  expect(await first.list(actor)).toEqual([]);

  const entries = await Promise.all([first.create(job, true), second.create(job, true)]);
  expect(entries[0]).toEqual(entries[1]);
  expect(await first.loadDrafts(actor, game)).toEqual([replacement]);
  expect(await second.saveDraft(actor, game, draft, draft.key, 2)).toBe(false);
  expect(await first.saveDraft(actor, game, replacement)).toBe(false);
  expect(await second.clearDraft(actor, game, draft.key)).toBe(false);
  expect(await first.loadDrafts(actor, game)).toEqual([replacement]);
  await expect(second.create({ ...job, gameId: 'different-game' }, true))
    .rejects.toMatchObject({ code: 'IDEMPOTENCY_KEY_REUSED' });
  expect(await first.list(actor)).toHaveLength(1);
});

it('checks the original retake selection before promoting its photo', async () => {
  const store = new OutboxStore(new IDBFactory());
  const retake = { id: 'r1', checkId: 'c1', receiptId: 'receipt-1', blankId: 'blank-1', teamId: 'team',
    taskNumber: '1', requiresApproval: false, approved: false, imageVersion: 1 };
  const capture = { ...draft, retake };
  expect(await store.saveDraft(job.actorId, job.gameId, capture)).toBe(true);
  const command = { ...job, path: '/receipts/' + retake.receiptId + '/retakes',
    body: { qrToken: draft.scan.qrToken, imageBase64: draft.scan.imageBase64,
      imageMediaType: draft.scan.imageMediaType, legibilityConfirmed: true, checkId: retake.checkId, retakeId: retake.id } };
  await expect(store.create({ ...command, body: { ...command.body, retakeId: 'r2' } }, true))
    .rejects.toMatchObject({ code: 'STALE_DRAFT' });
  await expect(store.create(job, true)).rejects.toMatchObject({ code: 'STALE_DRAFT' });
  expect(await store.loadDrafts(job.actorId, job.gameId)).toEqual([capture]);
  expect(await store.create(command, true)).toEqual(command);
  expect(await store.loadDrafts(job.actorId, job.gameId)).toEqual([]);
});

it('does not rewind, overwrite or resurrect an operation after another tab completes it', async () => {
  const factory = new IDBFactory();
  const first = new OutboxStore(factory), second = new OutboxStore(factory);
  await first.saveDraft(job.actorId, job.gameId, draft);
  await first.create(job, true);
  const old = (await first.list(job.actorId))[0];
  expect(await second.update(old, { ...old, operation: '/operations/one', state: 'accepted' })).toBe(true);
  const accepted = (await second.list(job.actorId))[0];
  expect(await first.create(job, true)).toEqual(accepted);
  expect(await first.update(old, { ...old, state: 'conflict' })).toBe(false);
  expect(await first.delete(old)).toBe(false);
  expect(await second.update(accepted, { ...accepted, state: 'done', body: undefined, resultId: 'receipt' })).toBe(true);
  const done = (await second.list(job.actorId))[0];
  expect(await first.create(job, true)).toEqual(done);
  expect(await first.update(accepted, { ...accepted, state: 'conflict' })).toBe(false);
  expect(await first.update(done, { ...done, state: 'queued' })).toBe(false);
  expect(await first.delete(accepted)).toBe(false);
  expect(await second.delete(done)).toBe(true);
  const newDraft = { ...draft, key: 'new-capture' };
  expect(await second.saveDraft(job.actorId, job.gameId, newDraft)).toBe(true);
  await expect(first.create(job, true)).rejects.toMatchObject({ code: 'STALE_DRAFT' });
  expect(await first.update(accepted, { ...accepted, state: 'done' })).toBe(false);
  expect(await first.list(job.actorId)).toEqual([]);
  expect(await second.loadDrafts(job.actorId, job.gameId)).toEqual([newDraft]);
});

it.each([2, 3])('migrates an existing version-%s database without changing unconfirmed photos or outgoing commands', async version => {
  const factory = new IDBFactory();
  const name = 'existing-cabinet';
  const old = await new Promise<IDBDatabase>((resolve, reject) => {
    const request = factory.open(name, version);
    request.onupgradeneeded = () => {
      const operations = request.result.createObjectStore('operations', { keyPath: 'key' });
      operations.createIndex('actor', 'actorId');
      const drafts = request.result.createObjectStore('drafts');
      if (version === 3) drafts.createIndex('scope', 'scope');
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  await new Promise<void>((resolve, reject) => {
    const transaction = old.transaction(['operations', 'drafts'], 'readwrite');
    transaction.objectStore('operations').put({ ...job, key: 'pending-command' });
    transaction.objectStore('drafts').put(draft, JSON.stringify([job.actorId, job.gameId]));
    transaction.objectStore('drafts').put({ ...draft, key: 'other', localVersion: 3, validationError: 'RETAKE_CONFLICT' },
      JSON.stringify([job.actorId, 'other-game']));
    transaction.oncomplete = () => resolve();
    transaction.onerror = () => reject(transaction.error);
  });
  old.onversionchange = () => old.close();
  const upgraded = new OutboxStore(factory, name);
  expect(await upgraded.loadDrafts(job.actorId, job.gameId)).toEqual([draft]);
  expect(await upgraded.loadDrafts(job.actorId, 'other-game')).toEqual([
    { ...draft, key: 'other', localVersion: 3, validationError: 'RETAKE_CONFLICT' },
  ]);
  const second = { ...draft, key: 'new-photo' };
  expect(await upgraded.saveDraft(job.actorId, job.gameId, second)).toBe(true);
  expect(await upgraded.loadDrafts(job.actorId, job.gameId)).toEqual(expect.arrayContaining([draft, second]));
  await upgraded.create(job, true);
  expect(await upgraded.loadDrafts(job.actorId, job.gameId)).toEqual([second]);
  expect(await upgraded.list(job.actorId)).toEqual(expect.arrayContaining([{ ...job, key: 'pending-command' }, job]));
  await expect(new Promise((resolve, reject) => {
    const request = factory.open(name, version);
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  })).rejects.toMatchObject({ name: 'VersionError' });
});

it('does not erase a photo on an incomplete or malformed operation response', async () => {
  const api = mock();
  const pendingHeader = { 'Operation-Location': '/operations/pending', 'Operation-Status': 'Compensating' };
  api.submit.mockResolvedValueOnce(response({ error: 'transient' }, { status: 409, headers: pendingHeader }));
  const accepted = await advance(job, api);
  expect(accepted).toMatchObject({ state: 'accepted', operation: '/operations/pending', body: job.body });
  api.read.mockRejectedValueOnce(new ApiError(403, 'GAME_ACCESS_DENIED'));
  expect(await advance(accepted, api)).toEqual({ ...accepted, error: 'GAME_ACCESS_DENIED' });
  api.read.mockResolvedValueOnce({ status: 'Completed' });
  expect(await advance(accepted, api)).toBe(accepted);
  expect(await advance(accepted, api)).toMatchObject({ state: 'done', resultId: 'receipt-1', body: undefined });

  api.submit.mockResolvedValueOnce(response({}, { status: 202 }));
  expect(await advance(job, api)).toBe(job);
  api.submit.mockResolvedValueOnce(response({}, { status: 202, headers: { 'Operation-Location': '/not-an-operation' } }));
  expect(await advance(job, api)).toBe(job);
  api.submit.mockResolvedValueOnce(response({ id: 'not-proof' }, { headers: { 'Operation-Status': 'Failed' } }));
  expect(await advance(job, api)).toBe(job);
  api.submit.mockResolvedValueOnce(new Response(null, { status: 204 }));
  expect(await advance(job, api)).toBe(job);
  api.submit.mockResolvedValueOnce(response({ notId: 'malformed-success' }));
  expect(await advance(job, api)).toBe(job);
  expect(pendingOperation(response({}, { status: 200 }))).toBeNull();
});

it('replays a missing operation with the identical original key and photo even when the response is empty', async () => {
  const server = vi.fn<typeof fetch>()
    .mockResolvedValueOnce(new Response(null, { status: 404 }))
    .mockResolvedValueOnce(response({ id: 'receipt' }));
  const api = new StaffApi(job.actorId, server);
  const accepted = { ...job, state: 'accepted' as const, operation: '/operations/lost-id' };
  const replay = await advance(accepted, api);
  expect(replay).toMatchObject({ state: 'queued', key: job.key, body: job.body, operation: undefined });
  expect((await advance(replay, api)).state).toBe('done');
  expect(server.mock.calls[1][1]?.body).toBe(JSON.stringify(job.body));
  expect(new Headers(server.mock.calls[1][1]?.headers).get('Idempotency-Key')).toBe(job.key);
  await expect(json(new Response('offline-proxy', { status: 502 }))).rejects.toMatchObject({ status: 502, code: 'REQUEST_FAILED' });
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
