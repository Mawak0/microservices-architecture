import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ApiError } from '../src/api';
import type { Workstation } from '../src/app';
import { Administration } from '../src/reviewer/admin';
import { Checker } from '../src/reviewer/checker';
import type { Job } from '../src/queue';
import { nextWork, renewOrRelease, validLease, withPhoto, type Check, type Work } from '../src/reviewer/work';
import type { StaffApi } from '../src/api';

const photo = new Blob(['form']);
const check = (sequence: number, status = 'checking'): Check => ({ id: 'check-' + sequence,
  receiptId: 'receipt-' + sequence, teamId: 't', taskNumber: String(sequence), referenceAnswer: '5',
  imageRef: '/receipts/receipt-' + sequence + '/image', imageVersion: 2, revision: 1, status,
  verdict: status === 'checked' ? 'incorrect' : undefined, originalVerdict: 'incorrect',
  lease: { token: 'token-' + sequence, expiresAt: new Date(Date.now() + 600_000).toISOString() },
  history: [{ verdict: 'incorrect', actorId: 'alice', recordedAt: '2026-11-22T12:00:00Z' }],
});
const page = (items: object[]) => ({ items, nextOffset: null });
function context(online = true) {
  let picks = 0;
  let appeal = true;
  const assigned = new Map<string, Check>();
  const api = {
    read: vi.fn(async (_, path: string) => {
      if (path === '/checks/check-7') return check(7, 'checked');
      if (path.endsWith('/guide')) return { multipleAnswersAllowed: true, statement: 'Вычислите сумму' };
      if (path.startsWith('/rechecks?')) return { count: 2, selection: 'snapshot', blocked: 0, inProgress: 0 };
      if (path.startsWith('/review-queues')) return { answers: 3, appeals: 1 };
      if (path.startsWith('/checks/activity')) return { assignments: [...assigned.values()], decisions: [check(7, 'checked')], nextOffset: null };
      if (path.startsWith('/checks/search')) return page([check(3, 'checked')]);
      if (path.startsWith('/retakes')) return page([{ id: 'request-1', checkId: 'check-3', taskNumber: '3', requiresApproval: true, imageVersion: 2 }]);
      if (path.startsWith('/appeal-quotas')) return { limit: 2, remaining: 1 };
      return check(3, 'checked');
    }),
    command: vi.fn(async spec => {
      if (spec.path === '/checks/next') {
        if (++picks >= 4) return undefined;
        const claimed = check(picks);
        assigned.set(claimed.id, claimed);
        return claimed;
      }
      if (spec.path === '/appeals/next' && appeal) {
        appeal = false;
        return { id: 'appeal-1', check: check(3), reason: 'Жюри неверно прочитало ответ' };
      }
      return undefined;
    }),
    artifact: vi.fn(async () => photo),
  };
  const queue = { enqueue: vi.fn(async (gameId, label, command) => {
    // Model the server's assignment list consistently with successful dispositions.
    if (command.token) for (const [id, claimed] of assigned)
      if (claimed.lease?.token === command.token) assigned.delete(id);
    return { ...command, gameId, label, key: 'job', actorId: 'alice', state: 'queued', createdAt: 0 } as Job;
  }), flush: vi.fn(async () => {}) };
  const props = { actor: { id: 'alice', roles: ['admin'] }, game: { id: 'g', name: 'Бонусы',
    teams: [{ id: 't', name: 'Вектор' }], tasks: [{ id: 'task', number: '3' }] },
    api, queue, online, jobs: [], setDirty: vi.fn() } as unknown as Workstation;
  return { props, api, queue };
}
beforeEach(() => { URL.createObjectURL = vi.fn(() => 'blob:photo'); URL.revokeObjectURL = vi.fn(); });
afterEach(() => { cleanup(); vi.restoreAllMocks(); });

it('saves a single keyboard verdict and shows the prepared next card with its own lease', async () => {
  const { props, api, queue } = context();
  render(<Checker {...props}/>);
  fireEvent.click(await screen.findByText('Взять следующую карточку'));
  await screen.findByRole('img', { name: 'Бланк задачи 1' });
  await waitFor(() => expect(api.command.mock.calls.filter(([cmd]) => cmd.path === '/checks/next')).toHaveLength(2));
  expect(api.artifact).toHaveBeenCalledTimes(1);
  fireEvent.keyDown(window, { key: '1', repeat: true });
  expect(queue.enqueue).not.toHaveBeenCalled();
  fireEvent.keyDown(window, { key: '1' });
  fireEvent.keyDown(window, { key: '1' });
  await screen.findByRole('heading', { name: 'Задача 2' });
  expect(api.artifact).toHaveBeenCalledTimes(2);
  expect(api.artifact).toHaveBeenLastCalledWith('intake', '/receipts/receipt-2/image/versions/2', undefined);
  expect(queue.enqueue).toHaveBeenCalledTimes(1);
  expect(queue.enqueue.mock.calls[0][2]).toMatchObject({
    path: '/checks/check-1/verdict', token: 'token-1', body: { verdict: 'correct' },
  });
  expect(screen.getByText('Действие сохранено в очереди отправки.')).toBeDefined();
  fireEvent.click(await screen.findByText('Повернуть'));
  fireEvent.change(screen.getByLabelText('Масштаб'), { target: { value: '2' } });
  expect(screen.getByRole('img').style.transform).toContain('rotate(90deg) scale(2)');
  fireEvent.click(screen.getByText('Пауза'));
  expect((screen.getByText('Верно · 1') as HTMLButtonElement).disabled).toBe(true);
  fireEvent.click(screen.getByText('Продолжить проверку'));
  fireEvent.click(screen.getByText('Плохое фото'));
  await waitFor(() => expect(queue.enqueue).toHaveBeenCalledTimes(2));
  expect(queue.enqueue.mock.calls[1][2]).toMatchObject({ path: '/checks/check-2/retakes', token: 'token-2', body: { revision: 1, imageVersion: 2 } });
});

it('honors the old verdict in an appeal, requires confirmation, and uses the exact appeal lease', async () => {
  const { props, queue } = context();
  vi.spyOn(window, 'confirm').mockReturnValueOnce(false).mockReturnValueOnce(true);
  render(<Checker {...props}/>);
  fireEvent.click(await screen.findByText('Апелляции · 1'));
  fireEvent.click(screen.getByText('Взять следующую карточку'));
  await screen.findByText('Жюри неверно прочитало ответ');
  expect(screen.getByText('Исходный вердикт')).toBeDefined();
  fireEvent.change(screen.getByLabelText('Обоснование'), { target: { value: 'Видно на снимке' } });
  fireEvent.click(screen.getByLabelText('Исправить ошибку жюри'));
  fireEvent.click(screen.getByText('Сохранить решение'));
  expect(queue.enqueue).not.toHaveBeenCalled();
  fireEvent.click(screen.getByText('Сохранить решение'));
  expect(queue.enqueue.mock.calls[0][2]).toMatchObject({ path: '/appeals/appeal-1/resolve', token: 'token-3',
    body: { outcome: 'jury-error-corrected', verdict: 'correct', reason: 'Видно на снимке' } });
});

it('corrects the last decision after a retake even when the original verdict was different', async () => {
  const { props, api, queue } = context();
  const retaken = { ...check(3), verdict: undefined, originalVerdict: 'incorrect' as const,
    history: [{ verdict: 'incorrect' as const, actorId: 'alice', recordedAt: '2026-11-22T12:00:00Z' },
      { verdict: 'correct' as const, actorId: 'alice', recordedAt: '2026-11-22T12:01:00Z' }] };
  api.command.mockResolvedValueOnce({ id: 'appeal-1', check: retaken, reason: 'Пересъёмка после исправления' });
  vi.spyOn(window, 'confirm').mockReturnValue(true);
  render(<Checker {...props}/>);
  fireEvent.click(await screen.findByText('Апелляции · 1'));
  fireEvent.click(screen.getByText('Взять следующую карточку'));
  await screen.findByText('Последнее решение');
  fireEvent.change(screen.getByLabelText('Обоснование'), { target: { value: 'Сверено с новой фотографией' } });
  fireEvent.click(screen.getByLabelText('Исправить ошибку жюри'));
  fireEvent.click(screen.getByText('Сохранить решение'));
  await waitFor(() => expect(queue.enqueue).toHaveBeenCalled());
  expect(queue.enqueue.mock.calls[0][2]).toMatchObject({ body: { verdict: 'incorrect', outcome: 'jury-error-corrected' } });
});

it('opens the next answer after confirmation when no second assignment could be prepared', async () => {
  const { props, api, queue } = context();
  api.command.mockResolvedValueOnce(check(1)).mockResolvedValueOnce(undefined).mockResolvedValueOnce(check(2));
  const { rerender } = render(<Checker {...props}/>);
  fireEvent.click(await screen.findByText('Взять следующую карточку'));
  await screen.findByAltText('Бланк задачи 1');
  await waitFor(() => expect(api.command).toHaveBeenCalledTimes(2));
  fireEvent.keyDown(window, { key: '1' });
  await screen.findByText('Действие сохранено в очереди отправки.');
  expect(api.command).toHaveBeenCalledTimes(2);
  const queued = await queue.enqueue.mock.results[0].value;
  rerender(<Checker {...props} jobs={[{ ...queued, state: 'done' }]}/>);
  await screen.findByAltText('Бланк задачи 2');
  expect(api.command).toHaveBeenNthCalledWith(3, expect.objectContaining({ path: '/checks/next' }));
});

it('uses the current revision for a self-correction even while offline', async () => {
  const { props, queue } = context(false);
  render(<Checker {...props}/>);
  expect(screen.getByText('Счётчики могут быть устаревшими.')).toBeDefined();
  fireEvent.click(screen.getByText('Мои последние решения'));
  fireEvent.click(await screen.findByText('Изменить на «Верно»'));
  expect(queue.enqueue.mock.calls[0][2]).toMatchObject({ path: '/checks/check-7/self-correction',
    body: { revision: 1, imageVersion: 2, verdict: 'correct' } });
  expect(queue.flush).not.toHaveBeenCalled();
});

it('releases the current and prepared assignments without issuing verdicts', async () => {
  const { props, api, queue } = context();
  render(<Checker {...props}/>);
  fireEvent.click(screen.getByText('Взять следующую карточку'));
  await screen.findByAltText('Бланк задачи 1');
  fireEvent.click(screen.getByText('Вернуть задание'));
  await screen.findByText('Взять следующую карточку');
  await waitFor(() => expect(queue.enqueue).toHaveBeenCalledTimes(2));
  expect(queue.enqueue).toHaveBeenCalledWith('g', expect.any(String), expect.objectContaining({ path: '/checks/check-1/release', token: 'token-1' }));
  expect(queue.enqueue).toHaveBeenCalledWith('g', expect.any(String), expect.objectContaining({ path: '/checks/check-2/release', token: 'token-2' }));
});

it('admin inspects the requested photo version and sends only confirmed changes', async () => {
  const { props, api, queue } = context();
  vi.spyOn(window, 'confirm').mockReturnValue(true);
  const originalRead = api.read.getMockImplementation()!;
  api.read.mockImplementation((service, path) => path === '/checks/check-3'
    ? Promise.resolve({ ...check(3, 'awaiting-retake'), verdict: 'incorrect' }) : originalRead(service, path));
  render(<Administration {...props}/>);
  fireEvent.click(screen.getByRole('button', { name: 'Пересъёмки' }));
  fireEvent.click(await screen.findByText('Открыть дело'));
  await screen.findByText('Задача 3 · ревизия 1');
  await screen.findByAltText('Версия 2');
  fireEvent.change(screen.getByLabelText('Версия снимка'), { target: { value: '1' } });
  await screen.findByAltText('Версия 1');
  expect((screen.getByText('Разрешить пересъёмку') as HTMLButtonElement).disabled).toBe(true);
  fireEvent.change(screen.getByLabelText('Версия снимка'), { target: { value: '2' } });
  await screen.findByAltText('Версия 2');
  expect(api.artifact).toHaveBeenCalledWith('intake', '/receipts/receipt-3/image/versions/2', expect.anything());
  fireEvent.change(screen.getByLabelText('Причина'), { target: { value: 'Фото размыто' } });
  fireEvent.click(screen.getByText('Разрешить пересъёмку'));
  await waitFor(() => expect(queue.enqueue).toHaveBeenCalledTimes(1));
  expect(queue.enqueue.mock.calls[0][2]).toMatchObject({ path: '/checks/check-3/retakes/request-1/approve' });
  expect((screen.getByText('Запросить пересъёмку') as HTMLButtonElement).disabled).toBe(true);
  expect(screen.getByText('Для выбранного бланка уже запрошена пересъёмка.')).toBeDefined();
  fireEvent.change(screen.getByLabelText('Причина'), { target: { value: 'После сверки' } });
  expect((screen.getByText('Исправить вердикт') as HTMLButtonElement).disabled).toBe(true);
  expect(queue.enqueue).toHaveBeenCalledTimes(1);
  fireEvent.click(screen.getByRole('button', { name: 'Апелляции' }));
  await waitFor(() => expect((screen.getByText('Установить') as HTMLButtonElement).disabled).toBe(false));
  fireEvent.change(screen.getByLabelText('Новый лимит'), { target: { value: '4' } });
  fireEvent.click(screen.getByText('Установить'));
  await waitFor(() => expect(queue.enqueue).toHaveBeenCalledTimes(2));
  expect(queue.enqueue.mock.calls[1][2]).toMatchObject({ path: '/appeal-quotas/g', method: 'PUT', body: { limit: 4 } });
});

it('shows the retake action in its section and sends a confirmed request for the selected case', async () => {
  const { props, api, queue } = context();
  const read = api.read.getMockImplementation()!;
  api.read.mockImplementation((service, path) => path.startsWith('/retakes') ? Promise.resolve(page([])) : read(service, path));
  const confirm = vi.spyOn(window, 'confirm').mockReturnValueOnce(false).mockReturnValueOnce(true);
  const { rerender } = render(<Administration {...props}/>);
  fireEvent.click(screen.getByRole('button', { name: 'Проверки' }));
  const section = within(screen.getByRole('region', { name: 'Запросы пересъёмки' }));
  const action = section.getByRole<HTMLButtonElement>('button', { name: 'Запросить пересъёмку' });
  expect(action.disabled).toBe(true);
  expect(section.getByText('Выберите дело проверки ниже, чтобы запросить пересъёмку.')).toBeDefined();

  fireEvent.click(await section.findByRole('button', { name: 'Открыть задачу 3' }));
  await waitFor(() => expect(action.disabled).toBe(false));
  fireEvent.click(action);
  expect(queue.enqueue).not.toHaveBeenCalled();
  fireEvent.click(action);
  await waitFor(() => expect(queue.enqueue).toHaveBeenCalledExactlyOnceWith('g', 'Запрос пересъёмки', {
    service: 'review', path: '/checks/check-3/retakes', body: { revision: 1, imageVersion: 2 },
  }));
  expect(confirm).toHaveBeenLastCalledWith('Запросить пересъёмку бланка (задача 3, Вектор)?');

  const queued = await queue.enqueue.mock.results[0].value;
  rerender(<Administration {...props} jobs={[queued]}/>);
  expect(action.disabled).toBe(true);
  expect(section.getByText('Запрос пересъёмки в очереди отправки.')).toBeDefined();
});

it('checks claim and lease fences and treats a failed image fetch as unavailable', async () => {
  const { api } = context();
  const fake = api as unknown as StaffApi;
  const work: Work = { id: 'check-1', lane: 'checks', check: check(1) };
  expect(validLease(work)).toBe(true);
  expect(validLease({ ...work, check: { ...work.check, lease: undefined } })).toBe(false);
  api.artifact.mockRejectedValueOnce(new ApiError(503, 'UNAVAILABLE'));
  expect(await withPhoto(fake, work)).toBe(work);
  expect(await withPhoto(fake, { ...work, check: { ...work.check, imageRef: 'https://other.example/secret' } })).not.toHaveProperty('photo');
  api.command.mockResolvedValueOnce(check(1));
  expect((await renewOrRelease(fake, work, 'renew')).check.id).toBe('check-1');
  api.command.mockResolvedValueOnce(check(1));
  expect(await nextWork(fake, 'g', 'checks', 'token-1')).toBeUndefined();
  api.command.mockResolvedValueOnce(check(1));
  expect((await nextWork(fake, 'g', 'checks', 'old-token'))?.id).toBe('check-1');
  api.command.mockResolvedValueOnce({ id: 'appeal', check: check(1) });
  expect(await nextWork(fake, 'g', 'appeals', 'token-1')).toBeUndefined();
});

it('reports a rejected historical retake and refreshes the selected case before another request', async () => {
  const { props, api, queue } = context();
  const originalRead = api.read.getMockImplementation()!;
  let version = 2;
  api.read.mockImplementation((service, path) => path.startsWith('/retakes') ? Promise.resolve(page([])) :
    path === '/checks/check-3' ? Promise.resolve({ ...check(3, 'checked'), imageVersion: version }) : originalRead(service, path));
  vi.spyOn(window, 'confirm').mockReturnValue(true);
  const { rerender } = render(<Administration {...props}/>);
  fireEvent.click(screen.getByRole('button', { name: 'Проверки' }));
  fireEvent.click(await screen.findByText('Открыть задачу 3'));
  const action = screen.getByRole<HTMLButtonElement>('button', { name: 'Запросить пересъёмку' });
  await waitFor(() => expect(action.disabled).toBe(false));
  fireEvent.change(screen.getByLabelText('Версия снимка'), { target: { value: '1' } });
  expect(action.disabled).toBe(true);
  fireEvent.change(screen.getByLabelText('Версия снимка'), { target: { value: '2' } });
  await waitFor(() => expect(action.disabled).toBe(false));
  fireEvent.click(action);
  await waitFor(() => expect(queue.enqueue).toHaveBeenCalledTimes(1));
  const queued = await queue.enqueue.mock.results[0].value;
  version = 3;
  rerender(<Administration {...props} jobs={[{ ...queued, state: 'conflict', error: 'IMAGE_VERSION_CONFLICT' }]}/>);
  expect(action.disabled).toBe(true);
  await screen.findByText(/Актуальное дело: задача 3, версия снимка 3/);
  await screen.findByText('Запросить пересъёмку можно только для текущей версии снимка (3).');
  expect(queue.enqueue).toHaveBeenCalledTimes(1);
  fireEvent.click(screen.getByText('Открыть актуальное дело'));
  await screen.findByAltText('Версия 3');
  await waitFor(() => expect(action.disabled).toBe(false));
});

it('keeps the newer checker card open when an earlier retake is rejected', async () => {
  const { props, api, queue } = context();
  const originalRead = api.read.getMockImplementation()!;
  api.read.mockImplementation((service, path) => path === '/checks/check-1'
    ? Promise.resolve({ ...check(1, 'pending'), imageVersion: 3 }) : originalRead(service, path));
  const { rerender } = render(<Checker {...props}/>);
  fireEvent.click(await screen.findByText('Взять следующую карточку'));
  await screen.findByAltText('Бланк задачи 1');
  expect(api.artifact).toHaveBeenCalledWith('intake', '/receipts/receipt-1/image/versions/2', undefined);
  fireEvent.click(screen.getByText('Плохое фото'));
  await screen.findByAltText('Бланк задачи 2');
  const queued = await queue.enqueue.mock.results[0].value;
  rerender(<Checker {...props} jobs={[{ ...queued, state: 'conflict', error: 'IMAGE_VERSION_CONFLICT' }]}/>);
  await screen.findByText(/Актуальное дело: задача 1, версия снимка 3/);
  expect(screen.getByAltText('Бланк задачи 2')).toBeDefined();
  expect(queue.enqueue).toHaveBeenCalledTimes(1);
});

it('restores a previously acquired appeal, excluding assignments with saved decisions', async () => {
  const { props, api } = context();
  const previous = { id: 'previous-appeal', check: check(3, 'appeal-checking'), reason: 'Существующее обращение' };
  const original = api.read.getMockImplementation()!;
  api.read.mockImplementation((service, path) => path.startsWith('/checks/activity')
    ? Promise.resolve({ assignments: [previous.check], activeAppeals: [previous], decisions: [], nextOffset: null })
    : original(service, path));
  render(<Checker {...props}/>);
  fireEvent.click(await screen.findByText('Апелляции · 1'));
  fireEvent.click(screen.getByText('Взять следующую карточку'));
  await screen.findByText(previous.reason);
  expect(api.command).not.toHaveBeenCalledWith(expect.objectContaining({ path: '/appeals/next' }));
});

it('does not correct a current verdict using a historical photograph', async () => {
  const { props, queue } = context();
  vi.spyOn(window, 'confirm').mockReturnValue(true);
  render(<Administration {...props}/>);
  fireEvent.click(screen.getByRole('button', { name: 'Проверки' }));
  fireEvent.click(await screen.findByText('Открыть задачу 3'));
  await screen.findByAltText('Версия 2');
  fireEvent.change(screen.getByLabelText('Причина'), { target: { value: 'После сверки' } });
  fireEvent.change(screen.getByLabelText('Версия снимка'), { target: { value: '1' } });
  await screen.findByAltText('Версия 1');
  expect((screen.getByText('Исправить вердикт') as HTMLButtonElement).disabled).toBe(true);
  fireEvent.change(screen.getByLabelText('Версия снимка'), { target: { value: '2' } });
  await screen.findByAltText('Версия 2');
  fireEvent.click(screen.getByText('Исправить вердикт'));
  await waitFor(() => expect(queue.enqueue).toHaveBeenCalledTimes(1));
  expect(queue.enqueue.mock.calls[0][2]).toMatchObject({ path: '/checks/check-3/corrections',
    body: { revision: 1, imageVersion: 2, reason: 'После сверки', verdict: 'correct' } });
});

it('shows unused assignments from another game and returns them through the same durable queue', async () => {
  const { props, api, queue } = context();
  const other = { ...props.game, id: 'g2', name: 'Другая игра' };
  const original = api.read.getMockImplementation()!;
  api.read.mockImplementation((service, path) => path.includes('gameId=g2') && path.startsWith('/checks/activity')
    ? Promise.resolve({ assignments: [check(9)], decisions: [], nextOffset: null })
    : original(service, path));
  render(<Checker {...props} games={[props.game, other]}/>);
  await screen.findByText('Другая игра · Ответ · задача 9');
  fireEvent.click(screen.getByText('Вернуть в очередь'));
  await waitFor(() => expect(queue.enqueue).toHaveBeenCalledTimes(1));
  expect(queue.enqueue).toHaveBeenCalledWith('g2', expect.any(String), expect.objectContaining({
    path: '/checks/check-9/release', token: 'token-9' }));
});

it('does not reuse a live assignment with a pending verdict after reload', async () => {
  const { props, api } = context();
  const original = api.read.getMockImplementation()!;
  api.read.mockImplementation((service, path) => path.startsWith('/checks/activity') ?
    Promise.resolve({ assignments: [check(8)], decisions: [], nextOffset: null }) : original(service, path));
  const saved = { actorId: 'alice', gameId: 'g', key: 'saved', service: 'review', path: '/checks/check-8/verdict',
    token: 'token-8', label: 'Вердикт', state: 'queued', createdAt: 0 } as Job;
  render(<Checker {...props} jobs={[saved]}/>);
  fireEvent.click(await screen.findByText('Взять следующую карточку'));
  await screen.findByAltText('Бланк задачи 1');
  expect(screen.queryByAltText('Бланк задачи 8')).toBeNull();
});

it('cancels only the selected current ticket with an explicit reason', async () => {
  const { props, api, queue } = context();
  const original = api.read.getMockImplementation()!;
  api.read.mockImplementation((service, path) => path === '/checks/check-3'
    ? Promise.resolve(check(3, 'awaiting-retake')) : original(service, path));
  vi.spyOn(window, 'confirm').mockReturnValue(true);
  render(<Administration {...props}/>);
  fireEvent.click(screen.getByRole('button', { name: 'Пересъёмки' }));
  fireEvent.click(await screen.findByText('Открыть дело'));
  await screen.findByAltText('Версия 2');
  fireEvent.change(screen.getByLabelText('Причина'), { target: { value: 'Исходное фото читается' } });
  fireEvent.click(screen.getByText('Отменить пересъёмку'));
  await waitFor(() => expect(queue.enqueue).toHaveBeenCalledTimes(1));
  expect(queue.enqueue.mock.calls[0][2]).toMatchObject({ path: '/checks/check-3/retakes/request-1/cancel',
    body: { reason: 'Исходное фото читается' } });
});


it('recovers when another tab removes the completed command before this tab sees Done', async () => {
  const { props, api, queue } = context();
  api.command.mockResolvedValueOnce(check(1)).mockResolvedValueOnce(undefined).mockResolvedValueOnce(check(2));
  const { rerender } = render(<Checker {...props}/>);
  fireEvent.click(await screen.findByText('Взять следующую карточку'));
  await screen.findByAltText('Бланк задачи 1');
  await waitFor(() => expect(api.command).toHaveBeenCalledTimes(2));
  fireEvent.keyDown(window, { key: '1' });
  await screen.findByText('Действие сохранено в очереди отправки.');
  const queued = await queue.enqueue.mock.results[0].value;
  rerender(<Checker {...props} jobs={[queued]}/>);
  expect((await screen.findByRole<HTMLButtonElement>('button', { name: 'Взять следующую карточку' })).disabled).toBe(true);
  rerender(<Checker {...props} jobs={[]}/>);
  await screen.findByAltText('Бланк задачи 2');
  expect(queue.enqueue).toHaveBeenCalledTimes(1);
});

it('checks durable storage when a job disappears between cabinet snapshots', async () => {
  const { props, api, queue } = context();
  api.command.mockResolvedValueOnce(check(1)).mockResolvedValueOnce(undefined).mockResolvedValueOnce(check(2));
  let stored: Job[] = [];
  props.queue.list = vi.fn(async () => stored);
  queue.enqueue.mockImplementationOnce(async (gameId, label, command) => {
    const job = { ...command, gameId, label, key: 'job', actorId: 'alice', state: 'queued', createdAt: 0 } as Job;
    stored = [job]; return job;
  });
  render(<Checker {...props}/>);
  fireEvent.click(await screen.findByText('Взять следующую карточку'));
  await screen.findByAltText('Бланк задачи 1');
  await waitFor(() => expect(api.command).toHaveBeenCalledTimes(2));
  fireEvent.keyDown(window, { key: '1' });
  await screen.findByText('Действие сохранено в очереди отправки.');
  expect(api.command).toHaveBeenCalledTimes(2);
  stored = [];
  await screen.findByAltText('Бланк задачи 2', {}, { timeout: 3000 });
  expect(queue.enqueue).toHaveBeenCalledTimes(1);
});

it('restores the still-live assignment when a rejected local command was removed', async () => {
  const { props, api, queue } = context();
  api.command.mockResolvedValueOnce(check(1)).mockResolvedValueOnce(undefined);
  let stored: Job[] = [];
  props.queue.list = vi.fn(async () => stored);
  queue.enqueue.mockImplementationOnce(async (gameId, label, command) => {
    const job = { ...command, gameId, label, key: 'job', actorId: 'alice', state: 'queued', createdAt: 0 } as Job;
    stored = [job]; return job;
  });
  render(<Checker {...props}/>);
  fireEvent.click(await screen.findByText('Взять следующую карточку'));
  await screen.findByAltText('Бланк задачи 1');
  await waitFor(() => expect(api.command).toHaveBeenCalledTimes(2));
  fireEvent.keyDown(window, { key: '1' });
  await screen.findByText('Действие сохранено в очереди отправки.');
  const original = api.read.getMockImplementation()!;
  api.read.mockImplementation((service, path) => path.startsWith('/checks/activity')
    ? Promise.resolve({ assignments: [check(1)], decisions: [], nextOffset: null }) : original(service, path));
  stored = [];
  await screen.findByAltText('Бланк задачи 1', {}, { timeout: 3000 });
  expect(queue.enqueue).toHaveBeenCalledTimes(1);
});

it('opens the guide and the last photo without taking a new assignment', async () => {
  const { props, api, queue } = context();
  render(<Checker {...props}/>);
  fireEvent.click(await screen.findByText('Взять следующую карточку'));
  await screen.findByText(/Допустимы другие решения/);
  fireEvent.click(screen.getByText('Условие задачи'));
  expect(screen.getByText('Вычислите сумму')).toBeDefined();
  const claims = api.command.mock.calls.length;
  fireEvent.click(screen.getByText('Предыдущий бланк'));
  await screen.findByAltText('Снимок из истории');
  fireEvent.keyDown(window, { key: '1' });
  expect(queue.enqueue).not.toHaveBeenCalled();
  expect(api.command.mock.calls.length).toBe(claims);
  fireEvent.click(screen.getByText('Закрыть просмотр'));
  expect(screen.getByText('Задача 1')).toBeDefined();
});

it('binds the confirmed recheck to the preview and reason', async () => {
  const { props, queue } = context();
  vi.spyOn(window, 'confirm').mockReturnValue(true);
  render(<Administration {...props}/>);
  fireEvent.click(screen.getByRole('button', { name: 'Перепроверка' }));
  fireEvent.change(screen.getByLabelText('Задача для перепроверки'), { target: { value: 'task' } });
  fireEvent.change(await screen.findByLabelText('Причина для жюри'), { target: { value: 'Второе решение' } });
  fireEvent.click(screen.getByText('Подтвердить перепроверку'));
  await waitFor(() => expect(queue.enqueue).toHaveBeenCalled());
  expect(queue.enqueue.mock.calls[0][2]).toMatchObject({ path: '/rechecks',
    body: { gameId: 'g', taskId: 'task', selection: 'snapshot', reason: 'Второе решение' } });
});

it('shows task totals for administrators including unattempted tasks', async () => {
  const { props, api } = context();
  props.game.tasks.push({ id: 'unused', number: '4' });
  const read = api.read.getMockImplementation()!;
  api.read.mockImplementation((service, path) => path.startsWith('/task-statistics')
    ? Promise.resolve(page([{ taskId: 'task', attempts: 2, correct: 1, pending: 1, successRate: .5 }]))
    : read(service, path));
  render(<Administration {...props}/>);
  fireEvent.click(screen.getByRole('button', { name: 'Статистика' }));
  const table = await screen.findByRole('table');
  expect(within(table).getByText('50%')).toBeDefined();
  expect(within(table).getByText('—')).toBeDefined();
  fireEvent.click(screen.getByText('Обновить статистику'));
  await waitFor(() => expect(api.read.mock.calls.filter(([, path]) => path === '/task-statistics?gameId=g')).toHaveLength(2));
});
