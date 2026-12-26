import 'fake-indexeddb/auto';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { StaffApp, type Area, type Workstation } from '../src/app';
import { useQuery } from '../src/query';
import { observerAreas } from '../src/observer';
import { OutboxStore } from '../src/outbox-store';
import { reviewAreas } from '../src/reviewer';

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
  expect(screen.getByRole('heading', { name: 'Проверка' })).toBeDefined();
  expect(screen.getByRole('main').contains(picker)).toBe(true);
  expect(screen.queryByRole('button', { name: 'Приём' })).toBeNull();
  fireEvent.change(picker, { target: { value: 'g' } });
  fireEvent.click(screen.getByText('Бонусы · проверка'));
  fireEvent.change(screen.getByLabelText('Игра'), { target: { value: 'd' } });
  expect(screen.queryByText('Домино · проверка')).toBeNull();
  fireEvent.change(screen.getByLabelText('Игра'), { target: { value: 'd' } });
  expect(screen.getByText('Домино · проверка')).toBeDefined();
  expect(confirm).toHaveBeenCalledTimes(2);
  fireEvent(window, new Event('offline'));
  expect(screen.getByText('Онлайн')).toBeDefined();
});

it('opens each administrator section immediately when the catalog contains one game', async () => {
  sessionStorage.setItem('staff-game:admin', 'removed-game');
  const onlyGame = { tournaments: [{ ...directory.tournaments[0], games: [directory.tournaments[0].games[0]] }] };
  vi.stubGlobal('fetch', vi.fn(async (path: string) => {
    if (path === '/api/session') return answer({ id: 'admin', roles: ['admin'] });
    if (path === '/api/context') return answer(onlyGame);
    return answer({ items: [], nextOffset: null });
  }));

  render(<StaffApp areas={[...observerAreas, ...reviewAreas]}/>);
  expect((await screen.findByLabelText<HTMLSelectElement>('Игра')).value).toBe('g');
  const sections = [
    ['Печать', 'Печатные материалы'],
    ['Приём бланков', 'Приём бланков'],
    ['Проверка ответов', 'Проверка ответов'],
    ['Администрирование', 'Администрирование проверки'],
  ];
  for (const [tab, heading] of sections) {
    const button = screen.getByRole('button', { name: tab, exact: true });
    fireEvent.click(button);
    expect(button.getAttribute('aria-current')).toBe('page');
    expect(screen.getByRole('heading', { name: heading, exact: true })).toBeDefined();
    if (tab === 'Печать') {
      expect(await screen.findByText('Бланки по этим фильтрам не найдены.')).toBeDefined();
      expect(screen.getByText('Заданий печати пока нет.')).toBeDefined();
    }
  }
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
  expect(await screen.findByText('Нет доступных разделов')).toBeDefined();
  expect(screen.queryByRole('alert')).toBeNull();
});

it('does not reload an idle list when the local outbox is polled, but refreshes it on focus', async () => {
  vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
  sessionStorage.setItem('staff-game:idle-user', 'g');
  const sender = vi.fn(async (path: string) => path === '/api/session'
    ? answer({ id: 'idle-user', roles: ['observer'] }) : path === '/api/context' ? answer(directory) : answer({ items: [] }));
  vi.stubGlobal('fetch', sender);
  function List({ api, game, jobs }: Workstation) {
    const list = useQuery(signal => api.read<{ items: unknown[] }>('materials', '/blanks?gameId=' + game.id, signal), [api, game.id, jobs]);
    return <p>{list.data ? 'Список загружен' : 'Загрузка'}</p>;
  }
  render(<StaffApp areas={[{ id: 'list', role: 'observer', title: 'Список', view: List }]}/>);
  await screen.findByText('Список загружен');
  const reads = () => sender.mock.calls.filter(([path]) => path.startsWith('/api/materials/blanks')).length;
  expect(reads()).toBe(1);
  await new Promise(resolve => setTimeout(resolve, 4200));
  expect(reads()).toBe(1);
  fireEvent.focus(window);
  await waitFor(() => expect(reads()).toBe(2));
}, 10_000);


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
