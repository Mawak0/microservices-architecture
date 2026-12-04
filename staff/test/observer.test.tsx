import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { IDBFactory } from 'fake-indexeddb';
import { ApiError, type Command } from '../src/api';
import { OutboxStore } from '../src/outbox-store';
import type { CaptureDraft } from '../src/ports';
import { StaffApp, type Workstation } from '../src/app';
import { Lookup } from '../src/observer/lookup';
import { Printing } from '../src/observer/print';
import { ScanWorkplace } from '../src/observer/scan-workplace';
import { frame, readScan } from '../src/observer/camera';

vi.mock('../src/observer/camera', () => ({ frame: vi.fn(), readScan: vi.fn() }));
const scan = { qrToken: 'original-qr', imageBase64: 'AA==', imageMediaType: 'image/png' as const, url: 'data:image/png;base64,AA==' };
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.restoreAllMocks(); vi.resetAllMocks(); sessionStorage.clear(); });
const page = (items: object[]) => ({ items, nextOffset: null });

function context(role = 'observer', online = true) {
  const api = {
    read: vi.fn(async (_, path: string) => {
      if (path.startsWith('/retakes')) return page([{ id: 'retake', checkId: 'check', receiptId: 'receipt',
        blankId: 'blank', teamId: 'team', taskNumber: '3', requiresApproval: true, approved: true, imageVersion: 1 }]);
      if (path.startsWith('/checks/search')) return page([{ id: 'check', taskNumber: '3' }]);
      if (path.endsWith('/appeal-availability')) return { allowed: true, remaining: 2 };
      if (path.startsWith('/receipts')) return page([{ id: 'receipt', teamId: 'team', taskNumber: '3', acceptedAt: '2026-11-22T12:00:00Z' }]);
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
    loadDraft: vi.fn(store.loadDraft.bind(store)),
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
  fireEvent.change(screen.getByLabelText('Команда'), { target: { value: 'team' } });
  fireEvent.change(screen.getByLabelText('Задача'), { target: { value: 'task' } });
  fireEvent.click(await screen.findByLabelText(/№ 1/));
  fireEvent.click(screen.getByRole('button', { name: 'Подготовить PDF' }));
  await waitFor(() => expect(queue.enqueue).toHaveBeenCalledTimes(1));
  expect(queue.enqueue.mock.calls[0][2]).toMatchObject({ path: '/print-jobs', body: { blankIds: ['blank'] } });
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
  const key = (await store.loadDraft('alice', 'game'))!.key;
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
const stored = (store: OutboxStore) => store.loadDraft('alice', 'game');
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

it('does not overwrite a draft another tab created while a new photograph was being read', async () => {
  const { props, store, drafts } = context('observer', false);
  const ready = deferred<typeof scan>();
  vi.mocked(readScan).mockReturnValueOnce(ready.promise);
  render(<ScanWorkplace {...props}/>);
  await choosePhoto();
  await waitFor(() => expect(readScan).toHaveBeenCalled());
  const other: CaptureDraft = { key: 'other-tab', scan: { ...scan, qrToken: 'other-qr', imageBase64: 'AQ==', url: 'data:image/png;base64,AQ==' } };
  await store.saveDraft('alice', 'game', other);
  await act(async () => ready.resolve(scan));
  await screen.findByText(/В другой вкладке уже есть сохранённый снимок/);
  expect(await stored(store)).toEqual(other);
  expect(screen.getByAltText('Снимок для отправки').getAttribute('src')).toBe(scan.url);
  expect(sendButton().disabled).toBe(true);
  const key = drafts.saveDraft.mock.calls[0][2].key;
  await store.clearDraft('alice', 'game', other.key);
  fireEvent.click(screen.getByText('Повторить сохранение снимка'));
  await waitFor(() => expect(sendButton().disabled).toBe(false));
  expect(await stored(store)).toMatchObject({ key, scan });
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
  drafts.loadDraft.mockRejectedValueOnce(new DOMException('Unavailable'));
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
  const picker = await screen.findByLabelText<HTMLSelectElement>('Игра');
  fireEvent.change(picker, { target: { value: props.game.id } });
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
