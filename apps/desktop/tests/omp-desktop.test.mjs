// Author: Jeff.Liu
import test from 'node:test';import assert from 'node:assert/strict';
import {installDesktopBridge,desktopLaunch} from '../../../extensions/omp-chatgpt/desktop.mjs';
test('managed desktop launch uses only its owned session directory and explicit routing snapshot',()=>{
 const e={YAM_OMP_DESKTOP:'1',YAM_OMP_POLICY:'{}',YAM_OMP_SESSION_DIR:'/private/sessions',YAM_OMP_RESUME:'/private/sessions/a.jsonl'};
 const result=desktopLaunch(e);
 assert.equal(result.policy,'{}');
 const [flag,config,...identity]=result.args;
 assert.equal(flag,'--config');
 assert.match(config,/\/extensions\/omp-chatgpt\/desktop-terminal\.yml$/);
 assert.deepEqual(identity,['--session-dir','/private/sessions','--resume','/private/sessions/a.jsonl']);
 assert.deepEqual(desktopLaunch({...e,YAM_OMP_RESUME:''}).args,['--config',config,'--session-dir','/private/sessions']);
 assert.equal(desktopLaunch({}),null);assert.throws(()=>desktopLaunch({...e,YAM_OMP_SESSION_DIR:''}));
});
test('OMP lifecycle reports trusted native identity and turn boundaries without changing the model',async()=>{
 const handlers={},events=[],pi={on:(n,fn)=>handlers[n]=fn};installDesktopBridge(pi,{send:async e=>events.push(e)});
 const ctx={sessionManager:{getSessionId:()=> 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'}};await handlers.session_start({},ctx);await handlers.agent_start({},ctx);await handlers.tool_execution_end({},ctx);await handlers.agent_end({messages:[{role:'assistant',stopReason:'aborted'}]},ctx);
 assert.deepEqual(events.map(x=>x.kind),['SessionStart','UserPromptSubmit','ToolProgress','Interrupt']);assert.equal(events[0].agent_session_id,ctx.sessionManager.getSessionId());assert.equal(events[1].turn_id,events[3].turn_id);
});
test('managed OMP blocks native cross-file switching after initialization to preserve trusted history',async()=>{
 const handlers={},pi={on:(n,fn)=>handlers[n]=fn};installDesktopBridge(pi,{send:async()=>{}});const ctx={sessionManager:{getSessionId:()=> 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'},ui:{notify(){}}};
 assert.equal(handlers.session_before_switch?.({},ctx),undefined);await handlers.session_start({},ctx);
 for(const name of ['session_before_switch','session_before_branch'])assert.deepEqual(await handlers[name]({},ctx),{cancel:true});
});
test('managed OMP conversation channel uses its own generation, token and native identity',async()=>{
 const {mkdtemp,readFile,rm}=await import('node:fs/promises');
 const {tmpdir}=await import('node:os');const {join}=await import('node:path');const {connect}=await import('node:net');
 const root=await mkdtemp(join(tmpdir(),'yam-omp-control-')),generation='a'.repeat(64),path=join(root,'state');
 const prior=[process.env.YAM_OMP_CONVERSATION_FILE,process.env.YAM_OMP_GENERATION];
 const handlers={},identity='aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
 const ctx={hasUI:true,isIdle:()=>true,hasPendingMessages:()=>false,ui:{getEditorText:()=>''},sessionManager:{getSessionId:()=>identity,getBranch:()=>[]}};
 try{
  process.env.YAM_OMP_CONVERSATION_FILE=path;process.env.YAM_OMP_GENERATION=generation;
  installDesktopBridge({on:(name,fn)=>handlers[name]=fn,sendUserMessage(){assert.fail('read must never submit');}},{send:async()=>{}});
  await handlers.session_start({},ctx);
  const descriptor=JSON.parse(await readFile(path,'utf8'));
  const call=(token,nativeId)=>new Promise((resolve,reject)=>{
   const socket=connect({host:'127.0.0.1',port:descriptor.port}),chunks=[];
   socket.on('error',reject);socket.on('data',chunk=>chunks.push(chunk));socket.on('end',()=>resolve(JSON.parse(Buffer.concat(chunks).toString())));
   socket.on('connect',()=>socket.end(JSON.stringify({token,generation,action:'conversation-state',data:{nativeId,requestId:null}})));
  });
  assert.equal((await call('b'.repeat(64),identity)).ok,false);
  assert.equal((await call(descriptor.token,'wrong')).conversation.receipt,'rejected');
  const reply=await call(descriptor.token,identity);
  assert.equal(reply.conversation.ready,true);assert.equal(reply.state.generation,generation);
  assert.ok(!JSON.stringify(reply).includes(descriptor.token));
 }finally{
  await handlers.session_shutdown?.();await rm(root,{recursive:true,force:true});
  for(const [i,key] of ['YAM_OMP_CONVERSATION_FILE','YAM_OMP_GENERATION'].entries()){
   if(prior[i]===undefined)delete process.env[key];else process.env[key]=prior[i];
  }
 }
});
test('actual managed launcher preserves a saved native model only when resuming with routing off',async()=>{
 const {execFile}=await import('node:child_process'),{promisify}=await import('node:util');
 for(const mode of ['resume-off','resume-route','new-off']){
  const code=`
   import {mock} from 'node:test';import assert from 'node:assert/strict';import {EventEmitter} from 'node:events';import {open} from 'node:fs/promises';
   const mode=${JSON.stringify(mode)};Object.assign(process.env,{YAM_OMP_AUTH_SOURCE:'pi',YAM_OMP_DESKTOP:'1',YAM_OMP_EXECUTABLE:'/fake/omp',YAM_OMP_SESSION_DIR:'/private/sessions',YAM_OMP_POLICY:mode==='resume-route'?'{}':''});
   delete process.env.YAM_OMP_RESUME;if(mode.startsWith('resume'))process.env.YAM_OMP_RESUME='/private/sessions/saved.jsonl';process.argv=['node','run'];
   mock.module('node:fs/promises',{namedExports:{access:async()=>{},open}});
   mock.module('node:child_process',{namedExports:{execFileSync:()=> 'proxy',spawn:(file,args)=>{
    assert.equal(args[0],'--config');assert.match(args[1],/desktop-terminal[.]yml$/);
    if(mode==='resume-off')assert.equal(args.includes('--model'),false);else assert.equal(args[args.indexOf('--model')+1],mode==='resume-route'?'yam/auto':'yam-chatgpt/gpt-6-luna');
    assert.equal(args.includes('--resume'),mode.startsWith('resume'));const child=new EventEmitter();child.kill=()=>{};setImmediate(()=>child.emit('exit',0));console.log('managed-model-ok');return child;
   }}});
   mock.module(${JSON.stringify(new URL('../../../extensions/omp-chatgpt/runtime.mjs',import.meta.url).href)},{namedExports:{yamAuthDirectory:()=>'/fake-yam-auth',createYamSubprocessCredentialReader:()=>{throw Error('YAM reader must not run in Pi backup fixture');},findPiPackage:async()=>'/fake-pi',parseSystemProxy:()=> 'http://localhost:7897',launchEnvironment:e=>({...e})}});
   await import(${JSON.stringify(new URL('../../../extensions/omp-chatgpt/run.mjs',import.meta.url).href)});
  `;
  assert.match((await promisify(execFile)(process.execPath,['--experimental-test-module-mocks','--input-type=module','-e',code])).stdout,/managed-model-ok/);
 }
});
