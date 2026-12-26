const $=s=>document.querySelector(s),all=s=>[...document.querySelectorAll(s)];
const names={bonuses:'Бонусы',domino:'Домино','tic-tac-toe':'Крестики-нолики'};
const statusNames={pending:'Ожидает проверки',checking:'На проверке',checked:'Проверено','appeal-pending':'Подана апелляция','appeal-checking':'Рассматривается апелляция'};
const verdictName=v=>v==='correct'?'Верно':v==='incorrect'?'Неправильно':'—';
const eventNames={KitPrepared:'Комплект подготовлен',TeamKitPrepared:'Комплект команды подготовлен',BlankIssued:'Бланк выпущен',BlanksIssued:'Бланки выпущены',PrintJobCreated:'Печать запрошена',PrintJobCompleted:'PDF подготовлен',ReceiptAccepted:'Ответ принят',VerdictRecorded:'Вердикт вынесен',VerdictIssued:'Вердикт вынесен',VerdictCorrected:'Вердикт исправлен',AppealOpened:'Апелляция подана',AppealResolved:'Апелляция рассмотрена',AppealUsageReturned:'Квота апелляции возвращена',IntakeClosed:'Приём закрыт',AllChecksCompleted:'Все проверки завершены'};
const esc=v=>String(v??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
let state={games:[],events:[]},current,photoToken=null,photoReady=false,work=null,appealWork=null,checks=[],refreshing=false,dirty=true;
let records=JSON.parse(localStorage.getItem('olympiad-demo-records')||'{}');
const record=()=>records[current.id]??=( {blanks:[],selected:null,kit:null,job:null} );
const persist=()=>localStorage.setItem('olympiad-demo-records',JSON.stringify(records));
function notify(text,error=false){$('#notice').hidden=false;$('#notice').className=error?'error':'';$('#notice').textContent=text;}
async function request(path,method='GET',body,role,token){const r=await fetch(path,{method,headers:{'content-type':'application/json','x-demo-role':role||$('#role').value,...(token?{'Assignment-Token':token}:{})},body:body===undefined?undefined:JSON.stringify(body)});const text=await r.text();let value;try{value=text?JSON.parse(text):null;}catch{value=text;}if(!r.ok){const e=Error(value?.code||value?.message||String(value));e.detail=value;e.status=r.status;throw e;}return value;}
const api=(s,p,m='GET',b,r,t)=>request('/api/'+s+p,m,b,r,t);
function requireGame(){if(!current)throw Error('Создайте игру');}
let pageGame;
let cursors = ['0'];
let nextCursor = null;
function renderQueueCounts(items, paged) {
  const suffix = paged ? ' на странице' : '';
  const answers = items.filter(c => c.status === 'pending').length;
  const appeals = items.filter(c => c.status === 'appeal-pending').length;
  $('#next').textContent = `Взять следующий ответ (${answers}${suffix})`;
  $('#next-appeal').textContent = `Взять апелляцию (${appeals}${suffix})`;
}
$('#checks-back').onclick = () => {
  if (cursors.length < 2) return;
  cursors.pop();
  nextCursor = null;
  refresh();
};
$('#checks-forward').onclick = () => {
  if (!nextCursor) return;
  cursors.push(nextCursor);
  nextCursor = null;
  refresh();
};
function action(selector,fn){$(selector).onclick=async()=>{const btn=$(selector);btn.disabled=true;try{requireGame();await fn();await refresh();}catch(e){notify(`HTTP ${e.status||''} · ${e.message}`,true);console.error(e);}finally{btn.disabled=false;}};}
function showTab(name){all('[data-page]').forEach(e=>e.hidden=e.dataset.page!==name);all('[data-tab]').forEach(e=>e.classList.toggle('active',e.dataset.tab===name));}
all('[data-tab]').forEach(b=>b.onclick=()=>showTab(b.dataset.tab));
$('#new-toggle').onclick=()=>$('#new-form').hidden=!$('#new-form').hidden;
$('#new-form').onsubmit=async e=>{e.preventDefault();try{const g=await request('/demo/game','POST',{name:$('#game-name').value,system:$('#system').value});current=g;localStorage.setItem('olympiad-demo-game',g.id);dirty=true;$('#new-form').hidden=true;work=appealWork=null;photoReady=false;await refresh();notify('Новая игра готова. Начните с выпуска бланков.');showTab('materials');}catch(e){notify(e.message,true);}};
$('#games').onchange=()=>{current=state.games.find(g=>g.id===$('#games').value);localStorage.setItem('olympiad-demo-game',current.id);dirty=true;work=appealWork=null;photoReady=false;photoToken=null;renderWork();refresh();};
function renderGame(){
 const select=$('#games');if(dirty||select.options.length!==state.games.length){select.innerHTML=state.games.map(g=>`<option value="${g.id}">${esc(g.name)} · ${names[g.system]}</option>`).join('');if(current)select.value=current.id;}
 if(!current){$('#new-form').hidden=false;return;}
 $('#game-info').textContent=`${current.teamName} · ${current.status==='running'?'Приём открыт':'Приём закрыт'}${current.lateSubmissionAllowed?' · Поздняя сдача разрешена':''}`;
 if(dirty){$('#task').innerHTML=current.tasks.map(t=>`<option value="${t.id}">№${t.number} · ${esc(t.statement)}</option>`).join('');renderBlanks();dirty=false;}
}
function renderBlanks(){const r=record();$('#blank-count').textContent=r.blanks.length;$('#kit-info').textContent=r.kit?`Комплект: ${r.kit.answerBlankCount} бланка, ${r.kit.taskCardCount} карточки заданий`:'Комплект ещё не создан';$('#blanks').classList.toggle('empty',!r.blanks.length);$('#blanks').innerHTML=r.blanks.length?r.blanks.map(b=>`<button data-blank="${b.id}" class="${r.selected===b.id?'selected':''}"><strong>Бланк №${b.number}</strong> · Задача №${esc(b.taskNumber)}${b.modifier?' · '+(b.modifier.kind==='add'?'+':'×')+b.modifier.value:''}<br><small>${b.id.slice(0,8)} · Подписанный QR</small></button>`).join(''):'Создайте комплект или дополнительный бланк.';all('[data-blank]').forEach(b=>b.onclick=()=>{r.selected=b.dataset.blank;persist();renderBlanks();});$('#scan-blank').innerHTML=r.blanks.map(b=>`<option value="${b.id}">Бланк №${b.number} · Задача №${b.taskNumber}</option>`).join('');$('#scan-blank').value=r.selected||'';}
$('#scan-blank').onchange=()=>{record().selected=$('#scan-blank').value;persist();renderBlanks();photoReady=false;};
action('#kit',async()=>{const kit=await api('materials','/kits','POST',{gameId:current.id,teamId:current.teamId});const r=record();r.kit=kit;r.blanks=await Promise.all(kit.blankIds.map(id=>api('materials','/blanks/'+id)));r.selected=r.blanks[0]?.id;persist();renderBlanks();notify('Сервис материалов подготовил комплект.');});
action('#issue',async()=>{const kind=$('#modifier').value;const result=await api('materials','/blanks','POST',{gameId:current.id,teamId:current.teamId,taskId:$('#task').value,count:1,modifier:kind==='none'?null:{kind,value:kind==='add'?3:2}});const r=record();r.blanks.push(...result.blanks);r.selected=result.blanks[0].id;persist();renderBlanks();notify('Дополнительный бланк выпущен.');});
action('#print',async()=>{const r=record();if(!r.selected)throw Error('Выберите бланк');r.job=await api('materials','/print-jobs','POST',{gameId:current.id,teamId:current.teamId,blankIds:[r.selected],taskIds:current.tasks.map(t=>t.id)});persist();notify('Задание печати создано. PDF готовится фоновым обработчиком.');});
async function draw(token){const qr=await request('/demo/qr','POST',{token});const img=new Image();img.src=qr.image;await img.decode();const c=$('#photo'),ctx=c.getContext('2d');c.width=700;c.height=840;ctx.fillStyle='white';ctx.fillRect(0,0,700,840);ctx.fillStyle='#182e49';ctx.font='bold 28px Segoe UI';ctx.fillText('ОЛИМПИАДА · БЛАНК ОТВЕТА',35,50);ctx.font='21px Segoe UI';ctx.fillText(current.teamName,35,92);const b=record().blanks.find(b=>b.id===record().selected);ctx.fillText(`Бланк №${b?.number||'—'} · Задача №${b?.taskNumber||'—'}`,35,130);ctx.drawImage(img,140,165,420,420);ctx.strokeStyle='#a5b6c9';ctx.strokeRect(35,620,630,150);ctx.font='19px Segoe UI';ctx.fillText('Ответ команды:',55,655);ctx.font='italic 66px Georgia';ctx.fillStyle='#244b8b';ctx.fillText($('#answer').value,65,735);await decodePhoto();}
async function decodePhoto(){const c=$('#photo'),ctx=c.getContext('2d'),pixels=ctx.getImageData(0,0,c.width,c.height);const qr=jsQR(pixels.data,pixels.width,pixels.height);photoToken=qr?.data;photoReady=!!qr;$('#qr-status').textContent=qr?'✓ QR прочитан на снимке. Сервер повторит распознавание и проверит подпись.':'QR не читается. Отправка заблокирована.';$('#submit').disabled=!photoReady;}
action('#draw',async()=>{const b=record().blanks.find(b=>b.id===record().selected);if(!b)throw Error('Выберите выпущенный бланк');await draw(b.qrToken);notify('Снимок готов. Переключитесь на роль наблюдателя и отправьте ответ.');});
action('#forged',async()=>{await draw('forged:'+crypto.randomUUID());notify('QR читается, но не зарегистрирован и не подписан сервисом материалов. Попробуйте отправить снимок.');});
$('#upload').onchange=async()=>{const f=$('#upload').files[0];if(!f)return;try{if(f.size>15*1024*1024)throw Error('Максимум 15 МБ');const img=new Image(),u=URL.createObjectURL(f);img.src=u;try{await img.decode();const c=$('#photo');c.width=img.width;c.height=img.height;c.getContext('2d').drawImage(img,0,0);await decodePhoto();}finally{URL.revokeObjectURL(u);}}catch(e){notify(e.message,true);}};
action('#submit', async () => {
  if (!photoReady) throw Error('QR не читается. Отправка заблокирована.');
  const role = $('#role').value;
  let receipt = await api('intake', '/receipts', 'POST', {
    qrToken: photoToken,
    imageBase64: $('#photo').toDataURL('image/png').split(',')[1],
    imageMediaType: 'image/png',
    legibilityConfirmed: $('#legible').checked,
  }, role);
  if (receipt.operationId) {
    const operationId = receipt.operationId;
    $('#receipt-info').textContent = `Снимок сохранён · ${operationId}`;
    notify('Сервер проверяет снимок и допуск.');
    const deadline = Date.now() + 30_000;
    while (Date.now() < deadline) {
      const status = await api('intake', '/operations/' + operationId, 'GET', undefined, role);
      if (status.resultStatus >= 400) throw Error(status.lastError || 'Сдача отклонена');
      if (status.resourceId && status.resultStatus > 0) {
        receipt = await api('intake', '/receipts/' + status.resourceId, 'GET', undefined, role);
        break;
      }
      await new Promise(resolve => setTimeout(resolve, 200));
    }
    if (!receipt.id) return;
  }
  $('#receipt-info').textContent = 'Принят ответ ' + receipt.id + ' · ' + new Date(receipt.acceptedAt).toLocaleTimeString();
  notify('Ответ принят. Событие о сдаче автоматически передаётся в сервис проверки.');
});
action('#close',async()=>{if($('#role').value!=='admin')throw Error('Сроки демонстрационной игры задаёт администратор');current=await request('/demo/deadline','POST',{gameId:current.id});notify('Дедлайны истекли. Приём закрывается; незавершённые проверки и апелляции остаются в очереди.');});
action('#reopen',async()=>{if($('#role').value!=='admin')throw Error('Открывать позднюю сдачу может администратор');current=await request('/demo/deadline','POST',{gameId:current.id,reopen:true});notify('Поздняя сдача открыта, история ответов и проверок сохранена.');});
function renderWork(){const c=appealWork?.check||work;$('#verdict-actions').hidden=!work;$('#appeal-actions').hidden=!appealWork;if(!c){$('#workspace').textContent='Сдайте бланк, затем возьмите ответ из очереди.';return;}$('#workspace').innerHTML=`<h3>${appealWork?'Апелляция · ':''}Задача №${esc(c.taskNumber)}</h3><img src="${esc(c.imageRef.startsWith("/receipts/")?"/api/intake"+c.imageRef:c.imageRef)}" alt="Принятый бланк"><div class="reference">Эталон: <strong>${esc(c.referenceAnswer)}</strong></div>${appealWork?`<p>Исходный вердикт: <strong>${verdictName(c.originalVerdict)}</strong></p>`:''}<p class="muted">Назначено: ${esc(c.assignedTo)} · до ${new Date(c.lease.expiresAt).toLocaleTimeString()}</p>`;}
action('#next',async()=>{work=await api('review','/checks/next','POST',{gameId:current.id});appealWork=null;renderWork();notify(work?'Ответ назначен проверяющему.':'Очередь первичных проверок пуста.');});
action('#next-appeal',async()=>{appealWork=await api('review','/appeals/next','POST',{gameId:current.id});work=null;renderWork();notify(appealWork?'Апелляция назначена проверяющему.':'Очередь апелляций пуста.');});
for(const v of ['correct','incorrect'])action('#'+v,async()=>{if(!work)throw Error('Сначала возьмите ответ');await api('review','/checks/'+work.id+'/verdict','POST',{verdict:v},null,work.lease.token);work=null;renderWork();notify('Вердикт сохранён: '+verdictName(v));});
action('#appeal',async()=>{const id=$('#appeal-check').value;if(!id)throw Error('Нет проверенного задания');await api('review','/appeals','POST',{checkId:id,reason:$('#appeal-reason').value});notify('Апелляция подана. Квота уменьшена, задание снова в очереди проверки.');});
for(const [id,outcome]of [['fix','jury-error-corrected'],['uphold','upheld']])action('#'+id,async()=>{if(!appealWork)throw Error('Сначала возьмите апелляцию');await api('review','/appeals/'+appealWork.id+'/resolve','POST',{outcome,reason:$('#resolution-reason').value,...(id==='fix'?{verdict:'correct'}:{})},null,appealWork.check.lease.token);appealWork=null;renderWork();notify(id==='fix'?'Ошибка жюри исправлена. Одно использование квоты возвращено.':'Исходный вердикт подтверждён.');});
async function refresh(){if(refreshing)return;refreshing=true;try{
 state=await request('/demo/state');if(!current){current=state.games.find(g=>g.id===localStorage.getItem('olympiad-demo-game'))||state.games[0];}else current=state.games.find(g=>g.id===current.id)||current;
 $('#health').innerHTML=state.health.map(h=>`<div><i class="dot ${h.healthy?'':'off'}"></i>${h.service} · :${h.port}</div>`).join('');renderGame();
 if(current){
  const gameId = current.id;
  if (pageGame !== gameId) {
    pageGame = gameId;
    cursors = ['0'];
    nextCursor = null;
    $('#check-pages').hidden = true;
    $('#appeal-check').replaceChildren();
    $('#checks').replaceChildren();
  }
  const cursor = cursors.at(-1);
  const query = new URLSearchParams({ gameId, cursor });
  const page = await api('review', '/checks?' + query, 'GET', undefined, 'admin');
  if (gameId !== current?.id || cursor !== cursors.at(-1)) return;
  checks = page.items;
  nextCursor = page.nextCursor;
  const paged = cursors.length > 1 || !!nextCursor;
  $('#check-pages').hidden = !paged;
  $('#checks-back').disabled = cursors.length === 1;
  $('#checks-forward').disabled = !nextCursor;
  $('#checks-page').textContent = `Страница ${cursors.length}`;
  renderQueueCounts(checks, paged);
  $('#checks').innerHTML=checks.length?checks.map(c=>`<div class="check-row ${c.status.startsWith('appeal')?'appeal':c.revision>1?'changed':''}"><div class="row"><strong>Задача №${esc(c.taskNumber)}</strong><span class="badge">${statusNames[c.status]}</span></div><div class="verdict">${verdictName(c.verdict)}</div><small>${c.originalVerdict?`Исходный: ${verdictName(c.originalVerdict)} · `:''}Изменений: ${c.revision}</small><details><summary>История решения</summary><pre>${esc(JSON.stringify(c.history,null,2))}</pre></details></div>`).join(''):'Нет принятых ответов.';
  const chosen=$('#appeal-check').value;$('#appeal-check').innerHTML=checks.filter(c=>c.verdict).map(c=>`<option value="${c.id}">Задача №${c.taskNumber} · ${verdictName(c.verdict)}</option>`).join('');if(checks.some(c=>c.id===chosen))$('#appeal-check').value=chosen;
  const q=await api('review','/appeal-quotas/'+current.id,'GET',undefined,'admin');$('#quota').textContent=`Апелляции: ${q.remaining} из ${q.limit} доступно`;
  const completion=await api('review','/games/'+current.id+'/completion','GET',undefined,'system');$('#completion').innerHTML=`<p><strong>${completion.complete?'✓ Все проверки завершены':'Ожидается завершение'}</strong></p><p class="muted">${completion.acceptingSubmissions?'Приём ответов открыт':'Приём ответов закрыт'} · ${completion.manifestReceived?'Список сданных ответов получен':'Ожидается итоговый список сдач'}<br>Непроверенных: ${completion.pendingCheckIds.length} · Апелляций в работе: ${completion.pendingAppealIds.length}</p><details><summary>Данные API</summary><pre>${esc(JSON.stringify(completion,null,2))}</pre></details>`;
  const job=record().job;if(job){const j=await api('materials','/print-jobs/'+job.id,'GET',undefined,'admin');$('#pdf-status').innerHTML=j.status==='completed'?`<p>✓ PDF готов · <a href="/api/materials/print-jobs/${j.id}/artifact" target="_blank">Открыть / распечатать PDF ↗</a></p>`:`<p>Статус: ${esc(j.status)} ${esc(j.error||'')}</p>`;}
 }
 const events=state.events.filter(e=>!current||e.data.gameId===current.id);$('#events').innerHTML=events.length?events.map(e=>`<div class="entry"><strong>${esc(eventNames[e.type]||e.type)}</strong><code>${esc(e.type)} · ${new Date(e.occurredAt).toLocaleTimeString()}</code><details><summary>Данные события</summary><pre>${esc(JSON.stringify(e,null,2))}</pre></details></div>`).join(''):'События появятся после действий.';
 $('#requests').innerHTML=state.requests.filter(r=>!r.path.startsWith('/health')).slice(0,40).map(r=>`<div class="entry"><strong>${r.status} · ${r.service} · ${r.ms} мс</strong><code>${r.method} ${esc(r.path)} · ${esc(r.role)}</code></div>`).join('');
 }catch(e){console.error(e);}finally{refreshing=false;}}
$('#refresh').onclick=refresh;$('#submit').disabled=true;await refresh();setInterval(refresh,2500);


