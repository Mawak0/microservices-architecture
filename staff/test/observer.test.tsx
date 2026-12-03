import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { ApiError } from '../src/api';
import type { Workstation } from '../src/app';
import { Lookup } from '../src/observer/lookup';
import { Printing } from '../src/observer/print';
import { ScanWorkplace } from '../src/observer/scan-workplace';
import { frame, readScan } from '../src/observer/camera';

vi.mock('../src/observer/camera', () => ({ frame: vi.fn(), readScan: vi.fn() }));
const scan = { qrToken: 'original-qr', imageBase64: 'AA==', imageMediaType: 'image/png' as const, url: 'data:image/png;base64,AA==' };
afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.resetAllMocks(); });
const page = (items: object[]) => ({ items, nextOffset: null });

function context(role = 'observer', online = true) {
  const api = {
    read: vi.fn(async (_, path: string) => {
      if (path.startsWith('/retakes')) return page([{ id: 'retake', checkId: 'check', receiptId: 'receipt',
        teamId: 'team', taskNumber: '3', requiresApproval: true, approved: true }]);
      if (path.startsWith('/checks/search')) return page([{ id: 'check', taskNumber: '3' }]);
      if (path.endsWith('/appeal-availability')) return { allowed: true, remaining: 2 };
      if (path.startsWith('/receipts')) return page([{ id: 'receipt', teamId: 'team', taskNumber: '3', acceptedAt: '2026-11-22T12:00:00Z' }]);
      if (path.startsWith('/blanks')) return page([{ id: 'blank', number: 1, taskNumber: '3' }]);
      if (path.startsWith('/print-jobs')) return page([{ id: 'print-1', status: 'completed' }]);
      if (path.startsWith('/kits?')) return page([{ id: 'kit' }]);
      return { id: 'kit', blankIds: ['blank'] };
    }),
    command: vi.fn(async () => ({ blankId: 'blank', teamId: 'team', taskNumber: '3', modifier: { kind: 'add', value: 3 } })),
    artifact: vi.fn(async () => new Blob(['%PDF'])),
  };
  const queue = { enqueue: vi.fn(async () => ({})), flush: vi.fn(async () => {}) };
  let saved: import('../src/ports').CaptureDraft | undefined;
  const drafts = {
    loadDraft: vi.fn(async () => saved),
    saveDraft: vi.fn(async (_actor, _game, draft) => { saved = draft; }),
    clearDraft: vi.fn(async () => { saved = undefined; }),
  };
  const value = { actor: { id: 'alice', roles: [role] },
    game: { id: 'game', name: 'Бонусы', tasks: [{ id: 'task', number: '3' }],
      teams: [{ id: 'team', name: 'Вектор' }], capabilities: { modifiersAllowed: true } },
    api, queue, drafts, jobs: [], online, setDirty: vi.fn() };
  return { props: value as unknown as Workstation, api, queue, drafts };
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
  fireEvent.click(await screen.findByRole('button', { name: /Снимок чёткий/ }));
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
  fireEvent.click(await screen.findByText('Снять бланк'));
  await screen.findByRole('button', { name: 'Снимок чёткий — отправить' });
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
  const { props, drafts, queue } = context();
  vi.mocked(readScan).mockResolvedValue(scan);
  const first = render(<ScanWorkplace {...props}/>);
  await choosePhoto();
  await screen.findByText(/Вектор · задача 3/);
  expect(drafts.saveDraft).toHaveBeenCalledWith('alice', 'game', expect.objectContaining({ scan }));
  expect(queue.enqueue).not.toHaveBeenCalled();
  first.unmount();
  render(<ScanWorkplace {...props}/>);
  await screen.findByAltText('Снимок для отправки');
  const confirm = vi.spyOn(window, 'confirm').mockReturnValueOnce(false).mockReturnValueOnce(true);
  fireEvent.click(screen.getByText('Снять заново'));
  expect(drafts.clearDraft).not.toHaveBeenCalled();
  fireEvent.click(screen.getByText('Снять заново'));
  await waitFor(() => expect(screen.queryByAltText('Снимок для отправки')).toBeNull());
  expect(confirm).toHaveBeenCalledTimes(2);
  expect(drafts.clearDraft).toHaveBeenCalledWith('alice', 'game');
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
