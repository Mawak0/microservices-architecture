import 'fake-indexeddb/auto';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { StaffApp, type Workstation } from '../src/app';
import { OutboxStore } from '../src/outbox-store';
import { ScanWorkplace } from '../src/observer/scan-workplace';
import { Checker } from '../src/reviewer/checker';
import { Administration } from '../src/reviewer/admin';
import type { Job } from '../src/queue';
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.restoreAllMocks(); sessionStorage.clear(); });
const game={id:'g',name:'Игра',teams:[{id:'team',name:'Команда'}],tasks:[{id:'task',number:'1'}]};
const directory={tournaments:[{id:'t',name:'Финал',games:[game]}]};
const actor={id:'audit-previous-snapshot-owner',roles:['observer']};
const scan={qrToken:'qr',imageBase64:'AA==',imageMediaType:'image/png' as const,url:'data:image/png;base64,AA=='};
it('previous account draft must not be destroyed after account switching',async()=>{
  const store=new OutboxStore();
  await store.saveDraft(actor.id,game.id,{key:'audit-snapshot',scan});
  let owner=actor.id;
  vi.stubGlobal('fetch',vi.fn(async (path:string)=>
    Response.json(path==='/api/session'?{id:owner,roles:actor.roles}:path==='/api/context'?directory:
      path.includes('/receipts/preview')?{blankId:'blank',teamId:'team',taskNumber:'1'}:{items:[],nextOffset:null})));
  vi.spyOn(window,'confirm').mockReturnValue(true);
  render(<StaffApp areas={[{id:'observer',title:'Сканирование',role:'observer',view:ScanWorkplace}]}/>);
  await screen.findByAltText('Снимок для отправки', {}, { timeout: 3000 });
  const submit = screen.getByRole<HTMLButtonElement>('button', { name: 'Снимок чёткий — отправить' });
  await waitFor(() => expect(submit.disabled).toBe(false), { timeout: 3000 });
  owner='replacement';
  fireEvent.click(screen.getByRole('button',{name:'Переснять'}));
  await waitFor(() => expect(screen.queryByAltText('Снимок для отправки')).toBeNull(), { timeout: 3000 });
  expect((await store.loadDrafts(actor.id,game.id)).map(x=>x.key)).toContain('audit-snapshot');
});

const valid={id:'check',receiptId:'receipt',teamId:'team',taskNumber:'1',referenceAnswer:'5',status:'checking',
  imageVersion:1,revision:0,lease:{token:'lease',expiresAt:new Date(Date.now()+600000).toISOString()},
  imageRef:'/receipts/receipt/image/versions/1'};
it('checker disables stale card when an authoritative activity refresh reports no own lease, even if action row vanished',async()=>{
  let active=true;
  const read=vi.fn(async (_s:string,path:string)=>path.startsWith('/checks/activity')
      ?{assignments:active?[valid]:[],decisions:[],nextOffset:null}:{answers:0,appeals:0});
  const api={read,command:vi.fn(async()=>undefined),artifact:vi.fn(async()=>new Blob(['image']))};
  const queue={enqueue:vi.fn(),flush:vi.fn(),list:vi.fn(async()=>[])};
  URL.createObjectURL=vi.fn(()=> 'blob:photo'); URL.revokeObjectURL=vi.fn();
  const props={actor:{id:'checker',roles:['checker']},game,games:[game],api,queue,jobs:[],online:true,setDirty:vi.fn()} as unknown as Workstation;
  render(<Checker {...props}/>);
  fireEvent.click(await screen.findByText('Взять следующую карточку'));
  await screen.findByRole('img',{name:'Бланк задачи 1'});
  const button=screen.getByRole<HTMLButtonElement>('button',{name:'Верно · 1'});
  expect(button.disabled).toBe(false);
  const before=read.mock.calls.length;
  active=false;
  fireEvent.focus(window);
  await waitFor(()=>expect(read.mock.calls.length).toBeGreaterThan(before));
  await waitFor(()=>expect(screen.queryByRole<HTMLButtonElement>('button',{name:'Верно · 1'})?.disabled ?? true).toBe(true));
});
it('admin must not allow another retake while original access-denied command remains pending',async()=>{
  const check={...valid,status:'checked',verdict:'incorrect',lease:undefined,history:[]};
  const api={read:vi.fn(async (_s:string,path:string)=>path.startsWith('/checks/search')?{items:[check],nextOffset:null}
    :path.startsWith('/retakes')?{items:[],nextOffset:null}:path.startsWith('/appeal-quotas')?{remaining:1,limit:1}
    :path.startsWith('/review-queues')?{answers:1,appeals:0}:check),
    command:vi.fn(),artifact:vi.fn(async()=>new Blob(['image']))};
  const job:Job={key:'old',actorId:'admin',gameId:game.id,service:'review',path:'/checks/check/retakes',label:'Запрос пересъёмки',
    state:'conflict',error:'GAME_ACCESS_DENIED',createdAt:0,body:{revision:0,imageVersion:1}};
  const queue={enqueue:vi.fn(),flush:vi.fn(),list:vi.fn(async()=>[job])};
  URL.createObjectURL=vi.fn(()=> 'blob:photo'); URL.revokeObjectURL=vi.fn();
  const props={actor:{id:'admin',roles:['admin']},game,api,queue,jobs:[job],online:true,setDirty:vi.fn()} as unknown as Workstation;
  render(<Administration {...props}/>);
  fireEvent.click(screen.getByRole('button', { name: 'Проверки' }));
  fireEvent.click(await screen.findByRole('button',{name:'Открыть задачу 1'}));
  await screen.findByRole('img',{name:'Версия 1'});
  expect(screen.getByRole<HTMLButtonElement>('button',{name:'Запросить пересъёмку',exact:true}).disabled).toBe(true);
});

it('rechecks the active image version before enabling a verdict after viewing history', async () => {
  const previous = { ...valid, id: 'old', status: 'checked', lease: undefined, verdict: 'correct' };
  let imageVersion = 1;
  const api = {
    read: vi.fn(async (_service: string, path: string) => {
      if (path.startsWith('/checks/activity'))
        return { assignments: [{ ...valid, imageVersion }], decisions: [previous], nextOffset: null };
      return path === '/checks/old' ? previous : { answers: 0, appeals: 0 };
    }),
    command: vi.fn(),
    artifact: vi.fn(async () => new Blob(['image'])),
  };
  const queue = { enqueue: vi.fn(), flush: vi.fn(), list: vi.fn(async () => []) };
  URL.createObjectURL = vi.fn(() => 'blob:photo');
  URL.revokeObjectURL = vi.fn();
  const props = { actor: { id: 'checker', roles: ['checker'] }, game, api, queue,
    jobs: [], online: true, setDirty: vi.fn() } as unknown as Workstation;
  render(<Checker {...props}/>);
  fireEvent.click(await screen.findByText('Взять следующую карточку'));
  await screen.findByAltText('Бланк задачи 1');
  fireEvent.click(screen.getByText('Предыдущий бланк'));
  await screen.findByAltText('Снимок из истории');
  imageVersion = 2;
  fireEvent.click(screen.getByText('Закрыть просмотр'));
  fireEvent.keyDown(window, { key: '1' });
  await screen.findByText('Назначение изменилось. Получите актуальную карточку.');
  expect(screen.queryByAltText('Бланк задачи 1')).toBeNull();
  expect(queue.enqueue).not.toHaveBeenCalled();
});
