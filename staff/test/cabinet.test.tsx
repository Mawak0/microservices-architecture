import 'fake-indexeddb/auto';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { StaffApp, type Area } from '../src/app';
import { OutboxStore } from '../src/outbox-store';

const directory = { tournaments: [{ id: 't', name: 'Финал', games: [
  { id: 'g', name: 'Бонусы', tasks: [], teams: [] }, { id: 'd', name: 'Домино', tasks: [], teams: [] },
] }] };
const areas: Area[] = [
  { id: 'c', role: 'checker', title: 'Проверка', view: ({ game, setDirty }) =>
    <button onClick={() => setDirty(true)}>{game.name + ' · проверка'}</button> },
  { id: 'o', role: 'observer', title: 'Приём', view: () => <p>Бланки</p> },
];
const answer = (data: unknown, status = 200) => new Response(JSON.stringify(data), { status });
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.restoreAllMocks(); sessionStorage.clear(); });

it('shows only authorized rooms and guards an unfinished action on game switch', async () => {
  vi.stubGlobal('fetch', vi.fn(async (path: string) =>
    path === '/api/session' ? answer({ id: 'checker', roles: ['checker'] }) : answer(directory)));
  const confirm = vi.spyOn(window, 'confirm').mockReturnValueOnce(false).mockReturnValueOnce(true);
  render(<StaffApp areas={areas}/>);
  const picker = await screen.findByLabelText('Игра');
  expect(screen.queryByRole('button', { name: 'Приём' })).toBeNull();
  fireEvent.change(picker, { target: { value: 'g' } });
  fireEvent.click(screen.getByText('Бонусы · проверка'));
  fireEvent.change(picker, { target: { value: 'd' } });
  expect(screen.queryByText('Домино · проверка')).toBeNull();
  fireEvent.change(picker, { target: { value: 'd' } });
  expect(screen.getByText('Домино · проверка')).toBeDefined();
  expect(confirm).toHaveBeenCalledTimes(2);
  fireEvent(window, new Event('offline'));
  expect(screen.getByText('На связи')).toBeDefined();
});

it('returns to login and does not show another profile’s queue', async () => {
  const store = new OutboxStore();
  await store.create({ actorId: 'other', gameId: 'g', key: 'foreign', path: '/receipts', service: 'intake',
    state: 'conflict', label: 'Чужой бланк', createdAt: 0 });
  await store.create({ actorId: 'self', gameId: 'g', key: 'mine', path: '/receipts', service: 'intake',
    state: 'conflict', label: 'Мой бланк', error: 'QR_UNREADABLE', createdAt: 0 });
  const sender = vi.fn(async (path: string) => path === '/api/session'
    ? answer({ id: 'self', roles: ['observer', 'checker'] }) : answer(directory));
  sender.mockResolvedValueOnce(answer({ code: 'UNAUTHENTICATED' }, 401));
  vi.stubGlobal('fetch', sender);
  const { unmount } = render(<StaffApp areas={areas}/>);
  expect((await screen.findByText('Войти')).getAttribute('href')).toBe('/auth/login');
  unmount();
  render(<StaffApp areas={areas}/>);
  expect(await screen.findByText(/Мой бланк/)).toBeDefined();
  expect(screen.queryByText(/Чужой бланк/)).toBeNull();
  vi.spyOn(window, 'confirm').mockReturnValue(true);
  fireEvent.click(screen.getByRole('button', { name: 'Убрать', hidden: true }));
  await waitFor(() => expect(screen.queryByText(/Мой бланк/)).toBeNull());
});

it('offers recovery when the catalog could not be read', async () => {
  const sender = vi.fn(async (path: string) => path === '/api/session'
    ? answer({ id: 'a', roles: [] }) : answer(directory));
  sender.mockRejectedValueOnce(new TypeError('offline'));
  vi.stubGlobal('fetch', sender);
  render(<StaffApp areas={[]}/>);
  expect(await screen.findByRole('alert')).toBeDefined();
  fireEvent.click(screen.getByRole('button', { name: 'Повторить' }));
  expect(await screen.findByLabelText('Игра')).toBeDefined();
});


it('refreshes accessible games when the cabinet regains focus', async () => {
  const actor = { id: 'revoked-game-user', roles: ['checker'] };
  const preference = 'staff-game:' + actor.id;
  sessionStorage.setItem(preference, 'g');
  const listen = vi.spyOn(window, 'addEventListener');
  let available: unknown = directory;
  vi.stubGlobal('fetch', vi.fn(async (path: string) =>
    path === '/api/session' ? answer(actor) : answer(available)));
  render(<StaffApp areas={areas}/>);
  expect(await screen.findByText('Бонусы · проверка')).toBeDefined();
  await waitFor(() => expect(listen).toHaveBeenCalledWith('focus', expect.any(Function)));
  available = { tournaments: [] };
  fireEvent.focus(window);
  await waitFor(() => {
    expect(screen.queryByText('Бонусы · проверка')).toBeNull();
    expect(screen.queryByRole('option', { name: 'Бонусы' })).toBeNull();
    expect(sessionStorage.getItem(preference)).toBeNull();
  });
});

it('retries a rejected retake with its saved image and a fresh command key only after confirmation', async () => {
  const actor = { id: 'retry-photo-user', roles: ['observer'] };
  const body = { qrToken: 'qr', imageBase64: 'cGhvdG8=', imageMediaType: 'image/jpeg',
    legibilityConfirmed: true, checkId: 'check', retakeId: 'retake' };
  const store = new OutboxStore();
  await store.create({ actorId: actor.id, gameId: 'g', key: 'rejected-photo', path: '/receipts/receipt/retakes',
    service: 'intake', state: 'conflict', label: 'Пересъёмка', createdAt: 0, body, error: 'RETAKE_APPROVAL_REQUIRED' });
  let submit: RequestInit | undefined;
  vi.stubGlobal('fetch', vi.fn(async (path: string, init?: RequestInit) => {
    if (path === '/api/session') return answer(actor);
    if (path === '/api/context') return answer(directory);
    submit = init;
    return answer({ id: 'stored-retake' });
  }));
  vi.spyOn(window, 'confirm').mockReturnValueOnce(false).mockReturnValueOnce(true);
  render(<StaffApp areas={areas}/>);
  const retry = await screen.findByText('Повторить отправку');
  fireEvent.click(retry);
  expect(submit).toBeUndefined();
  fireEvent.click(retry);
  await waitFor(async () => {
    const [job] = await store.list(actor.id);
    expect(job.state).toBe('done');
    expect(job.key).not.toBe('rejected-photo');
  });
  expect(JSON.parse(String(submit?.body))).toEqual(body);
  expect(new Headers(submit?.headers).get('Idempotency-Key')).not.toBe('rejected-photo');
});
