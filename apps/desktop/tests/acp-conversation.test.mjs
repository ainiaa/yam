// Author: Jeff.Liu.
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {setImmediate as tick} from 'node:timers/promises';

const nativeId='34325678-1234-4234-8234-123456789abc';
const requestId='12345678-1234-4234-8234-123456789def';

test('ACP binds native identity, sends once, streams matching replies and scopes one-time permissions',async()=>{
 const {createAcpConversation}=await import('../src-tauri/pi/acp-conversation.mjs');
 const writes=[], events=[];
 const bridge=createAcpConversation(frame=>writes.push(frame),(id,kind,turn)=>events.push([id,kind,turn]));
 const reply=(request,result)=>bridge.observe({jsonrpc:'2.0',id:request.id,result});
 const update=(sessionId,update)=>bridge.observe({jsonrpc:'2.0',method:'session/update',params:{sessionId,update}});
 const setup=bridge.open('/fixture');
 reply(writes.at(-1),{protocolVersion:1,agentCapabilities:{loadSession:true}});
 await tick();
 assert.equal(writes.at(-1).method,'session/new');
 reply(writes.at(-1),{sessionId:nativeId,modes:{currentModeId:'default',availableModes:[{id:'default',name:'Default'},{id:'plan',name:'Plan'},{id:'yolo',name:'YOLO'}]},
  models:{currentModelId:'one',availableModels:[{modelId:'one',name:'One'},{modelId:'two',name:'Two'}]}});
 await setup;
 const state=()=>bridge.handle('conversation-state',{nativeId,requestId});
 const send={nativeId,requestId,text:'中文\n  multiline'};
 assert.equal(bridge.handle('conversation-state',{nativeId:'foreign'}).receipt,'unknown');
 assert.ok(!state().controls.find(row=>row.category==='permission').choices.some(row=>row.value==='yolo'));
 const changing=bridge.handle('conversation-config',{nativeId,option:'model',value:'two'});
 assert.equal(writes.at(-1).method,'session/set_model');
 assert.equal(bridge.handle('conversation-send',send).receipt,'rejected');
 reply(writes.at(-1),{});
 assert.equal((await changing).receipt,'accepted');
 assert.equal(state().controls.find(row=>row.category==='model').value,'two');
 assert.equal(bridge.handle('conversation-send',send).receipt,'pending');
 assert.equal(bridge.handle('conversation-send',send).receipt,'pending');
 const prompt=writes.at(-1);
 assert.equal(writes.filter(row=>row.method==='session/prompt').length,1);
 update('foreign',{sessionUpdate:'agent_message_chunk',content:{type:'text',text:'wrong'}});
 assert.equal(state().receipt,'pending');
 update(nativeId,{sessionUpdate:'agent_message_chunk',content:{type:'text',text:'native answer'}});
 assert.equal(state().receipt,'accepted');
 bridge.observe({jsonrpc:'2.0',id:42,method:'session/request_permission',params:{sessionId:nativeId,
  toolCall:{toolCallId:'tool',title:'Write a fixture',rawInput:{path:'fixture.txt'}},
  options:[{optionId:'allow',name:'Allow once',kind:'allow_once'},{optionId:'deny',name:'Deny',kind:'reject_once'},{optionId:'always',name:'Always',kind:'allow_always'}]}});
 assert.deepEqual(state().approval.choices.map(row=>row.value),['allow','deny']);
 assert.equal(bridge.handle('conversation-approval',{nativeId,approvalId:'foreign',value:'allow'}).receipt,'rejected');
 assert.equal(bridge.handle('conversation-approval',{nativeId,approvalId:state().approval.id,value:'always'}).receipt,'rejected');
 assert.equal(bridge.handle('conversation-approval',{nativeId,approvalId:state().approval.id,value:'deny'}).receipt,'accepted');
 assert.deepEqual(writes.at(-1).result,{outcome:{outcome:'selected',optionId:'deny'}});
 reply(prompt,{stopReason:'end_turn'});await tick();
 assert.deepEqual(state().messages.map(row=>row.text),[send.text,'native answer']);
 assert.deepEqual(events.map(row=>row[1]),['SessionStart','UserPromptSubmit','PermissionRequest','ToolProgress','TurnComplete']);
 assert.equal(state().ready,true);
});

test('ACP resumes the chosen session using a native load acknowledgement without creating another session',async()=>{
 const {createAcpConversation}=await import('../src-tauri/pi/acp-conversation.mjs');
 const writes=[],bridge=createAcpConversation(frame=>writes.push(frame),()=>{});
 const setup=bridge.open('/fixture',nativeId);
 bridge.observe({jsonrpc:'2.0',id:writes[0].id,result:{protocolVersion:1,agentCapabilities:{loadSession:true}}});
 await tick();
 const load=writes.at(-1);
 assert.equal(load.method,'session/load');
 assert.deepEqual(load.params,{sessionId:nativeId,cwd:'/fixture',mcpServers:[]});
 bridge.observe({jsonrpc:'2.0',method:'session/update',params:{sessionId:nativeId,update:{sessionUpdate:'agent_message_chunk',content:{type:'text',text:'Prior reply'}}}});
 bridge.observe({jsonrpc:'2.0',id:load.id,result:{}});
 await setup;
 const state=bridge.handle('conversation-state',{nativeId});
 assert.equal(state.ready,true);
 assert.equal(state.messages[0].text,'Prior reply');
 assert.deepEqual(writes.map(row=>row.method),['initialize','session/load']);
});

test('DeepSeek ACP uses opaque native model routes and clears effort when the selected model has none',async()=>{
 const {createAcpConversation}=await import('../src-tauri/pi/acp-conversation.mjs');
 const writes=[],bridge=createAcpConversation(frame=>writes.push(frame),()=>{},{adapter:'dsh'});
 const reply=(request,result)=>bridge.observe({jsonrpc:'2.0',id:request.id,result});
 const flash='["deepseek-official","deepseek-flash"]',pro='["deepseek-official","deepseek-v4-pro"]';
 const model=value=>({id:'model',name:'Model',category:'model',type:'select',currentValue:value,
  options:[{value:flash,name:'Flash'},{value:pro,name:'Pro'},{value:'["invalid"]',name:'Invalid'}]});
 const effort=value=>({id:'reasoning_effort',name:'Reasoning effort',category:'thought_level',type:'select',currentValue:value,
  options:[{value:'high',name:'High'},{value:'max',name:'Max'}]});
 const setup=bridge.open('/fixture');
 reply(writes.at(-1),{protocolVersion:1,agentCapabilities:{sessionCapabilities:{resume:{}}}});
 await tick();
 const nativeId='session-fixture';
 reply(writes.at(-1),{sessionId:nativeId,configOptions:[model(pro),effort('high')]});
 await setup;
 const state=()=>bridge.handle('conversation-state',{nativeId});
 assert.deepEqual(state().controls.find(row=>row.id==='model')?.choices.map(choice=>choice.value),[flash,pro]);
 const set=(option,value)=>bridge.handle('conversation-config',{nativeId,option,value});
 const changingEffort=set('reasoning_effort','max');
 assert.deepEqual(writes.at(-1).params,{sessionId:nativeId,configId:'reasoning_effort',value:'max'});
 reply(writes.at(-1),{configOptions:[model(pro),effort('max')]});
 assert.equal((await changingEffort).receipt,'accepted');
 const changingModel=set('model',flash);
 assert.deepEqual(writes.at(-1).params,{sessionId:nativeId,configId:'model',value:flash});
 reply(writes.at(-1),{configOptions:[model(flash)]});
 assert.equal((await changingModel).receipt,'accepted');
 assert.deepEqual(state().controls.map(row=>row.id),['model']);
 assert.equal((await set('reasoning_effort','max')).receipt,'rejected');
 const send={nativeId,requestId,text:'Check the fixture'};
 assert.equal(bridge.handle('conversation-send',send).receipt,'pending');
 const prompt=writes.at(-1);
 const permission=(id,toolCallId)=>bridge.observe({jsonrpc:'2.0',id,method:'session/request_permission',params:{sessionId:nativeId,
  toolCall:{toolCallId},options:[{optionId:'allow',name:'Allow once',kind:'allow_once'},{optionId:'deny',name:'Deny',kind:'reject_once'}]}});
 bridge.observe({jsonrpc:'2.0',method:'session/update',params:{sessionId:nativeId,
  update:{sessionUpdate:'tool_call',toolCallId:'local-write',title:'write',rawInput:{file_path:'fixture.txt'}}}});
 permission(90,'unknown-write');
 assert.equal(state().approval,null);
 assert.deepEqual(writes.at(-1).result,{outcome:{outcome:'cancelled'}});
 permission(91,'local-write');
 const approval=state().approval;
 assert.match(approval.detail,/fixture\.txt/);
 assert.equal(bridge.handle('conversation-approval',{nativeId,approvalId:approval.id,value:'deny'}).receipt,'accepted');
 assert.deepEqual(writes.at(-1).result,{outcome:{outcome:'selected',optionId:'deny'}});
 bridge.observe({jsonrpc:'2.0',method:'session/update',params:{sessionId:nativeId,
  update:{sessionUpdate:'tool_call',toolCallId:'large-write',title:'write',rawInput:{file_path:'fixture.txt',content:'x'.repeat(4100)}}}});
 permission(92,'large-write');
 assert.equal(state().approval,null);
 assert.equal(state().approvalTooLarge,true);
 assert.equal(bridge.handle('conversation-interrupt',{nativeId,turnId:requestId}).receipt,'pending');
 assert.equal(writes.at(-1).method,'session/cancel');
 reply(prompt,{stopReason:'cancelled'});
 await tick();
 assert.equal(state().ready,true);
});

test('OpenCode confirms a stale permission-mode reply with the matching native update',async()=>{
 const {createAcpConversation}=await import('../src-tauri/pi/acp-conversation.mjs');
 const writes=[],bridge=createAcpConversation(frame=>writes.push(frame),()=>{},{adapter:'opencode'});
 const reply=result=>bridge.observe({jsonrpc:'2.0',id:writes.at(-1).id,result});
 const mode=currentValue=>({id:'mode',name:'Session Mode',category:'mode',type:'select',currentValue,
  options:[{value:'build',name:'Build'},{value:'plan',name:'Plan'}]});
 const setup=bridge.open('/fixture');
 reply({protocolVersion:1});await tick();
 reply({sessionId:nativeId,configOptions:[mode('plan')]});await setup;
 const configure=bridge.handle('conversation-config',{nativeId,option:'mode',value:'build'});
 reply({configOptions:[mode('plan')]});await tick();
 assert.equal(bridge.handle('conversation-send',{nativeId,requestId,text:'Wait for confirmation'}).receipt,'rejected');
 bridge.observe({jsonrpc:'2.0',method:'session/update',params:{sessionId:nativeId,
  update:{sessionUpdate:'config_option_update',configOptions:[mode('build')]}}});
 assert.equal((await configure).receipt,'accepted');
 const state=bridge.handle('conversation-state',{nativeId});
 assert.equal(state.controls[0].value,'build');assert.equal(state.ready,true);
 const unconfirmed=bridge.handle('conversation-config',{nativeId,option:'mode',value:'plan'});
 reply({});
 assert.equal((await unconfirmed).receipt,'unknown');
 assert.equal(bridge.handle('conversation-state',{nativeId}).unconfirmedOption,'mode');
 bridge.observe({jsonrpc:'2.0',method:'session/update',params:{sessionId:nativeId,
  update:{sessionUpdate:'config_option_update',configOptions:[mode('plan')]}}});
 assert.equal(bridge.handle('conversation-state',{nativeId}).ready,true);
 const preserved=bridge.handle('conversation-config',{nativeId,option:'mode',value:'build'});
 reply({configOptions:[]});
 assert.equal((await preserved).receipt,'unknown');
 const retryState=bridge.handle('conversation-state',{nativeId});
 assert.equal(retryState.controls[0].value,'plan');
 const confirmedEarly=bridge.handle('conversation-config',{nativeId,option:'mode',value:'build'});
 bridge.observe({jsonrpc:'2.0',method:'session/update',params:{sessionId:nativeId,
  update:{sessionUpdate:'config_option_update',configOptions:[mode('build')]}}});
 reply({});
 assert.equal((await confirmedEarly).receipt,'accepted');
});

test('ACP leaves the current model selectable in a large catalog',async()=>{
 const {createAcpConversation}=await import('../src-tauri/pi/acp-conversation.mjs');
 const writes=[],bridge=createAcpConversation(frame=>writes.push(frame),()=>{},{adapter:'opencode'});
 const reply=result=>bridge.observe({jsonrpc:'2.0',id:writes.at(-1).id,result});
 const opened=bridge.open('/fixture');
 reply({protocolVersion:1});await tick();
 const options=Array.from({length:210},(_,index)=>({value:`fixture/model-${index}`,name:`Model ${index}`}));
 reply({sessionId:nativeId,configOptions:[{id:'model',name:'Model',type:'select',category:'model',currentValue:options.at(-1).value,options}]});
 await opened;
 const [model]=bridge.handle('conversation-state',{nativeId}).controls;
 assert.equal(model.value,options.at(-1).value);
 assert.equal(model.choices.length,190);
 assert.ok(model.choices.some(choice=>choice.value===model.value));
});

const sandbox='/usr/bin/sandbox-exec';
const binaries=[['gemini','.npm-global/bin/gemini'],['opencode','.opencode/bin/opencode'],
 ['opencode',null,process.env.YAM_TEST_OPENCODE_V2],['dsh',null,process.env.YAM_TEST_DSH]];
for(const [adapter,relative,override] of binaries){
 const [{spawn},{once},{createInterface},{mkdtemp,rm,realpath},{homedir,tmpdir},{join},{existsSync},{createServer}]=await Promise.all(
  ['node:child_process','node:events','node:readline','node:fs/promises','node:os','node:path','node:fs','node:http'].map(name=>import(name)));
 const executable=relative?join(homedir(),relative):override;
 test('installed '+adapter+(adapter==='opencode'&&!relative?' v2':'')+' ACP opens a native session and sends a loopback turn',
  {skip:!executable||!existsSync(executable)||!existsSync(sandbox),timeout:15000},async()=>{
   const {createAcpConversation}=await import('../src-tauri/pi/acp-conversation.mjs');
   const root=await realpath(await mkdtemp(join(tmpdir(),'yam-acp-chat-')));
   let modelCalls=0,requestedApproval=false,holdTurn=false,heldTurnStarted=false;
   const held=join(root,'requires-approval.txt');
   const server=createServer(async(req,res)=>{
    const chunks=[];for await(const chunk of req)chunks.push(chunk);
    if(adapter==='gemini'&&req.url.includes('countTokens'))return res.end('{"totalTokens":10}');
    if(holdTurn&&(req.url.endsWith('/messages')||req.url.includes('streamGenerateContent')||req.url.endsWith('/chat/completions'))){
     heldTurnStarted=true;
     res.writeHead(200,{'content-type':'text/event-stream'});res.flushHeaders();
     return;
    }
    if(adapter==='dsh'&&req.url.endsWith('/messages')){
     modelCalls++;
     const {model,tools}=JSON.parse(Buffer.concat(chunks));
     const offer=!requestedApproval&&tools?.some(tool=>tool.name==='write'&&tool.input_schema?.properties?.sandbox_permissions);
     if(offer)requestedApproval=true;
     const content_block=offer?{type:'tool_use',id:'toolu_fixture',name:'write',input:{}}:{type:'text',text:''};
     const delta=offer?{type:'input_json_delta',partial_json:JSON.stringify({file_path:held,content:'fixture',sandbox_permissions:'danger-full-access',justification:'Verify rejection in the isolated fixture'})}:
      {type:'text_delta',text:'ACP fixture reply'};
     const frames=[{type:'message_start',message:{id:'msg_fixture',type:'message',role:'assistant',content:[],model,stop_reason:null,stop_sequence:null,usage:{input_tokens:10,output_tokens:0}}},
      {type:'content_block_start',index:0,content_block},{type:'content_block_delta',index:0,delta},
      {type:'content_block_stop',index:0},{type:'message_delta',delta:{stop_reason:offer?'tool_use':'end_turn',stop_sequence:null},usage:{output_tokens:2}},{type:'message_stop'}];
     res.writeHead(200,{'content-type':'text/event-stream'});
     return res.end(frames.map(frame=>'event: '+frame.type+'\ndata: '+JSON.stringify(frame)+'\n\n').join(''));
    }
    if(!req.url.includes('streamGenerateContent')&&!req.url.endsWith('/chat/completions'))return res.writeHead(404).end();
    modelCalls++;
    const data=adapter==='gemini'?{candidates:[{content:{role:'model',parts:[{text:'ACP fixture reply'}]},finishReason:'STOP'}],usageMetadata:{promptTokenCount:5,candidatesTokenCount:3,totalTokenCount:8}}:
     {id:'chatcmpl_fixture',object:'chat.completion.chunk',created:0,model:'fixture',choices:[{index:0,delta:{role:'assistant',content:'ACP fixture reply'},finish_reason:'stop'}],
      usage:{prompt_tokens:5,completion_tokens:3,total_tokens:8}};
    res.writeHead(200,{'content-type':'text/event-stream'});
    res.end('data: '+JSON.stringify(data)+'\n\n'+(adapter==='opencode'?'data: [DONE]\n\n':''));
   });
   server.listen(0,'127.0.0.1');await once(server,'listening');
   const port=server.address().port,base='http://127.0.0.1:'+port;
   const env={HOME:root,PATH:process.env.PATH,GEMINI_CLI_HOME:root,GEMINI_API_KEY:'fixture',GOOGLE_GEMINI_BASE_URL:base,
    DSH_HOME:join(root,'dsh'),DEEPSEEK_API_KEY:'fixture',DEEPSEEK_BASE_URL:base,
    OPENCODE_SERVER_USERNAME:'yam',OPENCODE_SERVER_PASSWORD:'fixture-server-password',OPENCODE_DISABLE_AUTOUPDATE:'1',OPENCODE_DISABLE_LSP_DOWNLOAD:'1',OPENCODE_DISABLE_MODELS_FETCH:'1',
    OPENCODE_CONFIG_CONTENT:JSON.stringify({model:'fixture/local',enabled_providers:['fixture'],provider:{fixture:{npm:'@ai-sdk/openai-compatible',
     name:'Fixture',options:{baseURL:base+'/v1',apiKey:'fixture'},models:{local:{name:'Local',variants:{low:{reasoningEffort:'low'}}},other:{name:'Other'}}}}})};
   const profile='(version 1) (allow default) (deny network-outbound) (allow network-outbound (remote ip "localhost:'+(adapter==='opencode'?'*':port)+'"))';
   const args=adapter==='gemini'?['--acp','--model','gemini-2.5-pro']:adapter==='dsh'?['--profile','acp']:relative?['acp','--pure','--print-logs']:['acp'];
   const start=()=>spawn(sandbox,['-p',profile,executable,...args],{cwd:root,env,stdio:['pipe','pipe','pipe']});
   const connect=()=>{
    const child=start(),closed=once(child,'close');void closed.catch(()=>{});child.stdin.on('error',()=>{});
    let stderr='';child.stderr.on('data',data=>{stderr=(stderr+data).slice(-4000);});
    const events=[],errors=[],configFrames=[];
    const bridge=createAcpConversation(frame=>child.stdin.write(JSON.stringify(frame)+'\n'),(...event)=>events.push(event),{adapter});
    const lines=createInterface({input:child.stdout});
    lines.on('line',line=>{
     const frame=JSON.parse(line);if(frame.error)errors.push(frame.error);
     if(frame.id!=null||['config_option_update','current_mode_update'].includes(frame.params?.update?.sessionUpdate)){
      configFrames.push(frame);if(configFrames.length>8)configFrames.shift();
     }
     bridge.observe(frame);
    });
    return {bridge,events,configFrames,
     async open(id){
      await Promise.race([bridge.open(root,id),closed.then(()=>assert.fail('native ACP exited during startup'))])
       .catch(error=>{throw Error(JSON.stringify(errors)+'\n'+stderr,{cause:error});});
     },
     async close(){lines.close();child.kill('SIGTERM');await closed;}
    };
   };
   let connection=connect();
   try{
    await connection.open();
    const {bridge,events}=connection;
    const [[id]]=events,state=()=>bridge.handle('conversation-state',{nativeId:id,requestId});
    assert.equal(state().ready,true);
    assert.ok(state().controls.some(row=>row.category==='model'));
    if(!relative){
     for(const category of ['model','effort',...adapter==='opencode'?['permission']:[]]){
      const option=state().controls.find(row=>row.category===category);
      assert.ok(option,`Native ${category} control`);
      const other=option.choices.find(choice=>choice.value!==option.value);
      assert.ok(other,`Alternate native ${category} option`);
      for(const value of [other.value,option.value]){
       if(!state().controls.find(row=>row.id===option.id)?.choices.some(choice=>choice.value===value))continue;
       const changed=await bridge.handle('conversation-config',{nativeId:id,option:option.id,value});
       if(changed.receipt!=='accepted'){
        await new Promise(resolve=>setTimeout(resolve,200));
        throw Error(JSON.stringify({category,value,receipt:changed.receipt,response:connection.configFrames}).slice(-6500));
       }
       assert.equal(state().controls.find(row=>row.id===option.id).value,value);
      }
     }
    }
    assert.equal(bridge.handle('conversation-send',{nativeId:id,requestId,text:'Reply in plain text for the local fixture.'}).receipt,'pending');
    assert.equal(state().execution.turnId,requestId);
    assert.ok(state().execution.model);
    const advertisedEffort=state().controls.find(row=>row.category==='effort')?.value;
    if(advertisedEffort&&advertisedEffort!=='auto')assert.equal(state().execution.effort,advertisedEffort);
    assert.equal(state().messages.some(row=>row.role==='assistant'),false);
    let denied=false;
    for(let tries=0;tries<200&&!state().ready;tries++){
     const approval=state().approval;
     if(adapter==='dsh'&&approval){
      assert.ok(approval.detail.includes(held));
      assert.equal(bridge.handle('conversation-approval',{nativeId:id,approvalId:approval.id,value:'reject-once'}).receipt,'accepted');
      denied=true;
     }
     await new Promise(resolve=>setTimeout(resolve,25));
    }
    assert.equal(state().receipt,'accepted',JSON.stringify({events,state:state()}));
    assert.equal(state().messages.at(-1).text,'ACP fixture reply');
    assert.ok(events.some(row=>row[1]==='TurnComplete'));
    assert.ok(modelCalls>=1);
    if(adapter==='dsh'){
     assert.equal(denied,true);
     assert.equal(existsSync(held),false);
    }
    holdTurn=true;
    const stoppingId='12345678-1234-4234-8234-123456789ffd';
    assert.equal(bridge.handle('conversation-send',{nativeId:id,requestId:stoppingId,text:'Wait for the isolated stop test.'}).receipt,'pending');
    for(let tries=0;tries<160&&!heldTurnStarted;tries++)await new Promise(resolve=>setTimeout(resolve,25));
    assert.equal(heldTurnStarted,true,'native provider request began without output');
    assert.equal(bridge.handle('conversation-interrupt',{nativeId:id,turnId:stoppingId}).receipt,'pending');
    for(let tries=0;tries<160&&!state().ready;tries++)await new Promise(resolve=>setTimeout(resolve,25));
    assert.equal(state().ready,true,JSON.stringify({events,state:state()}));
    assert.equal(events.at(-1)?.[1],'Interrupt');
    if(adapter==='dsh')return;
    await connection.close();
    connection=connect();
    await connection.open(id);
    assert.deepEqual(connection.events[0],[id,'SessionStart',null]);
    assert.ok(connection.bridge.handle('conversation-state',{nativeId:id}).messages.some(row=>row.text.includes('ACP fixture reply')));
   }finally{
    await connection.close();
    server.closeAllConnections();await new Promise(resolve=>server.close(resolve));
    await rm(root,{recursive:true,force:true});
   }
  });
}

test('Gemini preserves text-only input and exposes native shell approval with its exact command',async()=>{
 const {createAcpConversation}=await import('../src-tauri/pi/acp-conversation.mjs');
 const writes=[],bridge=createAcpConversation(frame=>writes.push(frame),()=>{},{adapter:'gemini'});
 const setup=bridge.open('/fixture');
 bridge.observe({jsonrpc:'2.0',id:writes.at(-1).id,result:{protocolVersion:1}});await tick();
 bridge.observe({jsonrpc:'2.0',id:writes.at(-1).id,result:{sessionId:nativeId}});await setup;
 assert.equal(bridge.handle('conversation-send',{nativeId,requestId,text:' $echo fixture'}).receipt,'rejected');
 assert.equal(bridge.handle('conversation-send',{nativeId,requestId,text:'Check the fixture'}).receipt,'pending');
 const prompt=writes.at(-1);
 bridge.observe({jsonrpc:'2.0',id:19,method:'session/request_permission',params:{sessionId:nativeId,
  toolCall:{toolCallId:'fixture',title:'echo fixture',content:[],locations:[],kind:'execute'},
  options:[{optionId:'once',kind:'allow_once',name:'Allow once'}]}});
 const approval=bridge.handle('conversation-state',{nativeId}).approval;
 assert.match(approval.detail,/echo fixture/);
 assert.equal(bridge.handle('conversation-approval',{nativeId,approvalId:approval.id,value:'once'}).receipt,'accepted');
 bridge.observe({jsonrpc:'2.0',id:prompt.id,result:{stopReason:'end_turn'}});
});

for(const adapter of ['gemini','opencode','dsh']){
 test(adapter+' publishes the selected execution and cancels before any assistant output',async()=>{
  const {createAcpConversation}=await import('../src-tauri/pi/acp-conversation.mjs');
  const writes=[],events=[],bridge=createAcpConversation(frame=>writes.push(frame),(...event)=>events.push(event),{adapter});
  const respond=(request,result)=>bridge.observe({jsonrpc:'2.0',id:request.id,result});
  const opening=bridge.open('/fixture');respond(writes.at(-1),{protocolVersion:1});await tick();
  const value=adapter==='dsh'?'["deepseek-official","fixture-model"]':'fixture-model';
  const config=(category,id,currentValue)=>({category,id,name:id,currentValue,type:'select',options:[{value:currentValue,name:currentValue}]});
  respond(writes.at(-1),{sessionId:nativeId,configOptions:[config('model','model',value),config('thought_level','effort','high')]});await opening;
  bridge.handle('conversation-send',{nativeId,requestId,text:'Wait for cancellation'});
  const prompt=writes.at(-1);
  const state=()=>bridge.handle('conversation-state',{nativeId});
  assert.deepEqual(state().execution,{model:'fixture-model',effort:'high',turnId:requestId,
   ...(adapter==='dsh'?{provider:'deepseek-official'}:{})});
  assert.equal(state().messages.some(message=>message.role==='assistant'),false);
  assert.equal(bridge.handle('conversation-interrupt',{nativeId,turnId:'old-turn'}).receipt,'rejected');
  assert.equal(bridge.handle('conversation-interrupt',{nativeId,turnId:requestId}).receipt,'pending');
  assert.equal(bridge.handle('conversation-interrupt',{nativeId,turnId:requestId}).receipt,'rejected');
  assert.equal(writes.filter(frame=>frame.method==='session/cancel').length,1);
  respond(prompt,{stopReason:'cancelled'});await tick();
  assert.equal(events.at(-1)?.[1],'Interrupt');
  assert.equal(state().ready,true);
 });
}
