// Author: Jeff.Liu. Bridge local CLI processes over ACP v1 stdio.
import {spawn} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {once} from 'node:events';
import {createInterface} from 'node:readline';
import {pathToFileURL} from 'node:url';
import {ownerNotification} from './claude-conversation.mjs';
import {serveControls} from './control.mjs';
import {turnExecution} from './conversation.mjs';

const validId=value=>typeof value==='string'&&/^[a-z0-9_-]{1,128}$/i.test(value);
const label=(value,fallback)=>String(value||fallback).slice(0,256).toWellFormed();
const validChoice=value=>typeof value==='string'&&/^[\w/.:\-]{1,256}$/.test(value);
function validDeepSeekModel(value){
 if(typeof value!=='string'||value.length>256)return false;
 try{
  const route=JSON.parse(value);
  return Array.isArray(route)&&route.length===2&&route.every(part=>typeof part==='string'&&/^[@\w/.:\-]+$/.test(part));
 }catch{return false;}
}
function choices(rows,id,name,valid=validChoice,current){
 if(!Array.isArray(rows))return [];
 const selected=rows.slice(0,190);
 if(current!==undefined&&!selected.some(row=>row?.[id]===current)){
  const entry=rows.find(row=>row?.[id]===current);
  if(entry)selected.splice(189,1,entry);
 }
 return [...new Map(selected.filter(row=>valid(row?.[id]))
  .map(row=>[row[id],{value:row[id],label:label(row[name],row[id])}])).values()];
}
const choiceOptions=(category,id,title,value,available,method,field)=>available.some(choice=>choice.value===value)?
 {category,id,label:title,value,choices:available,method,field}:null;
const modes=(rows,current)=>choices(rows,'id','name',validChoice,current).filter(choice=>!['yolo','bypasspermissions','auto'].includes(choice.value.toLowerCase()));
const validPrompt=text=>typeof text==='string'&&!!text.trim()&&!text.trimStart().startsWith('/')&&Buffer.byteLength(text)<=12*1024&&
 !/[\x00-\x08\x0b-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/u.test(text);

export function createAcpConversation(write,notify,{adapter}={}){
 const pending=new Map(),receipts=new Map(),messages=new Map(),approvals=new Map(),toolCalls=new Map();
 let nativeId=null,initialized=false,loading=false,configuring=false,confirmConfig=null,unconfirmedConfig=null,uncertain=false,active=null,sequence=0,options=[],lifecycle=Promise.resolve();
 let approvalTooLarge=false,configRevision=0,lastExecution;
 const publish=(kind,turn,key)=>{const id=nativeId; lifecycle=lifecycle.then(()=>key?notify(id,kind,turn,key):notify(id,kind,turn)).catch(()=>{});};
 function rpc(method,params,timeout=10000){
  const id=++sequence;
  return new Promise((resolve,reject)=>{
   const finish=(result,error)=>{clearTimeout(timer);pending.delete(id);error?reject(error):resolve(result);};
   const timer=timeout?setTimeout(()=>finish(null,Error('ACP response timed out')),timeout):null;
   pending.set(id,finish);
   try{write({jsonrpc:'2.0',id,method,params});}catch{finish(null,Error('ACP write unavailable'));}
  });
 }
 function optionsOf(result){
  const nativeOptions=(Array.isArray(result.configOptions)?result.configOptions:[]).flatMap(row=>{
   const category={model:'model',mode:'permission',thought_level:'effort'}[row?.category];
   if(!category||!validId(row.id)||row.type!=='select'||!Array.isArray(row.options))return [];
   const entries=row.options.flatMap(item=>Array.isArray(item?.options)?item.options:[item]);
   const values=category==='permission'?modes(entries.map(item=>({...item,id:item?.value})),row.currentValue):
    choices(entries,'value','name',adapter==='dsh'&&category==='model'?validDeepSeekModel:validChoice,row.currentValue);
   return [choiceOptions(category,row.id,label(row.name,category),row.currentValue,values,'session/set_config_option','value')];
  });
  const availableModels=result.models,availableModes=result.modes;
  const detected=[
   ...nativeOptions,
   choiceOptions('model','model','Model',availableModels?.currentModelId,choices(availableModels?.availableModels,'modelId','name',validChoice,availableModels?.currentModelId),'session/set_model','modelId'),
   choiceOptions('permission','permission','Permission mode',availableModes?.currentModeId,modes(availableModes?.availableModes,availableModes?.currentModeId),'session/set_mode','modeId')
  ].filter(Boolean);
  return [...new Map(detected.reverse().map(option=>[option.category,option])).values()].reverse();
 }
 function updateOptions(updated){
  options=[...updated,...options.filter(row=>row.method!=='session/set_config_option'&&!updated.some(current=>current.category===row.category))];
 }
 function executionFor(turn){
  if(!turn)return lastExecution;
  const model=options.find(row=>row.category==='model')?.value;
  const effort=options.find(row=>row.category==='effort')?.value;
  if(adapter==='dsh'&&validDeepSeekModel(model)){
   const [provider,id]=JSON.parse(model);
   return turnExecution(turn.id,id,effort,provider);
  }
  return turnExecution(turn.id,model,effort);
 }
 function reconcileConfig(){
  configRevision++;
  if(unconfirmedConfig&&options.some(row=>row.id===unconfirmedConfig.id&&row.value===unconfirmedConfig.value))unconfirmedConfig=null;
  confirmConfig?.();
 }
 async function open(cwd,resume){
  const init=await rpc('initialize',{protocolVersion:1,clientCapabilities:{}});
  if(init?.protocolVersion!==1)throw Error('This CLI does not support ACP v1');
  if(resume&&(!validId(resume)||!init.agentCapabilities?.loadSession))throw Error('This CLI cannot load the requested ACP session');
  nativeId=resume??null;loading=!!resume;
  const session=await rpc(resume?'session/load':'session/new',{cwd,mcpServers:[],...resume?{sessionId:resume}:{}});
  loading=false;
  const id=session?.sessionId??resume;
  if(!session||!validId(id)||resume&&id!==resume)throw Error('ACP returned an invalid native session identity');
  nativeId=id;options=optionsOf(session);
  await notify(nativeId,'SessionStart',null);
  initialized=true;
 }
 function put(id,role,text,append=false){
  const prior=append?messages.get(id)?.text??'':'';
  messages.set(id,{id,role,text:(prior+text).slice(0,4000).toWellFormed()});
  if(messages.size>16)messages.delete(messages.keys().next().value);
 }
 function acknowledge(turn){
  if(turn.status!=='pending')return;
  turn.status='accepted';put(turn.id,'user',turn.text);publish('UserPromptSubmit',turn.id);
 }
 function permissionReply(id,option){
  write({jsonrpc:'2.0',id,result:{outcome:option?{outcome:'selected',optionId:option}:{outcome:'cancelled'}}});
 }
 function receivePermission(frame){
  const {id,params}=frame;
  const reference=params?.toolCall;
  // DSH sends the tool details before its ID-only permission request.
  const tool=adapter==='dsh'&&reference?.title===undefined?toolCalls.get(reference?.toolCallId):reference;
  const offered=Array.isArray(params?.options)?params.options.filter(row=>['allow_once','reject_once'].includes(row?.kind)):[];
  const available=choices(offered,'optionId','name');
  const nativeContent=Array.isArray(tool?.content)?tool.content.filter(part=>part?.type==='diff'):[];
  const input=tool?.rawInput??(nativeContent.length?nativeContent
   :Array.isArray(tool?.locations)&&tool.locations.length?tool.locations
   :adapter==='gemini'&&tool?.kind==='execute'?{command:tool.title}:null);
  const detail=input===null?'':JSON.stringify(input);
  if(params?.sessionId!==nativeId||!active||active.cancelling||!tool||approvals.size>=8||!available.length||!detail||
    typeof tool.title!=='string'||!tool.title||tool.title.length>256){permissionReply(id);return;}
  if(detail.length>4000){approvalTooLarge=true;permissionReply(id);return;}
  if([...approvals.values()].some(row=>row.rpcId===id))return;
  acknowledge(active);
  const approvalId=randomUUID();
  approvals.set(approvalId,{id:approvalId,rpcId:id,title:tool.title,detail,choices:available});
  publish('PermissionRequest',active.id,approvalId);
 }
 function observe(frame){
  if(frame?.jsonrpc!=='2.0')return;
  if(frame.method&&frame.id!=null){
   if(typeof frame.id!=='number'&&(typeof frame.id!=='string'||frame.id.length>128))return;
   if(frame.method==='session/request_permission')receivePermission(frame);
   else write({jsonrpc:'2.0',id:frame.id,error:{code:-32601,message:'Unsupported ACP client capability'}});
   return;
  }
  if(frame.id!=null){
   const finish=pending.get(frame.id);
   if(finish)finish(frame.result,frame.error||!Object.hasOwn(frame,'result')?Object.assign(Error('ACP request rejected'),{rejected:true}):null);
   return;
  }
  if(frame.method!=='session/update'||frame.params?.sessionId!==nativeId)return;
  const update=frame.params.update;
  if(adapter==='dsh'&&active&&validId(update?.toolCallId)){
   if(update.sessionUpdate==='tool_call'){
    toolCalls.set(update.toolCallId,update);
    if(toolCalls.size>32)toolCalls.delete(toolCalls.keys().next().value);
   }else if(update.sessionUpdate==='tool_call_update'&&['completed','failed'].includes(update.status))toolCalls.delete(update.toolCallId);
  }
  if(update?.sessionUpdate==='config_option_update'&&Array.isArray(update.configOptions)){
   updateOptions(optionsOf(update));
   reconcileConfig();
  }
  if(update?.sessionUpdate==='current_mode_update'){
   const mode=options.find(row=>row.category==='permission');
   if(mode?.choices.some(choice=>choice.value===update.currentModeId))mode.value=update.currentModeId;
   else options=options.filter(row=>row.category!=='permission');
   reconcileConfig();
  }
  if(update?.content?.type!=='text'||typeof update.content.text!=='string')return;
  if(loading&&['user_message_chunk','agent_message_chunk'].includes(update.sessionUpdate)){
   put('history-'+(++sequence),update.sessionUpdate==='user_message_chunk'?'user':'assistant',update.content.text);
  }else if(active&&update.sessionUpdate==='agent_message_chunk'){
   acknowledge(active);
   put(active.id+'-assistant','assistant',update.content.text,true);
  }
 }
 function handle(action,data){
  const requestId=data?.requestId??null;
  const canConfigure=()=>initialized&&!uncertain&&!active&&!configuring;
  const ready=()=>canConfigure()&&!unconfirmedConfig;
  const reply=receipt=>({
   nativeId,requestId,receipt,ready:ready(),turnId:active?.id??null,execution:executionFor(active),
   messages:[...messages.values()],controls:options.map(({method,field,...row})=>row),
   approval:[...approvals.values()].map(({rpcId,...row})=>row)[0]??null,
   ...(approvalTooLarge?{approvalTooLarge:true}:{}),
   ...(unconfirmedConfig?{unconfirmedOption:unconfirmedConfig.id}:{})
  });
  if(data?.nativeId!==nativeId||!initialized||requestId!==null&&!validId(requestId))return reply('unknown');
  const previous=receipts.get(requestId);
  if(action==='conversation-state')return reply(previous?.status??(requestId?'unknown':'none'));
  if(action==='conversation-config'){
   const option=options.find(row=>row.id===data.option);
   if(!canConfigure()||unconfirmedConfig&&unconfirmedConfig.id!==option?.id||requestId!==null||!option?.choices.some(choice=>choice.value===data.value))return reply('rejected');
   configuring=true;
   const selection={id:option.id,value:data.value};
   const revision=configRevision,matches=row=>row.id===selection.id&&row.value===selection.value;
   const observed=()=>configRevision!==revision&&options.some(matches);
   const finish=receipt=>{
    confirmConfig=null;configuring=false;
    if(receipt==='accepted')unconfirmedConfig=null;
    if(receipt==='unknown')unconfirmedConfig=selection;
    return reply(receipt);
   };
   const params=option.method==='session/set_config_option'?{configId:option.id,value:data.value}:{[option.field]:data.value};
   return rpc(option.method,{sessionId:nativeId,...params}).then(async result=>{
    if(option.method==='session/set_config_option'){
     if(observed())return finish('accepted');
     const updated=Array.isArray(result?.configOptions)?optionsOf(result):[];
     if(!updated.some(row=>row.id===selection.id))return finish('unknown');
     updateOptions(updated);
     if(updated.some(matches))return finish('accepted');
     // OpenCode can return the previous mode before publishing the new one.
     if(adapter==='opencode')await new Promise(resolve=>{
      const timer=setTimeout(resolve,1500);
      confirmConfig=()=>{if(observed()){clearTimeout(timer);resolve();}};
     });
     return finish(observed()?'accepted':'unknown');
    }
    option.value=data.value;return finish('accepted');
   },error=>finish(error.rejected?'rejected':observed()?'accepted':'unknown'));
  }
  if(action==='conversation-approval'){
   const approval=approvals.get(data.approvalId);
   if(!active||requestId!==null||!approval?.choices.some(choice=>choice.value===data.value))return reply('rejected');
   approvals.delete(approval.id);
   try{permissionReply(approval.rpcId,data.value);publish('ToolProgress',active.id,approval.id);return reply('accepted');}catch{return reply('unknown');}
  }
  if(action==='conversation-interrupt'){
   if(!active||active.id!==data.turnId||requestId!==null||active.cancelling)return reply('rejected');
   active.cancelling=true;
   try{
    write({jsonrpc:'2.0',method:'session/cancel',params:{sessionId:nativeId}});
    for(const approval of approvals.values())permissionReply(approval.rpcId);
    approvals.clear();
    return reply('pending');
   }catch{return reply('unknown');}
  }
  if(action!=='conversation-send'||!requestId||!validPrompt(data.text)||adapter==='gemini'&&data.text.trimStart().startsWith('$'))return reply('rejected');
  if(previous)return reply(previous.text===data.text?previous.status:'rejected');
  if(!ready())return reply('rejected');
  const turn={id:requestId,text:data.text,status:'pending'};
  approvalTooLarge=false;
  receipts.set(requestId,turn);if(receipts.size>32)receipts.delete(receipts.keys().next().value);
  active=turn;
  void rpc('session/prompt',{sessionId:nativeId,prompt:[{type:'text',text:turn.text}]},0).then(result=>{
   if(typeof result?.stopReason!=='string'){if(turn.status==='pending')turn.status='unknown';uncertain=true;return;}
   acknowledge(turn);
   lastExecution=executionFor(turn);
   publish(result.stopReason==='cancelled'?'Interrupt':result.stopReason==='refusal'?'TurnFailed':'TurnComplete',turn.id);
  },error=>{
   if(turn.status==='accepted')publish('TurnFailed',turn.id);
   else turn.status=error.rejected?'rejected':'unknown';
  }).finally(()=>{approvals.clear();toolCalls.clear();active=null;});
  return reply('pending');
 }
 return {open,observe,handle};
}

async function run(){
 const [adapter,cli,...args]=process.argv.slice(2);
 if(!cli||!['gemini','opencode','dsh'].includes(adapter)||!process.env.YAM_CONVERSATION_FILE)throw Error('ACP conversation launch unavailable');
 const env={...process.env};
 for(const key of Object.keys(env))if(/^YAM_(?:AGENT_|CONVERSATION_)/.test(key))delete env[key];
 if(adapter==='opencode'){
  env.OPENCODE_SERVER_USERNAME='yam';
  env.OPENCODE_SERVER_PASSWORD=randomUUID()+randomUUID();
 }
 const child=spawn(cli,args,{env,stdio:['pipe','pipe','ignore']});
 const closed=once(child,'close');void closed.catch(()=>{});
 child.stdin.on('error',()=>{});
 const bridge=createAcpConversation(frame=>{
  if(!child.stdin.writable||child.stdin.writableLength>64*1024)throw Error('ACP input unavailable');
  child.stdin.write(JSON.stringify(frame)+'\n');
 },ownerNotification,{adapter});
 const stop=()=>child.kill('SIGTERM');
 for(const signal of ['SIGINT','SIGTERM','SIGHUP'])process.on(signal,stop);
 let controls,failed=false;
 try{
  const lines=createInterface({input:child.stdout});
  lines.on('line',line=>{
   try{if(line.length>4*1024*1024)throw Error('ACP response exceeds limit');bridge.observe(JSON.parse(line));}
   catch{failed=true;stop();}
  });
  await Promise.race([bridge.open(process.cwd(),process.env.YAM_CONVERSATION_NATIVE_ID||undefined),closed.then(()=>{throw Error('ACP CLI exited during startup');})]);
  const generation=process.env.YAM_CONVERSATION_GENERATION;
  controls=await serveControls(process.env.YAM_CONVERSATION_FILE,generation,()=>({generation,revision:0}),
   request=>bridge.handle(request.action,request.data),()=>[]);
  process.stdout.write('YAM conversation is connected. Send messages from the Conversation view.\n');
  const [code]=await closed;
  if(code!==0||failed)throw Error('ACP conversation process exited');
 }finally{
  stop();await controls?.close();
  for(const signal of ['SIGINT','SIGTERM','SIGHUP'])process.off(signal,stop);
 }
}

if(process.argv[1]&&pathToFileURL(process.argv[1]).href===import.meta.url)
 run().catch(error=>{console.error(error.message);process.exitCode=1;});
