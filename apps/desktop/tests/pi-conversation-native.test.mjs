// Author: Jeff.Liu.
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {createServer} from 'node:http';
import {existsSync,mkdtempSync,rmSync} from 'node:fs';
import {homedir,tmpdir} from 'node:os';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';

const nativeId='12345678-1234-4234-8234-123456789abc';
const requestId='12345678-1234-4234-8234-123456789def';
async function fixture(){
 const {installManagedConversation}=await import('../src-tauri/pi/conversation.mjs');
 const handlers=new Map(),calls=[],entries=[];
 let file=`/private/pi-sessions/${nativeId}.jsonl`,idle=true,editor='',pending=false,reject=false;
 const ctx={hasUI:true,isIdle:()=>idle,hasPendingMessages:()=>pending,ui:{getEditorText:()=>editor},sessionManager:{getSessionFile:()=>file,getBranch:()=>entries}};
 const handle=installManagedConversation({on:(kind,handler)=>handlers.set(kind,handler),sendUserMessage(text,options){
  calls.push([text,options]);
  queueMicrotask(()=>{
   handlers.get('before_agent_start')({messageType:'user',prompt:text},ctx);
   if(reject)return;
   const message={role:'user',content:[{type:'text',text}]};
   handlers.get('message_end')?.({message},ctx);
   entries.push({id:'sent',type:'message',message});
  });
 }});
 return {calls,entries,ctx,handle,handlers,setFile:value=>file=value,setIdle:value=>idle=value,setEditor:value=>editor=value,setPending:value=>pending=value,setReject:value=>reject=value};
}
const send=(f,text='中文请求\n  check this',id=requestId)=>f.handle(f.ctx,'conversation-send',{nativeId,requestId:id,text});
const read=f=>f.handle(f.ctx,'conversation-state',{nativeId,requestId});

test('managed conversation pages older messages without mixing branches or resending input',async()=>{
 const f=await fixture();
 for(let index=1;index<=34;index++)f.entries.push({id:'row-'+index,type:'message',message:{role:'user',content:'Message '+index}});
 const load=before=>f.handle(f.ctx,'conversation-state',{nativeId,requestId:null,...before?{beforeMessageId:before}:{}});
 const latest=load(),next=load(latest.beforeCursor),oldest=load(next.beforeCursor);
 assert.deepEqual([latest.messages[0].id,next.messages[0].id,oldest.messages[0].id],['row-19','row-3','row-1']);
 assert.equal(oldest.beforeCursor,undefined);
 assert.equal(load('foreign').receipt,'rejected');
 assert.deepEqual(f.calls,[]);
});

test('Pi acknowledges only its own accepted call and refuses a duplicate request ID',async()=>{
 const f=await fixture(),text='中文请求\n  check this';
 assert.equal(send(f,text).receipt,'pending');
 f.handlers.get('before_agent_start')({messageType:'user',prompt:text},f.ctx);
 assert.equal(read(f).receipt,'pending','another native submission cannot confirm the desktop action');
 await new Promise(setImmediate);
 assert.equal(read(f).receipt,'accepted');
 assert.equal(send(f,text).receipt,'accepted');
 assert.deepEqual(f.calls,[[text,{expandPromptTemplates:false}]]);
 f.entries.push({id:'two',type:'message',message:{role:'assistant',content:[{type:'thinking',thinking:'private'},{type:'text',text:'原生回复'}]}});
 assert.deepEqual(read(f).messages,[{id:'sent',role:'user',text},{id:'two',role:'assistant',text:'原生回复'}]);
});

test('a preparation event without a native user message never accepts delivery',async()=>{
 const f=await fixture();f.setReject(true);
 assert.equal(send(f).receipt,'pending');
 await new Promise(setImmediate);
 assert.equal(read(f).receipt,'pending');
 assert.deepEqual(read(f).messages,[]);
});

test('long messages stay valid Unicode in the owner wire response',async()=>{
 const f=await fixture();
 f.entries.push({id:'u',type:'message',message:{role:'user',content:'a'.repeat(3999)+'😀'}});
 assert.doesNotMatch(JSON.stringify(read(f)),/\\ud83d/i);
});

test('Pi refuses stale identity, terminal drafts, working sessions and unsafe text',async()=>{
 const f=await fixture();
 f.setEditor('existing');assert.equal(send(f).receipt,'rejected');f.setEditor('');
 f.setIdle(false);assert.equal(send(f).receipt,'rejected');f.setIdle(true);
 f.setPending(true);assert.equal(send(f).receipt,'rejected');f.setPending(false);
 assert.equal(send(f,'/quit').receipt,'rejected');assert.equal(send(f,'\x1b[201~').receipt,'rejected');
 f.setFile('/some/foreign.jsonl');assert.equal(send(f).receipt,'rejected');
 assert.deepEqual(f.calls,[]);
});

test('a second desktop message waits for the accepted native turn even before Pi reports busy',async()=>{
 const f=await fixture();
 const another='12345678-1234-4234-8234-123456789fed';
 assert.equal(send(f).receipt,'pending');
 await new Promise(setImmediate);
 assert.equal(read(f).receipt,'accepted');
 assert.equal(send(f,'another',another).receipt,'rejected');
 f.handlers.get('agent_end')({},f.ctx);
 assert.equal(send(f,'another',another).receipt,'pending');
});

const sdkFile=join(process.env.YAM_PI_SDK_DIR??join(homedir(),'.npm-global/lib/node_modules/@earendil-works/pi-coding-agent'),'dist/index.js');
test('installed Pi engine opens the managed session and completes a single loopback turn',{skip:!existsSync(sdkFile),timeout:12_000},async()=>{
 const {createAgentSession,DefaultResourceLoader,SessionManager,SettingsManager}=await import(pathToFileURL(sdkFile));
 const {AuthStorage}=await import(new URL('core/auth-storage.js',pathToFileURL(sdkFile)));
 const {installManagedConversation}=await import('../src-tauri/pi/conversation.mjs');
 const root=mkdtempSync(join(tmpdir(),'yam-pi-conversation-'));
 const calls=[],errors=[];let holdNext=false,held;
 const server=createServer(async(req,res)=>{
  const chunks=[];for await(const chunk of req)chunks.push(chunk);
  calls.push(JSON.parse(Buffer.concat(chunks).toString()));
  res.writeHead(200,{'content-type':'text/event-stream'});
  if(holdNext){res.flushHeaders();held();return;}
  const reply={id:'fixture-turn',object:'chat.completion.chunk',created:1,model:'fixture',choices:[{index:0,delta:{role:'assistant',content:'原生 Pi 回答'},finish_reason:'stop'}]};
  res.end('data: '+JSON.stringify(reply)+'\n\ndata: [DONE]\n\n');
 });
 await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
 let session;
 try{
  const file=join(root,`${nativeId}.jsonl`),agentDir=join(root,'agent');
  const baseUrl=`http://127.0.0.1:${server.address().port}/v1`;
  const model={id:'fixture',name:'Fixture',api:'openai-completions',provider:'fixture',baseUrl,reasoning:false,input:['text'],contextWindow:16_000,maxTokens:1000,cost:{input:0,output:0,cacheRead:0,cacheWrite:0}};
  const settingsManager=SettingsManager.inMemory({packages:[],extensions:[],skills:[],themes:[],prompts:[],retry:{enabled:false},compaction:{enabled:false}},{projectTrusted:false});
  let ctx,handle,done,turn=0;
  const complete=new Promise(resolve=>done=resolve);
  const loaders=new DefaultResourceLoader({cwd:root,agentDir,settingsManager,noExtensions:true,noSkills:true,noContextFiles:true,noThemes:true,noPromptTemplates:true,disabledBuiltinExtensions:['mcp'],extensionFactories:[pi=>{
   pi.registerProvider('fixture',{baseUrl,api:'openai-completions',apiKey:'local-fixture',models:[model]});
   pi.on('agent_start',()=>{turn++;});
   handle=installManagedConversation(pi,{turnIdentity:()=>String(turn),executionSelection:ctx=>({model:ctx.model.id,provider:ctx.model.provider,effort:'off'})});
   pi.on('session_start',(_event,context)=>ctx=context);
   pi.on('agent_end',event=>done(event));
  }]});
  await loaders.reload();
  const manager=SessionManager.open(file,root,root);
  ({session}=await createAgentSession({cwd:root,agentDir,authStorage:AuthStorage.inMemory(),settingsManager,sessionManager:manager,resourceLoader:loaders,model,tools:[]}));
  await session.bindExtensions({mode:'interactive',uiContext:{getEditorText:()=>''},onError:error=>errors.push(error)});
  const text='你好 Pi\n  保留缩进';
  assert.equal(handle(ctx,'conversation-send',{nativeId,requestId,text}).receipt,'pending');
  assert.equal(handle(ctx,'conversation-send',{nativeId,requestId,text}).receipt,'pending');
  let timer;try{await Promise.race([complete,new Promise((_,reject)=>{timer=setTimeout(()=>reject(Error(JSON.stringify(errors))),6000);})]);}finally{clearTimeout(timer);}
  const reply=handle(ctx,'conversation-state',{nativeId,requestId});
  assert.equal(reply.receipt,'accepted');
  assert.deepEqual(reply.messages.map(row=>[row.role,row.text]),[['user',text],['assistant','原生 Pi 回答']]);
  assert.equal(calls.length,1);assert.ok(calls[0].messages.some(row=>row.role==='user'&&JSON.stringify(row.content).includes('你好 Pi')));
  assert.equal(SessionManager.open(file,root,root).getBranch().filter(entry=>entry.type==='message'&&entry.message.role==='user').length,1);
  for(let step=0;step<80&&!handle(ctx,'conversation-state',{nativeId}).ready;step++)await new Promise(resolve=>setTimeout(resolve,25));
  holdNext=true;
  const blocked=new Promise(resolve=>held=resolve),finished=new Promise(resolve=>done=resolve);
  const nextId='12345678-1234-4234-8234-123456789fed';
  assert.equal(handle(ctx,'conversation-send',{nativeId,requestId:nextId,text:'Wait for cancellation'}).receipt,'pending');
  await blocked;
  const active=handle(ctx,'conversation-state',{nativeId,requestId:nextId});
  assert.deepEqual(active.execution,{model:'fixture',provider:'fixture',effort:'off',turnId:'2'});
  const stop=await handle(ctx,'conversation-interrupt',{nativeId,turnId:active.turnId});
  assert.equal(stop.receipt,'pending');
  await finished;
  for(let step=0;step<80&&!handle(ctx,'conversation-state',{nativeId}).ready;step++)await new Promise(resolve=>setTimeout(resolve,25));
  assert.equal(handle(ctx,'conversation-state',{nativeId}).ready,true);
 }finally{session?.dispose();server.closeAllConnections();await new Promise(resolve=>server.close(resolve));rmSync(root,{recursive:true,force:true});}
});
