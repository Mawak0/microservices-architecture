import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { IDBFactory } from 'fake-indexeddb';
import { ApiError, type Command } from '../src/api';
import { OutboxStore } from '../src/outbox-store';
import type { CaptureDraft } from '../src/ports';
import { StaffApp, type Workstation } from '../src/app';
import { Lookup } from '../src/observer/lookup';
import { Printing } from '../src/observer/print';
import { Exceptions } from '../src/observer/manual';
import { ScanWorkplace } from '../src/observer/scan-workplace';
import { frame, readScan } from '../src/observer/camera';

vi.mock('../src/observer/camera', () => ({ frame: vi.fn(), readScan: vi.fn(), dataUrl: vi.fn(async () => 'data:image/png;base64,AA==') }));
const scan = { qrToken: 'original-qr', imageBase64: 'AA==', imageMediaType: 'image/png' as const, url: 'data:image/png;base64,AA==' };
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.restoreAllMocks(); vi.resetAllMocks(); sessionStorage.clear(); });
const page = (items: object[]) => ({ items, nextOffset: null });

function context(role = 'observer', online = true) {
  const api = {
    read: vi.fn(async (_, path: string) => {
      if (path.startsWith('/retakes')) return page([{ id: 'retake', checkId: 'check', receiptId: 'receipt',
        blankId: 'blank', teamId: 'team', taskNumber: '3', requiresApproval: true, approved: true, imageVersion: 1 }]);
      if (path.startsWith('/checks/search')) return page([{ id: 'check', receiptId: 'receipt', gameId: 'game', teamId: 'team', taskNumber: '3' }]);
      if (path.endsWith('/appeal-availability')) return { allowed: true, remaining: 2 };
      if (path.startsWith('/receipts')) return page([{ id: 'receipt', blankId: 'blank', teamId: 'team', taskNumber: '3', acceptedAt: '2026-11-22T12:00:00Z' }]);
      if (path.startsWith('/blanks')) return page([{ id: 'blank', number: 1, taskNumber: '3' }]);
      if (path.startsWith('/print-jobs')) return page([{ id: 'print-1', status: 'completed' }]);
      if (path.startsWith('/kits?')) return page([{ id: 'kit' }]);
      return { id: 'kit', blankIds: ['blank'] };
    }),
    command: vi.fn(async (_spec: Command) => ({ blankId: 'blank', teamId: 'team', taskNumber: '3', modifier: { kind: 'add', value: 3 } })),
    artifact: vi.fn(async () => new Blob(['%PDF'])),
  };
  const store = new OutboxStore(new IDBFactory());
  const queue = { enqueue: vi.fn(async (gameId: string, label: string, command: Command, consume = false) =>
    store.create({ ...command, key: command.key ?? crypto.randomUUID(), actorId: 'alice', gameId, label,
      state: 'queued', createdAt: Date.now() }, consume)), flush: vi.fn(async () => {}) };
  const drafts = {
    loadDrafts: vi.fn(store.loadDrafts.bind(store)),
    saveDraft: vi.fn(store.saveDraft.bind(store)),
    clearDraft: vi.fn(store.clearDraft.bind(store)),
  };
  const value = { actor: { id: 'alice', roles: [role] },
    game: { id: 'game', name: 'Бонусы', tasks: [{ id: 'task', number: '3' }],
      teams: [{ id: 'team', name: 'Вектор' }], capabilities: { modifiersAllowed: true } },
    api, queue, drafts, jobs: [], online, setDirty: vi.fn(), setCaptureUnsafe: vi.fn() };
  return { props: value as unknown as Workstation, api, queue, drafts, store };
}
const file = () => new File(['fake'], 'form.png', { type: 'image/png' });
const choosePhoto = async () => {
  await waitFor(() => expect((screen.getByLabelText('Загрузить фото') as HTMLInputElement).disabled).toBe(false));
  fireEvent.change(screen.getByLabelText('Загрузить фото'), { target: { files: [file()] } });
};

it('uses the final uploaded photo and sends it once after a single confirmation', async () => {
  const { props, api, queue } = context();
  vi.mocked(readScan).mockResolvedValue(scan);
  render(<ScanWorkplace {...props}/>);
  await choosePhoto();
  await screen.findByText(/Вектор · задача 3/);
  expect(api.command).toHaveBeenCalledWith(expect.objectContaining({ path: '/receipts/preview' }));
  expect(queue.enqueue).not.toHaveBeenCalled();
  const send = screen.getByRole('button', { name: /Снимок чёткий/ });
  fireEvent.click(send);
  fireEvent.click(send);
  await waitFor(() => expect(queue.enqueue).toHaveBeenCalledTimes(1));
  expect(queue.enqueue.mock.calls[0][2]).toMatchObject({ path: '/receipts',
    body: { gameId: 'game', qrToken: scan.qrToken, imageBase64: scan.imageBase64, legibilityConfirmed: true } });
  await waitFor(() => expect(queue.flush).toHaveBeenCalled());
  expect(screen.queryByAltText('Снимок для отправки')).toBeNull();
});

it('stages a requested retake offline and rejects an unreadable photo', async () => {
  const { props, queue, api } = context('observer', false);
  vi.mocked(readScan).mockRejectedValueOnce(new ApiError(422, 'QR_UNREADABLE')).mockResolvedValue(scan);
  render(<ScanWorkplace {...props}/>);
  await screen.findByRole('option', { name: /Вектор/ });
  fireEvent.change(screen.getByLabelText('Пересъёмка'), { target: { value: 'retake' } });
  await choosePhoto();
  expect(await screen.findByRole('alert')).toBeDefined();
  await choosePhoto();
  const send = await screen.findByRole<HTMLButtonElement>('button', { name: /Снимок чёткий/ });
  await waitFor(() => expect(send.disabled).toBe(false));
  fireEvent.click(send);
  await waitFor(() => expect(queue.enqueue).toHaveBeenCalled());
  expect(queue.enqueue.mock.calls[0][2]).toMatchObject({ path: '/receipts/receipt/retakes',
    body: { checkId: 'check', retakeId: 'retake' } });
  expect(api.command).not.toHaveBeenCalled();
  expect(queue.flush).not.toHaveBeenCalled();
});

it('captures from a live camera and stops tracks when leaving', async () => {
  const { props } = context();
  const stop = vi.fn();
  Object.defineProperty(navigator, 'mediaDevices', { configurable: true, value: {
    enumerateDevices: async () => [{ kind: 'videoinput', deviceId: '1', label: 'Сканер' }, { kind: 'videoinput', deviceId: '2' }],
    getUserMedia: async () => ({ getTracks: () => [{ stop }] }),
  } });
  vi.mocked(frame).mockResolvedValue(file());
  vi.mocked(readScan).mockResolvedValue(scan);
  vi.spyOn(window, 'confirm').mockReturnValue(true);
  const { unmount } = render(<ScanWorkplace {...props}/>);
  fireEvent.click(screen.getByText('Включить камеру'));
  const capture = await screen.findByRole<HTMLButtonElement>('button', { name: 'Снять бланк' });
  await waitFor(() => expect(capture.disabled).toBe(false));
  fireEvent.click(capture);
  const send = await screen.findByRole<HTMLButtonElement>('button', { name: 'Снимок чёткий — отправить' });
  await waitFor(() => expect(send.disabled).toBe(false));
  fireEvent.click(screen.getByText('Снять заново'));
  unmount();
  expect(stop).toHaveBeenCalledTimes(1);
});

it('finds the answer and requests an appeal only after confirmation', async () => {
  const { props, queue } = context();
  vi.spyOn(window, 'confirm').mockReturnValueOnce(false).mockReturnValueOnce(true);
  render(<Lookup {...props}/>);
  fireEvent.click(await screen.findByRole('button', { name: 'Апелляция' }));
  await screen.findByText(/Доступно обращений в игре — 2/);
  fireEvent.change(screen.getByLabelText('Причина'), { target: { value: 'Проверить ответ' } });
  const submit = screen.getByRole('button', { name: 'Подать апелляцию' });
  fireEvent.click(submit);
  expect(queue.enqueue).not.toHaveBeenCalled();
  fireEvent.click(submit);
  expect(queue.enqueue.mock.calls[0][2]).toMatchObject({ path: '/appeals', body: { checkId: 'check', reason: 'Проверить ответ' } });
});

it('prepares existing material and permits additional issuance only to an administrator', async () => {
  const { props, queue } = context('admin');
  vi.spyOn(window, 'confirm').mockReturnValue(true);
  render(<Printing {...props}/>);
  fireEvent.click(screen.getByText('Отдельные бланки и условия'));
  fireEvent.change(screen.getByLabelText('Команда'), { target: { value: 'team' } });
  fireEvent.change(screen.getByLabelText('Задача'), { target: { value: 'task' } });
  fireEvent.click(await screen.findByLabelText(/№ 1/));
  fireEvent.click(screen.getByRole('button', { name: 'Подготовить PDF' }));
  await waitFor(() => expect(queue.enqueue).toHaveBeenCalledTimes(1));
  expect(queue.enqueue.mock.calls[0][2]).toMatchObject({ path: '/print-jobs', body: { blankIds: ['blank'] } });
  fireEvent.click(screen.getByText('Дополнительные бланки'));
  fireEvent.change(screen.getByLabelText('Задача для выпуска'), { target: { value: 'task' } });
  await waitFor(() => expect((screen.getByRole('button', { name: 'Выпустить дополнительные' }) as HTMLButtonElement).disabled).toBe(false));
  fireEvent.click(screen.getByRole('button', { name: 'Выпустить дополнительные' }));
  await waitFor(() => expect(queue.enqueue).toHaveBeenCalledTimes(2));
  expect(queue.enqueue.mock.calls[1][2]).toMatchObject({ path: '/blanks', body: { count: 1 } });
  expect(screen.getByRole('button', { name: 'Скачать PDF' })).toBeDefined();
});

it('downloads a checked PDF and hides additional issuance from observers', async () => {
  const { props, api, queue } = context();
  URL.createObjectURL = vi.fn(() => 'blob:pdf');
  URL.revokeObjectURL = vi.fn();
  const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
  render(<Printing {...props}/>);
  fireEvent.click(screen.getByText('Отдельные бланки и условия'));
  expect(screen.queryByRole('button', { name: 'Выпустить дополнительные' })).toBeNull();
  fireEvent.click(await screen.findByRole('button', { name: 'Скачать PDF' }));
  await waitFor(() => expect(click).toHaveBeenCalled());
  expect(api.artifact).toHaveBeenCalledWith('materials', '/print-jobs/print-1/artifact');
  fireEvent.change(screen.getByLabelText('Команда'), { target: { value: 'team' } });
  fireEvent.click(screen.getByText('Весь комплект'));
  await waitFor(() => expect(queue.enqueue).toHaveBeenCalled());
  expect(queue.enqueue.mock.calls[0][2]).toMatchObject({ body: { kitId: 'kit', blankIds: [], taskIds: [] } });
});

it('restores an unconfirmed capture after leaving the screen and requires confirmation before discarding it', async () => {
  const { props, drafts, queue, store } = context();
  vi.mocked(readScan).mockResolvedValue(scan);
  const first = render(<ScanWorkplace {...props}/>);
  await choosePhoto();
  await screen.findByText(/Вектор · задача 3/);
  expect(drafts.saveDraft).toHaveBeenCalledWith('alice', 'game', expect.objectContaining({ scan }));
  expect(queue.enqueue).not.toHaveBeenCalled();
  const key = (await store.loadDrafts('alice', 'game'))[0]!.key;
  first.unmount();
  render(<ScanWorkplace {...props}/>);
  await screen.findByAltText('Снимок для отправки');
  const confirm = vi.spyOn(window, 'confirm').mockReturnValueOnce(false).mockReturnValueOnce(true);
  fireEvent.click(screen.getByText('Снять заново'));
  expect(drafts.clearDraft).not.toHaveBeenCalled();
  fireEvent.click(screen.getByText('Снять заново'));
  await waitFor(() => expect(screen.queryByAltText('Снимок для отправки')).toBeNull());
  expect(confirm).toHaveBeenCalledTimes(2);
  expect(drafts.clearDraft).toHaveBeenCalledWith('alice', 'game', key);
});

it('does not offer aggregate printing to an observer and can open the next page of PDF jobs', async () => {
  const { props, api, queue } = context();
  const read = api.read.getMockImplementation()!;
  api.read.mockImplementation((service, path) => path.startsWith('/print-jobs')
    ? Promise.resolve(path.includes('offset=30') ? page([{ id: 'older', status: 'completed' }])
      : { items: [{ id: 'newest', status: 'completed' }], nextOffset: 30 }) : read(service, path));
  render(<Printing {...props}/>);
  fireEvent.click(screen.getByText('Отдельные бланки и условия'));
  expect((screen.getByText('Подготовить PDF') as HTMLButtonElement).disabled).toBe(true);
  fireEvent.click(screen.getByText('Подготовить PDF'));
  expect(queue.enqueue).not.toHaveBeenCalled();
  fireEvent.click(await screen.findByText('Следующие PDF'));
  await screen.findByText(/older/);
  expect(screen.getByText('Предыдущие PDF')).toBeDefined();
});

it('can reach retake requests beyond the first thirty', async () => {
  const { props, api } = context();
  const read = api.read.getMockImplementation()!;
  api.read.mockImplementation((service, path) => path.startsWith('/retakes')
    ? Promise.resolve(path.includes('offset=30') ? page([{ id: 'last', teamId: 'team', taskNumber: '99' }])
      : { items: [], nextOffset: 30 }) : read(service, path));
  render(<ScanWorkplace {...props}/>);
  fireEvent.click(await screen.findByText('Следующие пересъёмки'));
  await screen.findByRole('option', { name: /99/ });
  expect(screen.getByText('Предыдущие пересъёмки')).toBeDefined();
});

const sendButton = () => screen.getByRole<HTMLButtonElement>('button', { name: /Снимок чёткий/ });
const stored = async (store: OutboxStore) => (await store.loadDrafts('alice', 'game'))[0];
const preview = { blankId: 'blank', teamId: 'team', taskNumber: '3', modifier: { kind: 'add', value: 3 } };
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

it('restores the original bytes and key when a pending preview is abandoned and ignores its late answer', async () => {
  const { props, api, store, queue } = context();
  vi.mocked(readScan).mockResolvedValue(scan);
  const pending = deferred<typeof preview>();
  api.command.mockReturnValueOnce(pending.promise);
  const screen1 = render(<ScanWorkplace {...props}/>);
  await choosePhoto();
  await waitFor(() => expect(api.command).toHaveBeenCalledTimes(1));
  const original = await stored(store);
  expect(original?.scan).toEqual(scan);
  expect(sendButton().disabled).toBe(true);
  screen1.unmount();
  render(<ScanWorkplace {...props}/>);
  await screen.findByText(/Вектор · задача 3/);
  expect((await stored(store))?.key).toBe(original!.key);
  expect(queue.enqueue).not.toHaveBeenCalled();
  vi.spyOn(window, 'confirm').mockReturnValue(true);
  fireEvent.click(screen.getByText('Снять заново'));
  await waitFor(() => expect(screen.queryByAltText('Снимок для отправки')).toBeNull());
  await act(async () => pending.resolve({ ...preview, teamId: 'outdated' }));
  expect(await stored(store)).toBeUndefined();
  expect(queue.enqueue).not.toHaveBeenCalled();
});

it('retains a photograph through a local write failure, blocks sending, and retries the same bytes and key', async () => {
  const { props, drafts, store, queue } = context();
  vi.mocked(readScan).mockResolvedValue(scan);
  drafts.saveDraft.mockRejectedValueOnce(new DOMException('Disk full', 'QuotaExceededError'));
  render(<ScanWorkplace {...props}/>);
  await choosePhoto();
  await screen.findByText(/Снимок пока не сохранён/);
  expect(screen.getByAltText('Снимок для отправки').getAttribute('src')).toBe(scan.url);
  expect(props.setCaptureUnsafe).toHaveBeenLastCalledWith(true);
  expect(sendButton().disabled).toBe(true);
  const initial = drafts.saveDraft.mock.calls[0][2];
  fireEvent.click(screen.getByText('Повторить сохранение снимка'));
  await waitFor(() => expect(sendButton().disabled).toBe(false));
  expect(props.setCaptureUnsafe).toHaveBeenLastCalledWith(false);
  expect(await stored(store)).toMatchObject({ key: initial.key, scan });
  expect(queue.enqueue).not.toHaveBeenCalled();
  queue.enqueue.mockRejectedValueOnce(new DOMException('Quota', 'QuotaExceededError'));
  fireEvent.click(sendButton());
  await screen.findByText(/Не удалось поместить снимок в очередь/);
  expect(await stored(store)).toMatchObject({ key: initial.key, scan });
  fireEvent.click(sendButton());
  await waitFor(() => expect(screen.queryByAltText('Снимок для отправки')).toBeNull());
  expect(queue.enqueue.mock.calls.map(([, , command]) => command.key)).toEqual([initial.key, initial.key]);
  expect(await stored(store)).toBeUndefined();
});

it('persists both independently captured photos and restores them after both tabs close', async () => {
  const { props, store, drafts, queue } = context('observer', false);
  const ready = deferred<typeof scan>();
  vi.mocked(readScan).mockReturnValueOnce(ready.promise);
  const first = render(<ScanWorkplace {...props}/>);
  await choosePhoto();
  await waitFor(() => expect(readScan).toHaveBeenCalled());
  const other: CaptureDraft = { key: 'other-tab', scan: { ...scan, qrToken: 'other-qr', imageBase64: 'AQ==', url: 'data:image/png;base64,AQ==' } };
  await store.saveDraft('alice', 'game', other);
  await act(async () => ready.resolve(scan));
  await waitFor(() => expect(sendButton().disabled).toBe(false));
  const key = drafts.saveDraft.mock.calls[0][2].key;
  expect(await store.loadDrafts('alice', 'game')).toEqual(expect.arrayContaining([other, { key, scan }]));
  expect(screen.getByAltText('Снимок для отправки').getAttribute('src')).toBe(scan.url);
  first.unmount();

  render(<ScanWorkplace {...props}/>);
  const picker = await screen.findByLabelText<HTMLSelectElement>('Сохранённые снимки');
  expect(Array.from(picker.options).map(option => option.value)).toEqual(expect.arrayContaining([key, other.key]));
  fireEvent.change(picker, { target: { value: other.key } });
  expect(screen.getByAltText('Снимок для отправки').getAttribute('src')).toBe(other.scan.url);
  fireEvent.click(sendButton());
  await waitFor(() => expect(screen.getByAltText('Снимок для отправки').getAttribute('src')).toBe(scan.url));
  expect(await store.loadDrafts('alice', 'game')).toEqual([{ key, scan }]);
  expect(queue.enqueue.mock.calls[0][2]).toMatchObject({ key: other.key, body: { imageBase64: other.scan.imageBase64 } });
});

it('does not delete another tab’s replacement draft on a stale discard or submit', async () => {
  const { props, store, queue } = context('observer', false);
  const old: CaptureDraft = { key: 'old', scan };
  const second: CaptureDraft = { key: 'new-photo', scan: { ...scan, qrToken: 'new', url: 'data:image/png;base64,AQ==', imageBase64: 'AQ==' } };
  await store.saveDraft('alice', 'game', old);
  render(<ScanWorkplace {...props}/>);
  await screen.findByAltText('Снимок для отправки');
  await store.clearDraft('alice', 'game', old.key);
  await store.saveDraft('alice', 'game', second);
  vi.spyOn(window, 'confirm').mockReturnValue(true);
  fireEvent.click(screen.getByText('Снять заново'));
  await waitFor(() => expect(screen.getByAltText('Снимок для отправки').getAttribute('src')).toBe(second.scan.url));
  expect(await stored(store)).toEqual(second);

  await store.clearDraft('alice', 'game', second.key);
  await store.saveDraft('alice', 'game', { ...old, key: 'third' });
  fireEvent.click(sendButton());
  await waitFor(() => expect(screen.getByAltText('Снимок для отправки').getAttribute('src')).toBe(scan.url));
  expect(await stored(store)).toMatchObject({ key: 'third' });
  expect(await store.list('alice')).toEqual([]);
  expect(queue.enqueue).toHaveBeenCalledTimes(1);
});

it('keeps the same photo retryable when directory access is temporarily denied', async () => {
  const { props, api, store } = context();
  vi.mocked(readScan).mockResolvedValue(scan);
  api.command.mockRejectedValueOnce(new ApiError(403, 'GAME_ACCESS_DENIED'));
  render(<ScanWorkplace {...props}/>);
  await choosePhoto();
  await screen.findByText(/Проверка сервером пока недоступна/);
  const draft = await stored(store);
  expect(draft?.key).toBeTruthy();
  expect(draft?.validationError).toBeUndefined();
  fireEvent.click(screen.getByText('Повторить проверку'));
  await screen.findByText(/Вектор · задача 3/);
  expect(await stored(store)).toMatchObject({ key: draft!.key, scan });
});

it('blocks a stale retake and preserves that rejection when reopened offline, then revalidates on reconnect', async () => {
  const { props, api, store, queue } = context();
  vi.mocked(readScan).mockResolvedValue(scan);
  api.command.mockRejectedValueOnce(new ApiError(404, 'NOT_FOUND'));
  const first = render(<ScanWorkplace {...props}/>);
  await screen.findByRole('option', { name: /Вектор/ });
  fireEvent.change(screen.getByLabelText('Пересъёмка'), { target: { value: 'retake' } });
  await choosePhoto();
  await screen.findByText(/Запрос пересъёмки изменился/);
  expect(api.command).toHaveBeenCalledWith({ service: 'intake', path: '/receipts/preview', body: {
    gameId: 'game', qrToken: scan.qrToken, retake: { receiptId: 'receipt', checkId: 'check', retakeId: 'retake' },
  } });
  expect(sendButton().disabled).toBe(true);
  const rejected = await stored(store);
  expect(rejected?.validationError).toBe('RETAKE_CONFLICT');
  first.unmount();
  const next = render(<ScanWorkplace {...props} online={false}/>);
  await screen.findByText(/Запрос пересъёмки изменился/);
  expect(sendButton().disabled).toBe(true);
  fireEvent.click(sendButton());
  expect(queue.enqueue).not.toHaveBeenCalled();
  expect(api.command).toHaveBeenCalledTimes(1);

  // The current ticket can become authorized again (for example by admin approval).
  next.rerender(<ScanWorkplace {...props} online/>);
  await waitFor(() => expect(sendButton().disabled).toBe(false));
  expect((await stored(store))?.validationError).toBeUndefined();
  expect((await stored(store))?.key).toBe(rejected?.key);
  fireEvent.click(sendButton());
  await waitFor(() => expect(queue.enqueue).toHaveBeenCalledTimes(1));
  expect(queue.enqueue.mock.calls[0][2]).toMatchObject({ key: rejected?.key, path: '/receipts/receipt/retakes',
    body: { checkId: 'check', retakeId: 'retake', imageBase64: scan.imageBase64 } });
});

it('keeps a photo with a wrong original QR or invalid binding as a rejected draft', async () => {
  const { props, api, store, queue } = context();
  vi.mocked(readScan).mockResolvedValue(scan);
  api.command.mockResolvedValueOnce({ ...preview, blankId: 'another-blank' });
  render(<ScanWorkplace {...props}/>);
  await screen.findByRole('option', { name: /Вектор/ });
  fireEvent.change(screen.getByLabelText('Пересъёмка'), { target: { value: 'retake' } });
  await choosePhoto();
  await screen.findByText(/На снимке QR другого бланка/);
  expect(sendButton().disabled).toBe(true);
  expect(await stored(store)).toMatchObject({ scan, validationError: 'QR_MISMATCH' });
  expect(queue.enqueue).not.toHaveBeenCalled();
});

it('keeps the original draft when reading local storage temporarily fails', async () => {
  const { props, drafts, store, queue } = context('observer', false);
  await store.saveDraft('alice', 'game', { key: 'stored', scan });
  drafts.loadDrafts.mockRejectedValueOnce(new DOMException('Unavailable'));
  render(<ScanWorkplace {...props}/>);
  await screen.findByText(/Не удалось проверить локальное хранилище/);
  expect(screen.getByLabelText<HTMLInputElement>('Загрузить фото').disabled).toBe(true);
  fireEvent.click(screen.getByText('Восстановить снимок'));
  await screen.findByAltText('Снимок для отправки');
  expect(await stored(store)).toMatchObject({ key: 'stored', scan });
  expect(queue.enqueue).not.toHaveBeenCalled();
});

it('prevents leaving the cabinet while the photograph is not durable, then restores it on section and game switches', async () => {
  const { props } = context('observer', false);
  vi.stubGlobal('indexedDB', new IDBFactory());
  const games = [props.game, { ...props.game, id: 'other-game', name: 'Другая игра' }];
  vi.stubGlobal('fetch', vi.fn(async (path: string) => Response.json(path === '/api/session'
    ? props.actor : path === '/api/context' ? { tournaments: [{ id: 't', name: 'Турнир', games }] }
      : path === '/api/intake/receipts/preview' ? preview : page([]))));
  const ready = deferred<typeof scan>();
  vi.mocked(readScan).mockReturnValueOnce(ready.promise);
  vi.spyOn(window, 'confirm').mockReturnValue(true);
  render(<StaffApp areas={[
    { id: 'scan', title: 'Приём бланков', role: 'observer', view: ScanWorkplace },
    { id: 'other', title: 'Другой раздел', role: 'observer', view: () => <p>Нет снимка в этом разделе</p> },
  ]}/>);
  fireEvent.change(await screen.findByLabelText('Игра'), { target: { value: props.game.id } });
  const picker = screen.getByLabelText<HTMLSelectElement>('Игра');
  await choosePhoto();
  await waitFor(() => expect(picker.disabled).toBe(true));
  expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Другой раздел' }).disabled).toBe(true);
  expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Выйти' }).disabled).toBe(true);
  expect(window.dispatchEvent(new Event('beforeunload', { cancelable: true }))).toBe(false);

  await act(async () => ready.resolve(scan));
  await screen.findByText(/Снимок сохранён на устройстве/);
  await waitFor(() => expect(picker.disabled).toBe(false));
  fireEvent.click(screen.getByRole('button', { name: 'Другой раздел' }));
  expect(screen.getByText('Нет снимка в этом разделе')).toBeDefined();
  fireEvent.click(screen.getByRole('button', { name: 'Приём бланков' }));
  expect((await screen.findByAltText('Снимок для отправки')).getAttribute('src')).toBe(scan.url);
  fireEvent.change(picker, { target: { value: 'other-game' } });
  await waitFor(() => expect(screen.getByLabelText<HTMLInputElement>('Загрузить фото').disabled).toBe(false));
  expect(screen.queryByAltText('Снимок для отправки')).toBeNull();
  fireEvent.change(picker, { target: { value: props.game.id } });
  expect((await screen.findByAltText('Снимок для отправки')).getAttribute('src')).toBe(scan.url);
});

it('restores both tabs’ distinct captures after session expiry, including a capture still being saved', async () => {
  const { props } = context();
  const factory = new IDBFactory();
  vi.stubGlobal('indexedDB', factory);
  let authenticated = true;
  vi.stubGlobal('fetch', vi.fn(async (path: string) => path === '/api/session' && !authenticated
    ? Response.json({ code: 'UNAUTHORIZED' }, { status: 401 })
    : Response.json(path === '/api/session' ? props.actor : path === '/api/context'
      ? { tournaments: [{ id: 't', name: 'Турнир', games: [props.game] }] }
      : path === '/api/intake/receipts/preview' ? preview : page([]))));
  const areas = [{ id: 'scan', title: 'Приём бланков', role: 'observer', view: ScanWorkplace }];
  const first = render(<StaffApp areas={areas}/>);
  const second = render(<StaffApp areas={areas}/>);
  const views = [within(first.container), within(second.container)];
  const inputs = await Promise.all(views.map(view => view.findByLabelText<HTMLInputElement>('Загрузить фото')));
  await waitFor(() => expect(inputs.every(input => !input.disabled)).toBe(true));
  const another = { ...scan, qrToken: 'another-qr', imageBase64: 'Ag==', url: 'data:image/png;base64,Ag==' };
  const pending = deferred<typeof scan>();
  vi.mocked(readScan).mockResolvedValueOnce(scan).mockReturnValueOnce(pending.promise);
  fireEvent.change(inputs[0], { target: { files: [file()] } });
  fireEvent.change(inputs[1], { target: { files: [file()] } });
  await views[0].findByText(/Снимок сохранён на устройстве/);
  await waitFor(() => expect(readScan).toHaveBeenCalledTimes(2));

  authenticated = false;
  fireEvent.focus(window);
  await views[0].findByText('Открыть кабинет заново');
  await views[1].findByText(/Сначала завершите сохранение снимка/);
  await act(async () => pending.resolve(another));
  await views[1].findByText('Открыть кабинет заново');

  const persisted = await new OutboxStore(factory).loadDrafts(props.actor.id, props.game.id);
  expect(persisted).toHaveLength(2);
  expect(persisted.map(item => item.scan)).toEqual(expect.arrayContaining([scan, another]));
  expect(new Set(persisted.map(item => item.key)).size).toBe(2);
  first.unmount();
  second.unmount();

  authenticated = true;
  const restored = render(<StaffApp areas={areas}/>);
  const view = within(restored.container);
  const picker = await view.findByLabelText<HTMLSelectElement>('Сохранённые снимки');
  expect(Array.from(picker.options).filter(item => item.value).map(item => item.value))
    .toEqual(expect.arrayContaining(persisted.map(item => item.key)));
  for (const item of persisted) {
    fireEvent.change(picker, { target: { value: item.key } });
    expect(view.getByAltText('Снимок для отправки').getAttribute('src')).toBe(item.scan.url);
    await waitFor(() => expect(view.getByRole<HTMLButtonElement>('button', { name: /Снимок чёткий/ }).disabled).toBe(false));
  }
  expect(await new OutboxStore(factory).list(props.actor.id)).toEqual([]);
});

it('keeps the appeal reason and authorization attached to the selected receipt despite reversed responses', async () => {
  const { props, api, queue } = context();
  const a = { id: 'receipt-a', blankId: 'blank-a', teamId: 'team', taskNumber: '3', acceptedAt: '2026-11-22T12:00:00Z' };
  const b = { ...a, id: 'receipt-b', blankId: 'blank-b' };
  let finishA!: (value: unknown) => void;
  const delayed = new Promise(resolve => { finishA = resolve; });
  const original = api.read.getMockImplementation()!;
  api.read.mockImplementation((service, path) => {
    if (path.startsWith('/receipts')) return Promise.resolve(page([a, b]));
    if (path.includes('receiptId=receipt-a')) return delayed as ReturnType<typeof original>;
    if (path.includes('receiptId=receipt-b')) return Promise.resolve(page([{ ...b, id: 'check-b', receiptId: b.id, gameId: 'game' }]));
    return original(service, path);
  });
  vi.spyOn(window, 'confirm').mockReturnValue(true);
  render(<Lookup {...props}/>);
  const buttons = await screen.findAllByRole('button', { name: 'Апелляция' });
  fireEvent.click(buttons[0]);
  fireEvent.click(buttons[1]);
  await screen.findByText(/Доступно обращений/);
  fireEvent.change(screen.getByLabelText('Причина'), { target: { value: 'Только второй бланк' } });
  await act(async () => finishA(page([{ ...a, id: 'check-a', receiptId: a.id, gameId: 'game' }])));
  fireEvent.click(screen.getByText('Подать апелляцию'));
  await waitFor(() => expect(queue.enqueue).toHaveBeenCalledTimes(1));
  expect(queue.enqueue.mock.calls[0][2]).toMatchObject({ body: { checkId: 'check-b', reason: 'Только второй бланк' } });
});

it('does not show or submit stale blank IDs after a print filter changes', async () => {
  const { props, api, queue } = context('admin');
  let finish!: (value: unknown) => void;
  const delayed = new Promise(resolve => { finish = resolve; });
  const original = api.read.getMockImplementation()!;
  api.read.mockImplementation((service, path) => path.startsWith('/blanks') && path.includes('taskId=task')
    ? delayed as ReturnType<typeof original> : original(service, path));
  render(<Printing {...props}/>);
  fireEvent.click(screen.getByText('Отдельные бланки и условия'));
  fireEvent.click(await screen.findByLabelText(/№ 1/));
  fireEvent.change(screen.getByLabelText('Задача'), { target: { value: 'task' } });
  expect(screen.queryByLabelText(/№ 1/)).toBeNull();
  const submit = screen.getByRole<HTMLButtonElement>('button', { name: 'Подготовить PDF' });
  expect(submit.disabled).toBe(true);
  fireEvent.click(submit);
  expect(queue.enqueue).not.toHaveBeenCalled();
  await act(async () => finish(page([{ id: 'new-blank', number: 2, taskNumber: '3' }])));
  fireEvent.click(await screen.findByLabelText(/№ 2/));
  fireEvent.click(submit);
  await waitFor(() => expect(queue.enqueue).toHaveBeenCalledTimes(1));
  expect(queue.enqueue.mock.calls[0][2]).toMatchObject({ body: { blankIds: ['new-blank'] } });
});

it('reads a spare copy without queueing the photo and requires explicit manual selection', async () => {
  const { props, api, queue } = context();
  vi.mocked(readScan).mockResolvedValue(scan);
  api.command.mockImplementationOnce(async () => ({ blankId: 'blank', teamId: 'team', taskNumber: '3',
    modifier: { kind: 'add', value: 3 }, status: 'accepted' }));
  render(<Exceptions {...props}/>);
  const file = new File(['x'], 'image.png', { type: 'image/png' });
  fireEvent.change(screen.getByLabelText('Фото QR запасного экземпляра'), { target: { files: [file] } });
  await screen.findByText(/Бланк уже принят/);
  expect(queue.enqueue).not.toHaveBeenCalled();
  fireEvent.change(screen.getByLabelText('Команда'), { target: { value: 'team' } });
  fireEvent.change(screen.getByLabelText('Задача'), { target: { value: 'task' } });
  await screen.findByText('№ 1 · blank');
  fireEvent.change(screen.getByLabelText('Выпущенный бланк'), { target: { value: 'blank' } });
  fireEvent.change(screen.getByLabelText('Фотография ответа'), { target: { files: [file] } });
  await screen.findByAltText('Снимок для ручного приёма');
  const save = screen.getByText('Подтвердить ручную сдачу') as HTMLButtonElement;
  expect(save.disabled).toBe(true);
  fireEvent.click(screen.getByLabelText(/Номер, команда/));
  fireEvent.click(save);
  await waitFor(() => expect(queue.enqueue).toHaveBeenCalledTimes(1));
  expect(queue.enqueue.mock.calls[0][2]).toMatchObject({ path: '/receipts/manual',
    body: { teamId: 'team', taskId: 'task', blankId: 'blank', imageBase64: 'AA==', legibilityConfirmed: true } });
});

it('requests the selected team PDF for the tournament without issuing new blanks', async () => {
  const { props, api, queue } = context('admin');
  vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
  render(<Printing {...props}/>);
  fireEvent.click(screen.getByText('Отдельные бланки и условия'));
  fireEvent.change(screen.getByLabelText('Команда'), { target: { value: 'team' } });
  fireEvent.click(screen.getByText('Печать за турнир и для всех команд'));
  fireEvent.click(screen.getByText('Скачать PDF команды за турнир'));
  await waitFor(() => expect(api.artifact).toHaveBeenCalledWith('materials', '/tournament-pdf?gameId=game&teamId=team'));
  expect(queue.enqueue).not.toHaveBeenCalled();
});

it('keeps the scanner ready while secondary tools open and loads the journal only on demand', async () => {
  const { props, api } = context();
  api.read.mockResolvedValue(page([]));
  render(<ScanWorkplace {...props}/>);
  await waitFor(() => expect(api.read).toHaveBeenCalled());
  expect(api.read.mock.calls.some(([, path]) => path.startsWith('/receipts'))).toBe(false);
  expect(screen.queryByLabelText('Пересъёмка')).toBeNull();
  const camera = screen.getByRole('button', { name: 'Включить камеру' });
  const settings = screen.getByRole('button', { name: 'Настройки' });
  expect(settings.getAttribute('aria-expanded')).toBe('false');
  fireEvent.click(settings);
  fireEvent.click(screen.getByRole('checkbox', { name: 'Снимать без сжатия' }));
  fireEvent.click(screen.getByRole('button', { name: 'Журнал приёма' }));
  expect(settings.getAttribute('aria-expanded')).toBe('false');
  await screen.findByText('Нет принятых бланков.');
  expect(camera.isConnected).toBe(true);
  fireEvent.click(settings);
  expect(screen.getByRole<HTMLInputElement>('checkbox', { name: 'Снимать без сжатия' }).checked).toBe(true);
});

it('stops the live camera without leaving intake', async () => {
  const { props } = context();
  const stop = vi.fn();
  const getUserMedia = vi.fn(async () => ({ getTracks: () => [{ stop }] }));
  Object.defineProperty(navigator, 'mediaDevices', { configurable: true, value: {
    enumerateDevices: async () => [], getUserMedia,
  } });
  const view = render(<ScanWorkplace {...props}/>);
  fireEvent.click(screen.getByText('Включить камеру'));
  fireEvent.click(await screen.findByText('Выключить камеру'));
  expect(getUserMedia).toHaveBeenCalledWith(expect.objectContaining({
    video: expect.objectContaining({ facingMode: { ideal: 'environment' } }),
  }));
  expect(screen.getByText('Включить камеру')).toBeDefined();
  view.unmount();
  expect(stop).toHaveBeenCalledTimes(1);
});

it('distinguishes a task-only PDF from selected answer blanks', async () => {
  const { props } = context('admin');
  render(<Printing {...props}/>);
  fireEvent.click(screen.getByText('Отдельные бланки и условия'));
  await screen.findByText('Только условия без QR · 1');
  fireEvent.click(await screen.findByLabelText(/№ 1/));
  expect(screen.getByText('Бланков с QR — 1 · условий — 1')).toBeDefined();
  fireEvent.click(screen.getByLabelText(/Добавить условия задач/));
  expect(screen.getByText('Бланков с QR — 1 · условий — 0')).toBeDefined();
});
