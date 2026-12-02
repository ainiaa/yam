// Author: Jeff.Liu. Use Claude Code's native stream-json process for a managed conversation.
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {randomUUID} from 'node:crypto';
import {connect} from 'node:net';
import {createInterface} from 'node:readline';
import {pathToFileURL} from 'node:url';
import {serveControls} from './control.mjs';
import {retainedConversationMessages,turnExecution} from './conversation.mjs';

const uuid=/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const textOf=msg=>Array.isArray(msg?.content)?msg.content.filter(block=>block?.type==='text'&&typeof block.text==='string').map(block=>block.text).join('\n'):'';
const promptOk=text=>typeof text==='string'&&!!text.trim()&&!text.trimStart().startsWith('/')&&Buffer.byteLength(text)<=12*1024&&
 !/[\x00-\x08\x0b-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/u.test(text);

const choice=(value,label=value)=>({value,label});
const permittedModes=[choice('default','Ask'),choice('plan','Plan only'),choice('acceptEdits','Accept edits')];

export function createClaudeConversation(nativeId,write,notify,initialMode='default',initialModel='',initialEffort=''){
 const receipts=new Map(),transcript=retainedConversationMessages(),controls=new Map(),init=randomUUID();
 const approvals=new Map();
 let ready=false,active=null,initialized=false,configuring=false,model=initialModel,resolvedModel=initialModel,mode=initialMode,models=[],lastExecution;
 async function publish(kind,id,key){
  try{if(key)await notify(kind,id,key);else await notify(kind,id);return true;}catch{return false;}
 }
 const writeControl=(subtype,id,values)=>write({type:'control_request',request_id:id,request:{subtype,...values}});
 function askControl(subtype,values){
  const id=randomUUID();
  return new Promise(resolve=>{
   const finish=result=>{clearTimeout(timer);controls.delete(id);resolve(result);};
   const timer=setTimeout(()=>finish('unknown'),6000);
   controls.set(id,finish);
   try{writeControl(subtype,id,values);}catch{finish('unknown');}
  });
 }

 function handle(action,data){
  const requestId=data?.requestId??null;
  const {input,key,...approval}=approvals.values().next().value??{};
  const modelChoices=[choice('default','CLI default'),...models];
  if(model&&!modelChoices.some(option=>option.value===model))modelChoices.push(choice(model));
  const options=[{id:'permission',category:'permission',label:'Permission mode',value:mode,choices:permittedModes}];
  if(models.length)options.unshift({id:'model',category:'model',label:'Model',value:model||'default',choices:modelChoices});
  const reply=receipt=>({nativeId,requestId,receipt,ready:ready&&!active&&!configuring,turnId:active?.id??null,
   execution:active?turnExecution(active.id,resolvedModel,initialEffort):lastExecution,
   controls:options,approval:approval.id?approval:null,...transcript.page()});
  if(data?.nativeId!==nativeId||requestId!==null&&(typeof requestId!=='string'||!uuid.test(requestId)))return reply('unknown');
  if(data.beforeMessageId!==undefined){
   if(action!=='conversation-state'||requestId!==null)return reply('rejected');
   const page=transcript.page(data.beforeMessageId);
   return page?{nativeId,requestId,receipt:page.expiredCursor?'rejected':'none',ready:false,...page}:reply('rejected');
  }
  const previous=receipts.get(requestId);
  if(action==='conversation-state')return reply(previous?.status??(requestId?'unknown':ready?'none':'unknown'));
  if(action==='conversation-config'){
   if(!ready||active||configuring||requestId!==null||!options.find(option=>option.id===data.option)?.choices.some(choice=>choice.value===data.value))return reply('rejected');
   configuring=true;
   const permission=data.option==='permission';
   return askControl(permission?'set_permission_mode':'set_model',permission?{mode:data.value}:{model:data.value==='default'?null:data.value})
    .then(receipt=>{
     if(receipt==='accepted'){if(permission)mode=data.value;else {model=data.value;resolvedModel=model;}}
     if(receipt==='unknown')ready=false;
     configuring=false;
     return {...reply(receipt),controls:undefined};
    });
  }
  if(action==='conversation-approval'){
   if(!active||active.status!=='accepted'||requestId!==null||data.approvalId!==approval.id||!['deny','once'].includes(data.value))return reply('rejected');
   approvals.delete(approval.id);
   try{answerPermission(approval.id,data.value==='once'?{behavior:'allow',updatedInput:input}:{behavior:'deny',message:'Denied in YAM'});}
   catch{return reply('unknown');}
   void publish('ToolProgress',active.id,key);
   return {...reply('accepted'),approval:null};
  }
  if(action==='conversation-interrupt'){
   if(!active||data.turnId!==active.id||requestId!==null||active.interrupting)return reply('rejected');
   const turn=active;turn.interrupting=true;
   return askControl('interrupt').then(receipt=>{
    if(receipt==='accepted')turn.interrupted=true;
    if(receipt==='rejected')turn.interrupting=false;
    return reply(receipt);
   });
  }
  if(action!=='conversation-send'||!requestId||!promptOk(data.text))return reply('rejected');
  if(previous)return reply(previous.text===data.text?previous.status:'rejected');
  if(!ready||active||configuring)return reply('rejected');
  const item={id:requestId,status:'pending',text:data.text};
  receipts.set(requestId,item);if(receipts.size>32)receipts.delete(receipts.keys().next().value);
  active=item;
  try{write({type:'user',uuid:requestId,message:{role:'user',content:[{type:'text',text:data.text}]},parent_tool_use_id:null,session_id:nativeId});}
  catch{item.status='unknown';ready=false;}
  return reply(item.status);
 }
 function answerPermission(id,response){write({type:'control_response',response:{subtype:'success',request_id:id,response}});}
 async function observe(frame){
  if(frame.type==='control_response'&&frame.response?.request_id===init){
   if(frame.response.subtype!=='success')throw Error('Claude conversation initialization failed');
   if(Array.isArray(frame.response.response?.models))models=[...new Map(frame.response.response.models.filter(row=>typeof row?.value==='string'&&row.value&&row.value!=='default'&&row.value.length<=256)
    .slice(0,190).map(row=>[row.value,choice(row.value,String(row.displayName||row.value).slice(0,256).toWellFormed())])).values()];
   if(!initialized){initialized=await publish('SessionStart',null);ready=initialized;}
   if(!initialized)throw Error('Claude conversation owner is unavailable');
   return;
  }
  if(frame.type==='control_response'){
   controls.get(frame.response?.request_id)?.(frame.response?.subtype==='success'?'accepted':'rejected');return;
  }
  if(frame.type==='control_cancel_request'){
   const request=approvals.get(frame.request_id);
   approvals.delete(frame.request_id);
   if(active&&request)await publish('ToolProgress',active.id,request.key);
   return;
  }
  if(frame.type==='control_request'&&typeof frame.request_id==='string'&&frame.request_id.length<=128){
   if(frame.request?.subtype==='can_use_tool'){
    const {tool_name:title,input}=frame.request,detail=JSON.stringify(input);
    if(approvals.has(frame.request_id))return;
    if(active?.status==='accepted'&&approvals.size<8&&typeof title==='string'&&title.length>0&&title.length<=256&&input&&typeof input==='object'&&detail?.length<=4000){
     const key=randomUUID();
     approvals.set(frame.request_id,{id:frame.request_id,key,title,detail,input,choices:[choice('deny','Deny'),choice('once','Allow once')]});
     await publish('PermissionRequest',active.id,key);
    }else answerPermission(frame.request_id,{behavior:'deny',message:'YAM could not verify this tool request'});
   }else write({type:'control_response',response:{subtype:'error',request_id:frame.request_id,error:'Unsupported Claude control request'}});
   return;
  }
  if(frame.type==='system'&&frame.subtype==='init'&&frame.session_id===nativeId&&typeof frame.model==='string')resolvedModel=frame.model;
  if(!active)return;
  if(frame.session_id!==nativeId){
   if(frame.type==='system'&&frame.subtype==='init'){active.status='unknown';ready=false;throw Error('Claude opened a different native session');}
   return;
  }
  if(frame.type==='user'&&frame.uuid===active.id&&frame.message?.role==='user'&&textOf(frame.message)===active.text&&active.status==='pending'){
   active.status='accepted';transcript.put(active.id,'user',active.text);await publish('UserPromptSubmit',active.id);
  }else if(frame.type==='assistant'&&active.status==='accepted'&&!frame.parent_tool_use_id){
   if(typeof frame.message?.model==='string'&&frame.message.model!=='<synthetic>')resolvedModel=frame.message.model;
   transcript.put(frame.uuid,'assistant',textOf(frame.message));
  }
  else if(frame.type==='result'){
   approvals.clear();
   const completed=active;lastExecution=turnExecution(completed.id,resolvedModel,initialEffort);active=null;
   if(completed.status==='pending')completed.status='unknown';
   if(completed.status==='accepted')await publish(frame.is_error||frame.subtype!=='success'?(completed.interrupted?'Interrupt':'TurnFailed'):'TurnComplete',completed.id);
  }
 }
 return {initialize:()=>writeControl('initialize',init),initialized:()=>initialized,handle,observe};
}

function sendOwnerNotification(nativeId,kind,turn,key){
 const address=process.env.YAM_AGENT_ADDRESS,token=process.env.YAM_AGENT_TOKEN;
 if(!/^127\.0\.0\.1:\d+$/.test(address??'')||!/^[a-f0-9]{64}$/.test(token??''))throw Error('Claude conversation owner is unavailable');
 return new Promise((resolve,reject)=>{
  const socket=connect({host:'127.0.0.1',port:Number(address.split(':')[1])}),chunks=[];
  socket.setTimeout(1000,()=>socket.destroy(Error('Claude conversation owner timed out')));
  socket.on('error',reject);socket.on('data',chunk=>{chunks.push(chunk);if(Buffer.concat(chunks).length>128)socket.destroy(Error('Invalid owner receipt'));});
  socket.on('end',()=>{try{if(JSON.parse(Buffer.concat(chunks).toString()).accepted!==true)throw Error('Owner rejected the event');resolve();}catch(error){reject(error);}});
  socket.on('connect',()=>socket.end(JSON.stringify({version:1,token,run:process.env.YAM_AGENT_RUN,event:{kind,agent_session_id:nativeId,turn_id:turn,...key?{permission_key:key}:{}}})));
 });
}

export async function ownerNotification(nativeId,kind,turn,key){
 try{await sendOwnerNotification(nativeId,kind,turn,key);}
 catch{
  try{await sendOwnerNotification(nativeId,kind,turn,key);}
  catch{console.error('YAM could not confirm a conversation status update.');throw Error('Conversation owner unavailable');}
 }
}

async function run(){
 const [cli,...args]=process.argv.slice(2),nativeId=process.env.YAM_CONVERSATION_NATIVE_ID,generation=process.env.YAM_CONVERSATION_GENERATION;
 if(!uuid.test(nativeId??'')||!cli||!process.env.YAM_CONVERSATION_FILE)throw Error('Claude conversation launch is unavailable');
 const env={...process.env};
 for(const key of ['YAM_AGENT_ADDRESS','YAM_AGENT_TOKEN','YAM_AGENT_RUN','YAM_CONVERSATION_FILE','YAM_CONVERSATION_GENERATION','YAM_CONVERSATION_NATIVE_ID'])delete env[key];
 const child=spawn(cli,[...args,...args.includes('--permission-mode')?[]:['--permission-mode','default'],
  '--print','--input-format','stream-json','--output-format','stream-json','--verbose','--replay-user-messages','--permission-prompt-tool','stdio',
  ...args.includes('--resume')?[]:['--session-id',nativeId]],{env,stdio:['pipe','pipe','ignore']});
 const closed=once(child,'close');void closed.catch(()=>{});
 child.stdin.on('error',()=>{});
 const turn=createClaudeConversation(nativeId,data=>{
  if(!child.stdin.writable||child.stdin.writableLength>64*1024)throw Error('Claude input unavailable');
  child.stdin.write(JSON.stringify(data)+'\n');
 },(kind,id,key)=>ownerNotification(nativeId,kind,id,key),args.includes('--permission-mode')?args[args.indexOf('--permission-mode')+1]:undefined,args.includes('--model')?args[args.indexOf('--model')+1]:undefined,
  args.includes('--effort')?args[args.indexOf('--effort')+1]:args.find(value=>value.startsWith('--effort='))?.slice('--effort='.length));
 let controls,startup;
 const stop=()=>child.kill('SIGTERM');
 for(const signal of ['SIGINT','SIGTERM','SIGHUP'])process.on(signal,stop);
 try{
  controls=await serveControls(process.env.YAM_CONVERSATION_FILE,generation,()=>({generation,revision:0}),request=>turn.handle(request.action,request.data),()=>[]);
  const lines=createInterface({input:child.stdout});let events=Promise.resolve(),failure;
  startup=setTimeout(()=>{failure=Error('Claude conversation initialization timed out');stop();},12000);
  lines.on('line',line=>{events=events.then(async()=>{
   if(line.length>4*1024*1024)throw Error('Claude response exceeds limit');
   await turn.observe(JSON.parse(line));
   if(startup&&turn.initialized()){clearTimeout(startup);startup=null;process.stdout.write('YAM conversation is connected. Send messages from the Conversation view.\n');}
  }).catch(error=>{failure=error;stop();});});
  turn.initialize();
  const [code]=await closed;await events;
  if(failure)throw failure;
  if(code!==0)throw Error('Claude conversation process exited');
 }finally{
  clearTimeout(startup);stop();await controls?.close();
  for(const signal of ['SIGINT','SIGTERM','SIGHUP'])process.off(signal,stop);
 }
}

if(process.argv[1]&&pathToFileURL(process.argv[1]).href===import.meta.url)
 run().catch(error=>{console.error(error.message);process.exitCode=1;});
