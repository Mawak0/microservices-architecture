import 'fake-indexeddb/auto';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import type { Workstation } from '../src/app';
import { OutboxStore } from '../src/outbox-store';
import type { Job } from '../src/queue';
import { Administration } from '../src/reviewer/admin';
import { validLease, type Work } from '../src/reviewer/work';
import { StaffApi } from '../src/api';
import { Checker } from '../src/reviewer/checker';
import { IDBFactory } from 'fake-indexeddb';

afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.restoreAllMocks(); sessionStorage.clear(); });
const game = { id:'g', name:'Игра А', teams:[{id:'t1',name:'Первая'},{id:'t2',name:'Вторая'}],tasks:[{id:'task',number:'1'}] };
const check = { id:'check-old', receiptId:'receipt', teamId:'t1',taskNumber:'1',referenceAnswer:'5',
  imageVersion:1,revision:1,status:'checked',verdict:'incorrect',history:[] };
function adminContext() {
  let holdSearch = false;
  const api = {read:vi.fn(async (_:string,path:string)=>{
    if(path.startsWith('/checks/search')) {
      if(holdSearch) return new Promise(()=>{});
      return {items:[check],nextOffset:null};
    }
    if(path.startsWith('/retakes')) return {items:[],nextOffset:null};
    if(path.startsWith('/appeal-quotas'))return {remaining:1,limit:1};
    if(path.startsWith('/review-queues'))return {answers:1,appeals:0};
    return check;
  }),artifact:vi.fn(async ()=>new Blob(['form'])),command:vi.fn()};
  const queue = {enqueue:vi.fn(async (gameId,label,cmd) => ({...cmd,gameId,label,key:'lost-retake',actorId:'admin-audit',state:'queued',createdAt:Date.now()})),
    flush:vi.fn(async()=>{}),list:vi.fn(async()=>[])};
  const props = {actor:{id:'admin-audit',roles:['admin']},game,api,queue,jobs:[],online:true,setDirty:vi.fn(),drafts:new OutboxStore(new IDBFactory())} as unknown as Workstation;
  return {props,api,queue,hold:()=>holdSearch=true};
}
it('hides the previous team’s review cases while the new filter is loading',async()=>{
  const {props,hold}=adminContext();
  render(<Administration {...props}/>);
  fireEvent.click(screen.getByRole('button', { name: 'Проверки' }));
  await screen.findByRole('button',{name:'Открыть задачу 1'});
  hold();
  fireEvent.change(screen.getByLabelText('Команда'),{target:{value:'t2'}});
  expect(screen.queryByRole('button',{name:'Открыть задачу 1'})).toBeNull();
});
it('reconciles locally staged admin retake after the outbox row disappears before the first snapshot',async()=>{
  const {props,queue}=adminContext();
  URL.createObjectURL=vi.fn(()=> 'blob:photo'); URL.revokeObjectURL=vi.fn();
  vi.spyOn(window,'confirm').mockReturnValue(true);
  const view=render(<Administration {...props}/>);
  fireEvent.click(screen.getByRole('button', { name: 'Проверки' }));
  fireEvent.click(await screen.findByRole('button',{name:'Открыть задачу 1'}));
  const request=await screen.findByRole('button',{name:'Запросить пересъёмку',exact:true});
  await waitFor(()=>expect((request as HTMLButtonElement).disabled).toBe(false));
  fireEvent.click(request);
  await screen.findByText('Запрос пересъёмки в очереди отправки.');
  // Equivalent to a rejected command removed by another tab before the app
  // observes its queued or terminal state. Server still reports a checked case.
  view.rerender(<Administration {...props} jobs={[]}/>);
  await waitFor(()=>expect(queue.enqueue).toHaveBeenCalledTimes(1));
  await waitFor(()=>expect((request as HTMLButtonElement).disabled).toBe(false),{timeout:2000});
});

it('uses shared monotonic server time rather than the device wall clock for leases', async () => {
  const epoch = Date.UTC(2026, 9, 14);
  vi.spyOn(Date, 'now').mockReturnValue(epoch + 3600000);
  const api = new StaffApi('checker', vi.fn(async () =>
    Response.json({}, {headers: {Date:new Date(epoch).toUTCString()}})));
  const other = api.forGame('other');
  await api.forGame('g').read('review', '/checks/activity');
  const work = {id:'c',lane:'checks',check:{...check,lease:{token:'server',expiresAt:new Date(epoch+120000).toISOString()}}} as Work;
  expect(validLease(work, other.serverNow())).toBe(true);
  expect(Math.abs(other.serverNow() - epoch)).toBeLessThan(3000);
});
it('invalidates the shown checker card when another tab completes an action on it between snapshots',async()=>{
  const valid = {...check,status:'checking',lease:{token:'lease-1',expiresAt:new Date(Date.now()+600000).toISOString()},
    imageRef:'/receipts/receipt/image/versions/1'};
  let active=true;
  const api={read:vi.fn(async(_s:string,path:string)=>path.startsWith('/checks/activity')
      ?{assignments:active?[valid]:[],decisions:[],nextOffset:null}:{answers:1,appeals:0}),
    command:vi.fn(async()=>undefined),artifact:vi.fn(async()=>new Blob(['form']))};
  const queue={enqueue:vi.fn(),flush:vi.fn(async()=>{}),list:vi.fn(async()=>[])};
  URL.createObjectURL=vi.fn(()=> 'blob:photo'); URL.revokeObjectURL=vi.fn();
  const props={actor:{id:'checker',roles:['checker']},game,api,queue,jobs:[],online:true,setDirty:vi.fn()} as unknown as Workstation;
  const view=render(<Checker {...props}/>);
  fireEvent.click(await screen.findByText('Взять следующую карточку'));
  await screen.findByRole('img',{name:'Бланк задачи 1'});
  active=false;
  // The durable queue removes token/body on completion; this tab did not see the pending state.
  const done:Job={key:'other-tab-done',actorId:'checker',gameId:'g',service:'review',path:'/checks/check-old/verdict',
      label:'Вердикт · задача 1',state:'done',createdAt:1,resultId:'check-old'};
  view.rerender(<Checker {...props} jobs={[done]}/>);
  await waitFor(()=>expect(screen.queryByRole('button',{name:'Верно · 1'})?.hasAttribute('disabled') ?? true).toBe(true),{timeout:2000});
});
