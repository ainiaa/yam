// Author: Jeff.Liu. Use the native message lifecycle to identify a desktop submission.
import {AsyncLocalStorage} from 'node:async_hooks';
import {basename} from 'node:path';

const idPattern = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const nativeId = ctx => basename(ctx?.sessionManager.getSessionFile() ?? '', '.jsonl');
const usableText = text => typeof text === 'string' && text.trim() && !text.trimStart().startsWith('/') &&
 Buffer.byteLength(text) <= 12 * 1024 && !/[\x00-\x08\x0b-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/u.test(text);
const messageText = message => typeof message.content === 'string' ? message.content : message.content
 ?.filter(part => part?.type === 'text' && typeof part.text === 'string').map(part => part.text).join('\n');

const nativeSelection = value => typeof value === 'string' && value.trim() && value.length <= 256 &&
 !/[\p{Cc}\p{Cf}]/u.test(value) && !['auto','automatic','default','unknown'].includes(value.toLowerCase());
export function turnExecution(turnId,model,effort,provider){
 if(!turnId || !nativeSelection(model))return undefined;
 return {turnId,model,...(nativeSelection(effort)||effort==='default')?{effort}:{},...nativeSelection(provider)?{provider}:{}};
}

// Paged process transcripts keep the original aggregate preview budget across more short rows.
const messagePreviewLimit = 4000;
const messagePageSize = 16;
export function retainedConversationMessages() {
 const messages = new Map(), replayed = new Set();
 let units = 0, historyLimited = false;
 function put(id, role, text, append = false) {
  if (typeof id !== 'string' || !id || id.length > 160 || /[\p{Cc}\p{Cf}]/u.test(id) || typeof text !== 'string' || !text) return;
  const previous = messages.get(id);
  if (append && previous?.truncated) return;
  const prefix = append ? previous?.text ?? '' : '';
  const available = messagePreviewLimit - prefix.length;
  const truncated = text.length > available;
  let preview = prefix + text.slice(0, available);
  // A cut between surrogate halves must not introduce a replacement character.
  if (truncated && /[\uD800-\uDBFF]$/.test(preview)) preview = preview.slice(0,-1);
  const row = {id, role, text:preview.toWellFormed(), ...(truncated ? {truncated:true} : {})};
  units += row.text.length - (previous?.text.length ?? 0);
  messages.set(id, row);
  while (messages.size > 500 || units > messagePageSize * messagePreviewLimit) {
   const oldest = messages.values().next().value;
   units -= oldest.text.length;
   messages.delete(oldest.id);
   historyLimited = true;
  }
 }
 function replay(id,role,text) {
  if(!text)return;
  if(replayed.has(id)){
   if(messages.has(id))put(id,role,text,true);
   return;
  }
  // Cap ID tracking separately so a late chunk cannot resurrect an evicted message.
  if(replayed.size>=16384){historyLimited=true;return;}
  replayed.add(id);
  put(id,role,text);
 }
 function page(before) {
  if (before !== undefined && !messages.has(before)) {
   if (typeof before !== 'string' || !before || before.length > 160 || /[\p{Cc}\p{Cf}]/u.test(before)) return null;
   return {messages:[],expiredCursor:before};
  }
  const rows = [...messages.values()];
  const end = before === undefined ? rows.length : rows.findIndex(row => row.id === before);
  const start = Math.max(0, end - messagePageSize);
  return {messages:rows.slice(start,end), ...(start ? {beforeCursor:rows[start].id} : {}),
   ...(historyLimited ? {historyLimited:true} : {})};
 }
 function markStopped(id,stopReason) {
  const row=messages.get(id);
  if(row)row.stopReason=stopReason;
 }
 return {put, replay, finishReplay:()=>replayed.clear(), page, markStopped};
}

function recentMessages(ctx,before) {
 const branch=ctx.sessionManager.getBranch();
 const end=before===undefined?branch.length:branch.findIndex(entry=>entry.id===before);
 if(end<0)return null;
 const page=[];
 for(let index=end-1;index>=0;index--){
  const entry=branch[index],message=entry.message;
  if(entry.type!=='message'||!['user','assistant'].includes(message?.role))continue;
  const text=messageText(message);
  if(text)page.push({entry,message,text});
  if(page.length===17)break;
 }
 const more=page.length===17;
 if(more)page.pop();
 const rows = [];
 let userAt;
 for (const {entry,message,text} of page.reverse()) {
  if(message.role==='user')userAt=Number.isSafeInteger(message.timestamp)?message.timestamp:undefined;
  const row={id:entry.id,role:message.role,text:text.slice(0,messagePreviewLimit).toWellFormed(),...(text.length>messagePreviewLimit?{truncated:true}:{})};
  if(message.role==='assistant'){
   for(const [key,value] of [['model',message.model],['provider',message.provider],['effort',message.thinkingLevel]])
    if(typeof value==='string'&&value.length&&value.length<=256&&!/[\p{Cc}\p{Cf}]/u.test(value))row[key]=value;
   if(Number.isSafeInteger(message.durationMs)&&message.durationMs>=0){
    const processing=Number.isSafeInteger(message.timestamp)&&userAt!==undefined&&message.timestamp>=userAt?message.timestamp-userAt:0;
    if(Number.isSafeInteger(processing+message.durationMs))row.durationMs=processing+message.durationMs;
   }
  }
  rows.push(row);
 }
 return {messages:rows,...more?{beforeCursor:rows[0].id}:{}};
}

export function ompConversationSettings(pi,{approval,routed=false}={}) {
 const key=model=>model.provider+'/'+model.id;
 const catalog=ctx=>(ctx.modelRegistry?.getAvailable?.()??[]).filter(model=>model.api!=='pi-virtual'&&model.provider!=='yam');
 const choice=(value,label=value)=>({value,label:String(label).slice(0,256).toWellFormed()});
 const scope=pi.pi?.settings;
 const permission=()=>scope&&approval?.get?.(scope);
 return {
  options(ctx){
   const rows=[];
   const mode=permission();
   if(typeof mode==='string'&&typeof approval?.override==='function'){
    const labels={'always-ask':'Ask','always-ask-cached':'Ask and remember in session',write:'Allow workspace edits',yolo:'Full access from CLI settings'};
    const values=(approval.definition?.values??[]).filter(value=>Object.hasOwn(labels,value)&&(value!=='yolo'||mode===value));
    if(values.includes(mode))rows.push({id:'permission',category:'permission',label:'Permission mode',value:mode,choices:values.map(value=>choice(value,labels[value]))});
   }
   if(routed||!ctx.model||typeof pi.setModel!=='function')return rows;
   const model=key(ctx.model),choices=new Map(catalog(ctx).slice(0,190).map(row=>[key(row),choice(key(row),row.name??row.id)]));
   if(!choices.has(model))choices.set(model,choice(model,ctx.model.name??model));
   rows.unshift({id:'model',category:'model',label:'Model',value:model,choices:[...choices.values()]});
   const effort=pi.getThinkingLevel?.();
   const levels=ctx.model.reasoning?[...new Set(['off',...(ctx.model.thinking?.efforts??Object.keys(ctx.model.thinkingLevelMap??{}))])]:[];
   if(typeof pi.setThinkingLevel==='function'&&levels.includes(effort))rows.push({id:'effort',category:'effort',label:'Reasoning',value:effort,choices:levels.map(level=>choice(level))});
   return rows;
  },
  async change(ctx,option,value){
   if(option==='permission'){
    if(value===permission())return;
    approval.override(scope,value);
    if(permission()!==value)throw Error('OMP permission mode unavailable');
   }else if(option==='model'){
    if(value===key(ctx.model))return;
    const selected=catalog(ctx).find(model=>key(model)===value);
    if(!selected||!await pi.setModel(selected))throw Error('OMP model unavailable');
   }else{
    pi.setThinkingLevel(value);
    if(pi.getThinkingLevel()!==value)throw Error('OMP reasoning level unavailable');
   }
  }
 };
}

export function installManagedConversation(pi,{identify=nativeId,legacyPrompt=false,settings,turnIdentity,executionSelection}={}) {
 const submitting = new AsyncLocalStorage();
 const receipts = new Map();
 let active = null, configuring = false, progress = null, lastExecution = null;
 const tools=new Set();
 const currentProgress=ctx=>progress?.nativeId===identify(ctx)?progress:null;
 const executionFor=(ctx,run)=>{
  if(!run)return lastExecution?.nativeId===identify(ctx)?lastExecution.execution:undefined;
  const route=executionSelection?.(ctx);
  return route?turnExecution(turnIdentity?.(),route.model,route.effort,route.provider):undefined;
 };
 pi.on('agent_start',(_event,ctx)=>{
  tools.clear();
  progress={nativeId:identify(ctx),startedAt:Date.now(),stage:'waiting'};
 });
 pi.on('message_update',({message},ctx)=>{
  const run=currentProgress(ctx);
  if(!run||message?.role!=='assistant'||!Array.isArray(message.content))return;
  if(message.content.some(part=>part.type==='text'&&part.text?.length))run.stage='reply';
  else if(message.content.some(part=>part.type==='thinking'))run.stage='thinking';
 });
 pi.on('tool_execution_start',({toolCallId},ctx)=>{if(currentProgress(ctx))tools.add(toolCallId);});
 pi.on('tool_execution_end',({toolCallId},ctx)=>{
  const run=currentProgress(ctx);
  if(run&&tools.delete(toolCallId)&&!tools.size)run.stage='waiting';
 });
 pi.on('before_agent_start',(event,ctx)=>{
  const request = submitting.getStore();
  if (request && receipts.get(request.id) === request && request.nativeId === identify(ctx) &&
      (event.messageType === 'user'||legacyPrompt&&event.messageType===undefined) && event.prompt === request.text) request.prepared = true;
 });
 pi.on('message_end',(event,ctx)=>{
  const request=submitting.getStore();
  if(request?.prepared&&event.message.role==='user'&&request.nativeId===identify(ctx))request.message=event.message;
 });
 pi.on('agent_end',(_event,ctx)=>{
  if(active?.nativeId===identify(ctx))active=null;
  const run=currentProgress(ctx);
  if(run){lastExecution={nativeId:run.nativeId,execution:executionFor(ctx,run)};progress=null;tools.clear();}
 });
 return (ctx,action,data,canSend=true)=>{
  const id = ctx?identify(ctx):'', requestId = data?.requestId;
  const reply = (receipt,ready=false,messages=[])=>({nativeId:id,requestId:requestId??null,receipt,ready,messages});
  if (!ctx?.hasUI || !idPattern.test(id) || data?.nativeId !== id || (requestId!=null&&typeof requestId!=='string') ||
      (typeof requestId==='string'&&!idPattern.test(requestId)) || typeof pi.sendUserMessage !== 'function' ||
      typeof ctx.ui.getEditorText !== 'function' || typeof ctx.hasPendingMessages !== 'function') return reply('rejected');
  if(data.beforeMessageId!==undefined){
   if(action!=='conversation-state'||requestId!=null||typeof data.beforeMessageId!=='string'||!/^[-_a-z0-9]{1,128}$/i.test(data.beforeMessageId))return reply('rejected');
   const page=recentMessages(ctx,data.beforeMessageId);
   return page?{...reply('none'),...page}:{...reply('rejected'),expiredCursor:data.beforeMessageId};
  }
  const previous = receipts.get(requestId);
  if(previous?.message){
   const branch=ctx.sessionManager.getBranch();
   const matched=legacyPrompt?(()=>{
    const boundary=previous.leaf?branch.findIndex(entry=>entry.id===previous.leaf):-1;
    if(previous.leaf&&boundary===-1)return false;
    const {message}=previous;
    return Number.isFinite(message.timestamp)&&branch.slice(boundary+1).filter(entry=>entry.message?.role==='user'&&
     entry.message.timestamp===message.timestamp&&messageText(entry.message)===messageText(message)).length===1;
   })():branch.some(entry=>entry.message===previous.message);
   if(matched){previous.status='accepted';delete previous.message;}
  }
  const ready = ()=>canSend && ctx.isIdle() && !ctx.hasPendingMessages() && !ctx.ui.getEditorText() && !configuring &&
   !(active&&(active.status==='accepted'||active.message||Date.now()-active.started<10_000));
  const snapshot=receipt=>{
   const run=currentProgress(ctx);
   return {...reply(receipt,ready()),...recentMessages(ctx),controls:settings?.options(ctx),execution:executionFor(ctx,run),
    ...(run?{turnId:turnIdentity?.(),progress:{startedAt:run.startedAt,stage:tools.size?'tool':run.stage}}:{})};
  };
  const status = previous?.status === 'pending' && Date.now()-previous.started>=10_000 ? 'unknown' : previous?.status;
  if (action==='conversation-state') return snapshot(status??(requestId?'unknown':'none'));
  if(action==='conversation-interrupt'){
   const run=currentProgress(ctx),turnId=turnIdentity?.();
   if(!run||!turnId||turnId!==data.turnId||requestId!=null||run.stopping||ctx.isIdle()||typeof ctx.abort!=='function')return reply('rejected');
   run.stopping=true;
   try{
    const stopped=ctx.abort();
    return stopped&&typeof stopped.then==='function'?Promise.resolve(stopped).then(()=>reply('pending'),()=>reply('unknown')):reply('pending');
   }catch{return reply('unknown');}
  }
  if (action==='conversation-config') {
   if (!ready()||requestId!=null||!settings?.options(ctx).find(row=>row.id===data.option)?.choices.some(row=>row.value===data.value))
    return reply('rejected');
   configuring=true;
   return (async()=>{
    try{await settings.change(ctx,data.option,data.value);}
    catch{return reply('rejected');}
    finally{configuring=false;}
    try{return snapshot('accepted');}catch{return reply('accepted');}
   })();
  }
  if(action!=='conversation-send')return reply('rejected');
  if (!idPattern.test(requestId??'') || !usableText(data?.text)) return reply('rejected');
  if (previous) return reply(previous.nativeId===id&&previous.text===data.text?status:'rejected',ready());
  if (!ready()) return reply('rejected');
  const request={id:requestId,nativeId:id,text:data.text,status:'pending',started:Date.now(),leaf:legacyPrompt?ctx.sessionManager.getBranch().at(-1)?.id:undefined};
  active=request;
  receipts.set(requestId,request);
  if (receipts.size>32) receipts.delete(receipts.keys().next().value);
  try { submitting.run(request,()=>pi.sendUserMessage(request.text,{expandPromptTemplates:false})); }
  catch { request.status='unknown'; }
  return reply(request.status);
 };
}
