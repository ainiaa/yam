// Author: Jeff.Liu.
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {existsSync,mkdtempSync,readdirSync,rmSync} from 'node:fs';
import {createServer} from 'node:http';
import {homedir,tmpdir} from 'node:os';
import {join} from 'node:path';
import {createInterface} from 'node:readline';
const nativeId='12345678-1234-4234-8234-123456789abc',requestId='12345678-1234-4234-8234-123456789def';

test('Claude stdio fences native session, echoes the actual request once and scopes tool approvals',async()=>{
 const {createClaudeConversation}=await import('../src-tauri/pi/claude-conversation.mjs');
 const writes=[],events=[],session=createClaudeConversation(nativeId,value=>writes.push(value),(kind,turn)=>events.push([kind,turn]));
 session.initialize();const init=writes[0].request_id;
 await session.observe({type:'control_response',response:{request_id:init,subtype:'success',response:{models:[]}}});
 const text='中文\n  保留';
 const request={nativeId,requestId,text};
 assert.equal(session.handle('conversation-send',request).receipt,'pending');
 assert.equal(session.handle('conversation-send',request).receipt,'pending');
 assert.equal(writes.filter(row=>row.type==='user').length,1);
 await session.observe({type:'user',session_id:'foreign',uuid:requestId,message:{role:'user',content:[{type:'text',text}]}});
 assert.equal(session.handle('conversation-state',request).receipt,'pending');
 await session.observe({type:'user',session_id:nativeId,uuid:requestId,message:{role:'user',content:[{type:'text',text}]}});
 assert.equal(session.handle('conversation-state',request).receipt,'accepted');
 await session.observe({type:'control_request',request_id:'permission',request:{subtype:'can_use_tool',tool_name:'Write',input:{file_path:'/private/fixture'}}});
 assert.equal(session.handle('conversation-state',{nativeId}).approval.id,'permission');
 assert.equal(session.handle('conversation-approval',{nativeId,approvalId:'foreign',value:'once'}).receipt,'rejected');
 assert.equal(session.handle('conversation-approval',{nativeId,approvalId:'permission',value:'deny'}).receipt,'accepted');
 assert.equal(session.handle('conversation-approval',{nativeId,approvalId:'permission',value:'once'}).receipt,'rejected');
 assert.equal(writes.at(-1).response.response.behavior,'deny');
 await session.observe({type:'assistant',session_id:nativeId,uuid:'reply',message:{content:[{type:'text',text:'原生答复'}]}});
 await session.observe({type:'result',session_id:nativeId,subtype:'success'});
 assert.deepEqual(session.handle('conversation-state',request).messages.map(row=>row.text),[text,'原生答复']);
 assert.deepEqual(events.map(event=>event[0]),['SessionStart','UserPromptSubmit','PermissionRequest','ToolProgress','TurnComplete']);
});

test('Claude interruption waits for the exact native acknowledgement and leaves the next turn available',async()=>{
 const {createClaudeConversation}=await import('../src-tauri/pi/claude-conversation.mjs');
 const writes=[],events=[],session=createClaudeConversation(nativeId,value=>writes.push(value),(kind,turn)=>events.push([kind,turn]));
 session.initialize();await session.observe({type:'control_response',response:{request_id:writes[0].request_id,subtype:'success'}});
 session.handle('conversation-send',{nativeId,requestId,text:'test'});
 await session.observe({type:'user',session_id:nativeId,uuid:requestId,message:{role:'user',content:[{type:'text',text:'test'}]}});
 const stopping=session.handle('conversation-interrupt',{nativeId,turnId:requestId});
 assert.equal(typeof stopping.then,'function');
 const id=writes.at(-1).request_id;
 await session.observe({type:'control_response',response:{request_id:id,subtype:'success'}});
 assert.equal((await stopping).receipt,'accepted');
 await session.observe({type:'result',session_id:nativeId,is_error:true,subtype:'error_during_execution'});
 assert.deepEqual(events.at(-1),['Interrupt',requestId]);
 assert.equal(session.handle('conversation-state',{nativeId}).ready,true);
});

const versions=join(homedir(),'.local/share/claude/versions'),sandbox='/usr/bin/sandbox-exec';
const claude=process.env.YAM_CLAUDE_TEST_BIN??(existsSync(versions)?readdirSync(versions).filter(name=>/^\d+\.\d+\.\d+$/.test(name)).sort((a,b)=>a.localeCompare(b,undefined,{numeric:true})).map(name=>join(versions,name)).at(-1):undefined);

for(const decision of ['deny','once','stop'])
test('installed Claude CLI sends one native request and applies '+decision+' over stream-json',{skip:!claude||!existsSync(claude)||!existsSync(sandbox),timeout:12_000},async()=>{
 const {createClaudeConversation}=await import('../src-tauri/pi/claude-conversation.mjs');
 const root=mkdtempSync(join(tmpdir(),'yam-claude-chat-')),held=join(root,'held.txt');
 let offered=false,permission=false,turns=0,stopResult;
 const server=createServer(async(req,res)=>{
  const chunks=[];for await(const chunk of req)chunks.push(chunk);
  if(!chunks.length)return res.writeHead(404).end();
  const body=JSON.parse(Buffer.concat(chunks).toString());
  if(req.url.includes('count_tokens'))return res.end('{"input_tokens":10}');
  const offer=body.tools?.some(tool=>tool.name==='Write')&&!offered;
  if(offer){offered=true;turns++;}
  const block=offer?{type:'tool_use',id:'toolu_fixture',name:'Write',input:{}}:{type:'text',text:''};
  const delta=offer?{type:'input_json_delta',partial_json:JSON.stringify({file_path:held,content:'fixture'})}:{type:'text_delta',text:'Claude fixture reply'};
  const frames=[{type:'message_start',message:{id:offer?'msg_tool':'msg_reply',type:'message',role:'assistant',content:[],model:body.model,stop_reason:null,stop_sequence:null,usage:{input_tokens:10,output_tokens:0}}},
   {type:'content_block_start',index:0,content_block:block},{type:'content_block_delta',index:0,delta},{type:'content_block_stop',index:0},
   {type:'message_delta',delta:{stop_reason:offer?'tool_use':'end_turn',stop_sequence:null},usage:{output_tokens:2}},{type:'message_stop'}];
  res.writeHead(200,{'content-type':'text/event-stream'});
  res.end(frames.map(frame=>'event: '+frame.type+'\ndata: '+JSON.stringify(frame)+'\n\n').join(''));
 });
 server.listen(0,'127.0.0.1');await once(server,'listening');
 const profile='(version 1) (allow default) (deny network*) (allow network-outbound (remote ip "localhost:'+server.address().port+'"))';
 const child=spawn(sandbox,['-p',profile,claude,'--print','--input-format','stream-json','--output-format','stream-json','--verbose','--permission-prompt-tool','stdio','--replay-user-messages','--setting-sources','','--tools','Write','--permission-mode','default','--session-id',nativeId,'--no-session-persistence'],{
  cwd:root,env:{PATH:process.env.PATH,CLAUDE_CONFIG_DIR:join(root,'config'),ANTHROPIC_API_KEY:'fixture-key',ANTHROPIC_BASE_URL:'http://127.0.0.1:'+server.address().port,DISABLE_TELEMETRY:'1'},stdio:['pipe','pipe','pipe']
 });
 const closed=once(child,'close');void closed.catch(()=>{});
 try{
  child.stdin.on('error',()=>{});child.stderr.resume();
  const text='请检查本地样例',request={nativeId,requestId,text},seen=[];
  const session=createClaudeConversation(nativeId,frame=>child.stdin.write(JSON.stringify(frame)+'\n'),kind=>seen.push(kind));
  session.initialize();const timer=setTimeout(()=>child.kill('SIGKILL'),8000);
  try{
   for await(const line of createInterface({input:child.stdout})){
    const frame=JSON.parse(line);
    await session.observe(frame);
    if(seen.length===1&&frame.type==='control_response'&&frame.response.subtype==='success'&&!turns&&session.handle('conversation-state',{nativeId}).ready){
     assert.equal(session.handle('conversation-send',request).receipt,'pending');
     assert.equal(session.handle('conversation-send',request).receipt,'pending');
    }
    if(frame.type==='control_request'&&frame.request.subtype==='can_use_tool'){
     permission=true;
     if(decision==='stop'){
      const state=session.handle('conversation-state',{nativeId});
      assert.equal(state.execution.turnId,requestId);
      assert.ok(state.execution.model);
      assert.equal(state.messages.some(row=>row.role==='assistant'),false);
      stopResult=session.handle('conversation-interrupt',{nativeId,turnId:requestId});
     }else assert.equal(session.handle('conversation-approval',{nativeId,approvalId:frame.request_id,value:decision}).receipt,'accepted');
    }
    if(frame.type==='result'){child.stdin.end();break;}
   }
   const exit=(await closed)[0];
   if(decision==='stop')assert.ok(exit===0||exit===1,JSON.stringify(seen));
   else assert.equal(exit,0);
  }finally{clearTimeout(timer);}
  assert.equal(turns,1);assert.equal(permission,true);assert.equal(existsSync(held),decision==='once');
  const reply=session.handle('conversation-state',request);
  assert.equal(reply.receipt,'accepted');
  if(decision==='stop'){
   assert.equal((await stopResult).receipt,'accepted');
   assert.ok(seen.includes('Interrupt'),JSON.stringify(seen));
   assert.equal(reply.ready,true);
   return;
  }
  assert.ok(reply.messages.some(row=>row.role==='assistant'&&row.text==='Claude fixture reply'));
  assert.deepEqual(seen,['SessionStart','UserPromptSubmit','PermissionRequest','ToolProgress','TurnComplete']);
 }finally{child.kill('SIGTERM');server.closeAllConnections();await new Promise(resolve=>server.close(resolve));rmSync(root,{recursive:true,force:true});}
});

test('Claude preserves the confirmed reply when an owner notification fails',async()=>{
 const {createClaudeConversation}=await import('../src-tauri/pi/claude-conversation.mjs');
 const writes=[],session=createClaudeConversation(nativeId,frame=>writes.push(frame),kind=>{
  if(kind!=='SessionStart')throw Error('owner unavailable');
 });
 session.initialize();
 await session.observe({type:'control_response',response:{request_id:writes[0].request_id,subtype:'success'}});
 session.handle('conversation-send',{nativeId,requestId,text:'fixture'});
 await session.observe({type:'user',session_id:nativeId,uuid:requestId,message:{role:'user',content:[{type:'text',text:'fixture'}]}});
 await session.observe({type:'assistant',session_id:nativeId,uuid:'fixture-reply',message:{content:[{type:'text',text:'reply'}]}});
 await session.observe({type:'result',session_id:nativeId,subtype:'success'});
 const state=session.handle('conversation-state',{nativeId,requestId});
 assert.equal(state.ready,true);
 assert.equal(state.receipt,'accepted');
 assert.equal(state.messages.at(-1).text,'reply');
});

test('Claude reports an explicit initialization failure',async()=>{
 const {createClaudeConversation}=await import('../src-tauri/pi/claude-conversation.mjs');
 const writes=[],session=createClaudeConversation(nativeId,frame=>writes.push(frame),()=>{});
 session.initialize();
 await assert.rejects(session.observe({type:'control_response',response:{request_id:writes[0].request_id,subtype:'error',error:'private'}}),/^Error: Claude conversation initialization failed$/);
 assert.equal(session.handle('conversation-state',{nativeId}).ready,false);
});

test('Claude projects the resolved model and launch effort before any reply text',async()=>{
 const {createClaudeConversation}=await import('../src-tauri/pi/claude-conversation.mjs');
 const writes=[],session=createClaudeConversation(nativeId,value=>writes.push(value),()=>{},'default','','high');
 session.initialize();await session.observe({type:'control_response',response:{request_id:writes[0].request_id,subtype:'success'}});
 session.handle('conversation-send',{nativeId,requestId,text:'wait'});
 await session.observe({type:'system',subtype:'init',session_id:nativeId,model:'claude-resolved'});
 const state=session.handle('conversation-state',{nativeId});
 assert.deepEqual(state.execution,{model:'claude-resolved',effort:'high',turnId:requestId});
 assert.equal(state.messages.some(message=>message.role==='assistant'),false);
});

test('Claude history pages older replies and enforces the retained text budget',async()=>{
 const {createClaudeConversation}=await import('../src-tauri/pi/claude-conversation.mjs');
 const writes=[],session=createClaudeConversation(nativeId,value=>writes.push(value),()=>{});
 session.initialize();await session.observe({type:'control_response',response:{request_id:writes[0].request_id,subtype:'success'}});
 assert.equal(session.handle('conversation-send',{nativeId,requestId,text:'question'}).receipt,'pending');
 await session.observe({type:'user',session_id:nativeId,uuid:requestId,message:{role:'user',content:[{type:'text',text:'question'}]}});
 async function append(id,text){await session.observe({type:'assistant',session_id:nativeId,uuid:id,message:{content:[{type:'text',text}]}});}
 for(let n=0;n<17;n++)await append('reply-'+n,'answer-'+n);
 const read=beforeMessageId=>session.handle('conversation-state',{nativeId,beforeMessageId});
 const last=read();assert.equal(last.beforeCursor,'reply-1');assert.deepEqual(read(last.beforeCursor).messages.map(row=>row.text),['question','answer-0']);
 for(let n=0;n<16;n++)await append('long-'+n,'x'.repeat(4001));
 const full=read();assert.equal(full.historyLimited,true);assert.equal(full.beforeCursor,undefined);
 assert.ok(full.messages.every(row=>row.text.length===4000&&row.truncated));
 assert.equal(read(last.beforeCursor).receipt,'rejected');
 assert.equal(read(last.beforeCursor).expiredCursor,last.beforeCursor);
});
