// Author: Jeff.Liu. Run the installed OMP binary inside a network-denied fixture.
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {spawn} from 'node:child_process';
import {existsSync,mkdtempSync,rmSync,writeFileSync} from 'node:fs';
import {homedir,tmpdir} from 'node:os';
import {join} from 'node:path';
const executable=process.env.YAM_OMP_TEST_BIN??join(homedir(),'.local/bin/omp');
const sandbox='/usr/bin/sandbox-exec';

for(const cancel of [false,true])
test(cancel?'installed OMP reports its selected model and cancels a held turn':'installed OMP records one desktop submission and returns its native answer',{skip:!existsSync(executable)||!existsSync(sandbox)},async()=>{
 const root=mkdtempSync(join(tmpdir(),'yam-omp-chat-'));
 const extension=join(root,'fixture.mjs');
 const bridge=new URL('../src-tauri/pi/conversation.mjs',import.meta.url).href;
 writeFileSync(extension,`
 import {lookup} from '@oh-my-pi/pi-coding-agent/config/registry';
 import {createAssistantMessageEventStream} from '@oh-my-pi/pi-ai';
 import {installManagedConversation} from ${JSON.stringify(bridge)};
 import {ompConversationSettings} from ${JSON.stringify(new URL('../src-tauri/pi/conversation.mjs',import.meta.url).href)};
 export default function(pi){
  let calls=0,turn=0,abortObserved=false;
  pi.on('agent_start',()=>{turn++;});
  pi.registerProvider('yam-fixture',{baseUrl:'http://127.0.0.1:1',api:'yam-fixture',apiKey:'fixture',models:[{
   id:'local',name:'Local',reasoning:false,input:['text'],contextWindow:16000,maxTokens:1000,cost:{input:0,output:0,cacheRead:0,cacheWrite:0}
  }],streamSimple(model,_context,options){
   calls++;
   const stream=createAssistantMessageEventStream();
   const reply={role:'assistant',content:[{type:'text',text:'OMP 原生回复'}],api:model.api,provider:model.provider,model:model.id,
    usage:{input:1,output:1,cacheRead:0,cacheWrite:0,totalTokens:2,cost:{input:0,output:0,cacheRead:0,cacheWrite:0,total:0}},stopReason:'stop',timestamp:Date.now()};
   if(${JSON.stringify(cancel)}){
    options.signal.addEventListener('abort',()=>{abortObserved=true;const aborted={...reply,content:[],stopReason:'aborted'};stream.push({type:'error',reason:'aborted',error:aborted});stream.end(aborted);},{once:true});
    return stream;
   }
   stream.push({type:'done',reason:'stop',message:reply});stream.end(reply);return stream;
  }});
  const handle=installManagedConversation(pi,{identify:ctx=>ctx.sessionManager.getSessionId(),legacyPrompt:true,settings:ompConversationSettings(pi,{approval:lookup('tools.approvalMode')}),
   turnIdentity:()=>String(turn),executionSelection:ctx=>({model:ctx.model.id,provider:ctx.model.provider,effort:'off'})});
  pi.registerCommand('desktop-fixture',{description:'Desktop transport fixture',handler:async(_args,ctx)=>{
   const nativeId=ctx.sessionManager.getSessionId(),requestId='12345678-1234-4234-8234-123456789abc',text='请检查 OMP\\n  保留缩进';
   const setting=await handle(ctx,'conversation-config',{nativeId,option:'permission',value:'always-ask'});
   const initial=handle(ctx,'conversation-send',{nativeId,requestId,text}).receipt;
   const duplicate=handle(ctx,'conversation-send',{nativeId,requestId,text}).receipt;
   let state,stopped;
   if(${JSON.stringify(cancel)}){
    for(let i=0;i<25&&calls===0;i++)await new Promise(r=>setTimeout(r,40));
    state=handle(ctx,'conversation-state',{nativeId,requestId});
    stopped=await handle(ctx,'conversation-interrupt',{nativeId,turnId:state.turnId});
    for(let i=0;i<25&&!abortObserved;i++)await new Promise(r=>setTimeout(r,40));
   }else for(let i=0;i<25;i++){
    await new Promise(r=>setTimeout(r,40));state=handle(ctx,'conversation-state',{nativeId,requestId});
    if(state.messages.some(m=>m.role==='assistant'))break;
   }
   ctx.ui.notify('YAM_DESKTOP_FIXTURE:'+JSON.stringify({initial,duplicate,state,calls,setting,stopped,abortObserved}));
  }});
 }
 `);
 try{
  const deny='(version 1) (allow default) (deny network*) (deny file-read* (literal '+JSON.stringify(join(homedir(),'.env'))+'))';
  const child=spawn(sandbox,['-p',deny,executable,'--mode','rpc','--offline','--model','yam-fixture/local','--session-dir',join(root,'sessions'),'--no-extensions','--no-skills','--extension',extension],{
   cwd:root,env:{PATH:process.env.PATH,PI_CODING_AGENT_DIR:join(root,'agent')},stdio:['pipe','pipe','pipe']
  });
  let stdout='',stderr='';
  const exited=new Promise((resolve,reject)=>{child.once('close',resolve);child.once('error',reject);});
  child.stdin.on('error',()=>{});
  child.stderr.setEncoding('utf8').on('data',chunk=>stderr+=chunk);
  child.stdout.setEncoding('utf8').on('data',chunk=>{stdout+=chunk;if(stdout.includes('YAM_DESKTOP_FIXTURE:'))child.stdin.end();});
  child.stdin.write('{"type":"prompt","message":"/desktop-fixture","id":"fixture"}\n');
  const timer=setTimeout(()=>child.kill('SIGKILL'),7000);
  let code;try{code=await exited;}finally{clearTimeout(timer);}
  const frames=stdout.split('\n').map(line=>{try{return JSON.parse(line);}catch{return null;}});
  assert.equal(code,0,stderr+JSON.stringify(frames.filter(frame=>frame?.error).slice(-3)));
  const match=frames.find(frame=>typeof frame?.message==='string'&&frame.message.startsWith('YAM_DESKTOP_FIXTURE:'));
  assert.ok(match,'native extension did not publish its result');
  const reply=JSON.parse(match.message.split('YAM_DESKTOP_FIXTURE:')[1]);
  assert.equal(reply.initial,'pending');assert.equal(reply.duplicate,'pending');assert.equal(reply.calls,1,JSON.stringify(reply));
  if(cancel){
   assert.deepEqual(reply.state.execution,{model:'local',provider:'yam-fixture',effort:'off',turnId:'1'});
   assert.equal(reply.state.messages.some(message=>message.role==='assistant'),false);
   assert.equal(reply.stopped.receipt,'pending');assert.equal(reply.abortObserved,true);
   return;
  }
  assert.equal(reply.state.receipt,'accepted',JSON.stringify(reply));
  assert.equal(reply.state.controls.find(row=>row.id==='model').value,'yam-fixture/local');
  assert.equal(reply.setting.receipt,'accepted');
  assert.equal(reply.state.controls.find(row=>row.id==='permission').value,'always-ask');
  assert.ok(!reply.state.controls.some(row=>row.id==='effort'), 'the fixture model does not support reasoning');
  assert.deepEqual(reply.state.messages.map(m=>[m.role,m.text]),[['user','请检查 OMP\n  保留缩进'],['assistant','OMP 原生回复']]);
 }finally{rmSync(root,{recursive:true,force:true});}
});
