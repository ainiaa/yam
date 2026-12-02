import {savedConversationForSession} from '../src/session-actions.ts';
import {beginTerminalReplay,parseTerminalReplay} from '../src/terminal-view-lifecycle.ts';
import {englishUiRead} from './fixtures/english-ui-source.mjs';
const readFileSync=(...args)=>englishUiRead(rawReadFileSync,...args);
import './fixtures/i18n-test-init.mjs';
import * as windowContext from '../src/window-context.ts';
import * as layoutOperations from '../src/terminal-layout.ts';
import {terminalPaneId,terminalPaneIndex} from '../src/terminal-layout.ts';
import {test} from 'node:test';
import assert from 'node:assert/strict';
import ts from 'typescript';
import {readFileSync as rawReadFileSync} from 'node:fs';
import {createRequire} from 'node:module';
import {applyTerminalFrame,validateTerminalFrame} from '../src/terminal-frame.ts';
import {replayOutput} from '../src/session-stream.ts';
import {assignTerminalPane} from '../src/terminal-layout.ts';
import {captureAttention,isCurrentAttention} from '../src/attention-actions.ts';
import {readHistoryWindow} from '../src/history.ts';
const receipt=()=>({id:'generation:turn:PermissionRequest',revision:3,turn_id:'turn',kind:'needs_permission',delivery:'accepted',read:false,error:null});
const record=()=>({summary:{session_id:'s-one',cwd:'/repo',title:'Recorded title'},status:'running',agent:{generation:'generation',turn_id:'turn',revision:3,phase:'needs_permission',integration:'connected',agent_session_id:'native',inbox:[receipt()]}});
const source=ts.createSourceFile('App.tsx',readFileSync(new URL('../src/App.tsx',import.meta.url),'utf8'),ts.ScriptTarget.Latest,true,ts.ScriptKind.TSX);
function functions(names){const found=[];function visit(n){if(ts.isFunctionDeclaration(n)&&names.includes(n.name?.text))found.push(n.getText(source));ts.forEachChild(n,visit)}visit(source);assert.equal(found.length,names.length);return ts.transpileModule(found.join('\n'),{compilerOptions:{target:ts.ScriptTarget.ESNext}}).outputText;}
const deferred=()=>{let resolve,reject;const promise=new Promise((a,b)=>{resolve=a;reject=b});return {promise,resolve,reject}};
const tick=()=>new Promise(setImmediate);
test('explicit historical read targets only the selected receipt and refreshes without navigation',async()=>{
 const calls=[],errors=[],refresh=[];
 const bindings={invoke:async(command,args)=>calls.push({command,args}),refreshHistory:async()=>refresh.push(true),setError:error=>errors.push(error),terminalMounted:{current:true},ownerConnectionAvailable:{current:{version:1,available:true}}};
 const mark=new Function(...Object.keys(bindings),functions(['markReceiptRead'])+';return markReceiptRead')(...Object.values(bindings));
 await mark(record(),receipt());
 assert.deepEqual(calls,[{command:'read_agent_receipt',args:{sessionId:'s-one',receipt:receipt().id,revision:3}}]);assert.deepEqual(refresh,[true]);assert.deepEqual(errors,[]);
});
test('explicit historical read reports stale rejection and does not refresh',async()=>{
 const errors=[],refresh=[];
 const bindings={invoke:async()=>{throw Error('Stale agent receipt revision')},refreshHistory:async()=>refresh.push(true),setError:error=>errors.push(error),terminalMounted:{current:true},ownerConnectionAvailable:{current:{version:1,available:true}}};
 const mark=new Function(...Object.keys(bindings),functions(['markReceiptRead'])+';return markReceiptRead')(...Object.values(bindings));
 await mark(record(),receipt());assert.match(errors[0],/Stale agent receipt revision/);assert.deepEqual(refresh,[]);
});
test('explicit read does not refresh a replacement owner after delayed acknowledgement',async()=>{
 const gate=deferred(),refresh=[],ownerConnectionAvailable={current:{version:1,available:true}};
 const bindings={invoke:()=>gate.promise,refreshHistory:async()=>refresh.push(true),setError:()=>assert.fail('stale error'),terminalMounted:{current:true},ownerConnectionAvailable};
 const mark=new Function(...Object.keys(bindings),functions(['markReceiptRead'])+';return markReceiptRead')(...Object.values(bindings));
 const pending=mark(record(),receipt());ownerConnectionAvailable.current={version:2,available:true};gate.resolve();await pending;assert.deepEqual(refresh,[]);
});
test('explicit read reports an unavailable owner without sending a request',async()=>{
 const calls=[],errors=[],bindings={invoke:async()=>calls.push(true),refreshHistory:async()=>assert.fail('unexpected refresh'),setError:error=>errors.push(error),terminalMounted:{current:true},ownerConnectionAvailable:{current:{version:1,available:false}}};
 const mark=new Function(...Object.keys(bindings),functions(['markReceiptRead'])+';return markReceiptRead')(...Object.values(bindings));
 await mark(record(),receipt());assert.deepEqual(calls,[]);assert.match(errors[0],/unavailable/i);
});
function harness(options={}){
 const calls=[],errors=[],writes=[],views=new Map(),conversationOpenRef={current:options.conversation??false};
 const detailVersion={current:0},layoutRestore={current:{version:0}},sessionId={current:null},selectedRecord={current:null},ownerConnectionAvailable={current:{available:true,version:0}},terminalMounted={current:true},attentionOperation={current:0};
 const view={ready:true,cursor:16,attachVersion:0,disposed:false,availability:'available',live:true,status:'running'};
 const parserCallbacks=[];
 const tools={request:{directory:'/other',owner:0,path:'/other'},tab:'files',open:false,inboxReview:null};
 const h={calls,errors,writes,views,view,tools,conversationOpenRef,parserCallbacks,viewClaimSelection:{current:0},pendingViewClaims:{current:new Map()},paneClaimSelection:{current:new Map()},detailVersion,layoutRestore,sessionId,selectedRecord,ownerConnectionAvailable,terminalMounted,attentionOperation};
 const bindings={document:{activeElement:null},refreshSelectedAgent(){},conversationOpenRef,showConversation(value){conversationOpenRef.current=value;},terminalStatuses:new Set(["succeeded","failed","stopped","needs_attention"]),isMainWindow:true,desktopWindow:{slot:"main",epoch:1,main_epoch:1,restore_blocked:false,requested_session:null,owned_ids:[]},windowPreferenceKey:name=>windowContext.windowPreferenceKey("main",name),...layoutOperations,terminalPaneId,terminalPaneIndex,captureAttention,isCurrentAttention,viewClaimSelection:{current:0},pendingViewClaims:{current:new Map()},paneClaimSelection:{current:new Map()},detailVersion,layoutRestore,sessionId,selectedRecord,ownerConnectionAvailable,terminalMounted,attentionOperation,terminalViews:{current:views},setError:e=>errors.push(e),cancelLayoutRestore(){layoutRestore.current.version++},async openHistory(r){view.record=r;views.set(r.summary.session_id,view);view.attachVersion++;detailVersion.current++;layoutRestore.current.version++;sessionId.current=r.summary.session_id;selectedRecord.current=r;const receipt={view,attachment:view.attachVersion,detail:detailVersion.current,intent:layoutRestore.current.version};if(options.attach)await options.attach.promise;return receipt;},async invoke(command,args){calls.push({command,args});if(command==='claim_terminal_view')return 1;if(options.invoke)return options.invoke(command,args,h);if(command==='get_session')return record();},async refreshHistory(valid){if(options.refresh)return options.refresh(valid,h);if(!valid||valid())writes.push('refresh');}};
 Object.assign(bindings,{projectToolsIntent:{current:0},projectToolsOpenRef:{current:false},requestAnimationFrame(){},setProjectToolsRequest:value=>tools.request=value,setProjectToolsTab:value=>tools.tab=value,setProjectToolsOpen:value=>tools.open=value,setInboxGitReview:update=>tools.inboxReview=update(tools.inboxReview)});
 if(options.realAttach){
  Object.assign(view,{live:true,status:'running',record:null,attaching:false,lifecycleRevision:0,projection:true,element:{dataset:{sessionId:'s-one'}},fit:{fit(){}},instance:{focus(){}}});
  Object.assign(bindings,{zoomedPaneIdRef:{current:null},setTerminalPaneZoom(){},outputCursor:{current:16},setSessionStatus:value=>writes.push({status:value}),assignTerminalPane,terminalLayoutRef:{current:{mode:'single',panes:[null],focused:0}},creatingSession:{current:false},document:{activeElement:null,body:{}},createTerminalView:()=>view,setError:e=>errors.push(e),setTerminalLayout:()=>{},showTerminalLayout:()=>{},focusTerminalPane(){sessionId.current='s-one';selectedRecord.current=view.record;},setRecoveryRevision:()=>{},renderFrame:async()=>{await options.attach.promise;view.ready=true;view.cursor=16;},pendingOutput:{current:{delete(){}}},pendingState:{current:new Map()},terminalPaneVisible:()=>true,requestAnimationFrame:()=>{},terminalPaneHasSize:()=>true,syncViewSize:()=>{}});
  bindings.terminalViews.current={get:id=>views.get(id),setProtected(){},open(id,_live,factory){if(!views.has(id))views.set(id,factory());return views.get(id)},retain(){},setRunning(){}};
  h.actualViews=bindings.terminalViews;
  delete bindings.openHistory;
  if(options.realFocus){delete bindings.focusTerminalPane;Object.assign(bindings,{savedConversationForSession,localStorage:{getItem:()=>null},taskMonitor:{current:null},selectionVersion:{current:0},previousSession:{current:null},terminal:{current:null},fitAddon:{current:null},setSession:()=>{},setSelectedAgent:()=>{},setActiveProject:()=>{},setTerminalNotice:()=>{},syncNotificationContext:()=>{}});}
  if(options.realFrame){delete bindings.renderFrame;Object.assign(bindings,{validateTerminalFrame,applyTerminalFrame:()=>options.attach.promise,setTerminalNotice:()=>writes.push('notice'),terminalStatuses:new Set(['succeeded','failed','stopped'])});}
  if(options.realRaw){Object.assign(view,{cursor:null,ready:false,projection:false,replayVersion:0,instance:{reset(){writes.push('reset')},write(_data,done){parserCallbacks.push(done)},focus(){}}});Object.assign(bindings,{beginTerminalReplay,parseTerminalReplay,replayOutput,setTerminalNotice:()=>writes.push('notice'),terminalStatuses:new Set(['succeeded','failed','stopped']),setAgentPhase:value=>writes.push({phase:value}),agentOutputWindow:{current:''},updateAgentPhase:()=>writes.push('parsed-phase')});bindings.pendingOutput.current.drain=()=>[];}
 }
 Object.assign(h,new Function(...Object.keys(bindings),functions(options.realAttach?[...(options.realFocus?['focusTerminalPane']:[]),...(options.realFrame?['renderFrame']:[]),'claimWindowView','openHistory','openTerminal','openSession','openReceipt','closeProjectTools']:['openTerminal','openSession','openReceipt','closeProjectTools'])+';return {openSession,openReceipt,closeProjectTools}')(...Object.values(bindings)));
 return h;
}
test('F5 captures complete original provenance and fixed permission guidance',()=>{
 const r=record(),e=receipt(),a=captureAttention(r,e,r.agent);assert.equal(a.state,'current');assert.equal(a.generation,'generation');assert.equal(a.turnId,'turn');assert.match(a.explanation,/terminal/i);assert.equal(isCurrentAttention(a,r),true);
 e.revision=99;assert.equal(a.receipt.revision,3);
});
for(const [name,change] of [
 ['missing generation',r=>delete r.agent.generation],['missing turn',r=>delete r.agent.turn_id],['invalid revision',r=>r.agent.inbox[0].revision=-1],['phase advanced',r=>r.agent.phase='working'],['turn advanced',r=>r.agent.turn_id='new'],['generation advanced',r=>r.agent.generation='new'],['ended',r=>r.status='stopped'],['integration unavailable',r=>r.agent.integration='unavailable'],['unsupported kind',r=>r.agent.inbox[0].kind='mystery']
])test('F5 provenance rejects '+name,()=>{const original=record(),a=captureAttention(original,receipt(),original.agent),fresh=record();change(fresh);assert.equal(isCurrentAttention(a,fresh),false)});
test('F5 missing card proof remains unknown and does not infer generation from receipt text',()=>{const r=record();assert.equal(captureAttention(r,receipt()).state,'unknown');});
test('nonselected current receipt is read after attachment and fresh identity check',async()=>{const h=harness(),r=record();h.sessionId.current='other';await h.openReceipt(r,receipt());assert.equal(h.sessionId.current,'s-one');assert.equal(h.calls.filter(c=>c.command==='read_agent_receipt').length,1);});
test('nonselected stale receipt is not read after attachment',async()=>{const h=harness({invoke:async command=>{if(command==='get_session'){const r=record();r.agent.turn_id='new';return r;}}}),r=record();await h.openReceipt(r,receipt());assert.equal(h.calls.filter(c=>c.command==='read_agent_receipt').length,0);});
test('nonselected receipt rejects a fresh record from a different session',async()=>{let reads=0;const h=harness({invoke:async command=>{if(command==='get_session'){const r=record();if(++reads===2)r.summary.session_id='s-other';return r;}}}),r=record();await h.openReceipt(r,receipt());assert.equal(h.calls.filter(c=>c.command==='read_agent_receipt').length,0);});
test('nonselected receipt is not read when selection changes during fresh lookup',async()=>{const gate=deferred();let reads=0;const h=harness({invoke:async command=>command==='get_session'?(++reads===2?gate.promise:record()):undefined}),r=record();const pending=h.openReceipt(r,receipt());await tick();h.detailVersion.current++;gate.resolve(r);await pending;assert.equal(h.calls.filter(c=>c.command==='read_agent_receipt').length,0);});
test('successfully opening a historical notification acknowledges exactly that receipt',async()=>{
 const h=harness(),r=record();
 await h.openReceipt(r,receipt(),{...r.agent,phase:'working'},false);
 assert.equal(h.sessionId.current,'s-one');
 assert.deepEqual(h.calls.filter(call=>call.command==='read_agent_receipt'),[
  {command:'read_agent_receipt',args:{sessionId:'s-one',receipt:receipt().id,revision:receipt().revision}},
 ]);
 assert.deepEqual(h.writes,['refresh']);
});
test('opening unavailable historical output leaves the receipt unread',async()=>{
 const h=harness(),r=record();
 h.view.availability='terminal_unavailable';
 await h.openReceipt(r,receipt(),{...r.agent,phase:'working'},false);
 assert.deepEqual(h.calls.filter(call=>call.command==='read_agent_receipt'),[]);
});
test('the inbox uses an atomic response for rows and the unread badge',async()=>{
 const page={revision:'owner:9',items:[{receipt:{read:false}}],next_cursor:null,unread_total:101};
 const writes=[];
 const bindings={
  inboxVersion:{current:0},inboxLoading:{current:false},readHistoryWindow,
  inboxQueryRef:{current:{key:'all',request:{}}},
  inboxPageRef:{current:null},ownerConnectionAvailable:{current:{available:true,version:1}},
  terminalMounted:{current:true},setInboxPage:value=>writes.push(value),
  invoke:async()=>page,setError:assert.fail,
 };
 const refresh=new Function(...Object.keys(bindings),functions(['refreshInbox'])+';return refreshInbox')(...Object.values(bindings));
 await refresh();
 assert.equal(writes.length,1);
 assert.equal(writes[0].unread_total,101);
 assert.deepEqual(writes[0].items,page.items);
});
test('F5 actual App current card requires postattachment fresh get_session before exact ACK',async()=>{const h=harness();const r=record();await h.openReceipt(r,receipt(),r.agent);assert.deepEqual(h.calls.map(c=>c.command),['get_session','get_session','read_agent_receipt']);assert.deepEqual(h.calls[2].args,{sessionId:'s-one',receipt:receipt().id,revision:3,onlyCurrent:true});assert.deepEqual(h.writes,['refresh']);});
test('reviewing an inbox receipt selects its own worktree and opens changes without marking it read',async()=>{
 const r=record();r.summary.cwd='/worktrees/one';
 const entry={...receipt(),kind:'response_finished'},agent={...r.agent,phase:entry.kind,inbox:[entry]};
 r.agent=agent;
 const h=harness({conversation:true,invoke:async command=>command==='get_session'?r:undefined});
 h.sessionId.current='s-other';
 h.selectedRecord.current={summary:{session_id:'s-other',cwd:'/worktrees/two'}};
 await h.openReceipt(r,entry,agent,true,'changes');
 assert.equal(h.sessionId.current,'s-one');
 assert.equal(h.selectedRecord.current.summary.cwd,'/worktrees/one');
 assert.deepEqual(h.tools,{request:null,tab:'changes',open:true,inboxReview:{sessionId:'s-one',receiptId:entry.id,version:1}});
 assert.equal(h.conversationOpenRef.current,false);
 assert.deepEqual(h.calls.map(call=>call.command),['get_session']);
 assert.deepEqual(h.writes,[]);
});
test('response-ready review opens current task changes while waiting for a completion receipt',async()=>{
 const r=record(),entry={...receipt(),kind:'needs_attention'};
 r.agent={...r.agent,phase:entry.kind,inbox:[entry]};
 const h=harness({invoke:async name=>name==='get_session'?r:undefined});
 await h.openReceipt(r,entry,r.agent,true,'changes');
 assert.equal(h.tools.tab,'changes');
 assert.equal(h.tools.inboxReview?.sessionId,'s-one');
 assert.equal(h.tools.inboxReview?.receiptId,undefined);
 assert.equal(h.calls.some(call=>call.command==='read_agent_receipt'),false);
});
test('opening a completion notification selects its frozen receipt and marks only that row read',async()=>{
 const r=record(),entry={...receipt(),kind:'response_finished'};
 r.agent={...r.agent,phase:entry.kind,inbox:[entry]};
 const h=harness({invoke:async name=>name==='get_session'?r:undefined});
 await h.openReceipt(r,entry,r.agent,false,'result');
 assert.equal(h.tools.inboxReview?.receiptId,entry.id);
 assert.deepEqual(h.calls.find(call=>call.command==='read_agent_receipt')?.args,{sessionId:'s-one',receipt:entry.id,revision:entry.revision});
});
test('an inbox review superseded by a different selection does not open the new session changes',async()=>{
 const gate=deferred(),h=harness({attach:gate});const r=record();
 const pending=h.openReceipt(r,{...receipt(),kind:'response_finished'},undefined,undefined,'changes');
 await tick();
 h.sessionId.current='s-other';
 h.detailVersion.current++;
 gate.resolve();
 await pending;
 assert.equal(h.tools.open,false);
 assert.equal(h.tools.tab,'files');
 assert.deepEqual(h.calls.map(call=>call.command),['get_session']);
});
test('an inbox review never opens local changes for a remote session',async()=>{
 const remote=record();remote.summary.ssh={host:'remote'};
 const h=harness({invoke:async()=>remote});
 await h.openReceipt(record(),{...receipt(),kind:'response_finished'},undefined,undefined,'changes');
 assert.equal(h.tools.open,false);
 assert.deepEqual(h.calls.map(call=>call.command),['get_session']);
});
test('closing the workspace cancels an in-flight inbox review open',async()=>{
 const gate=deferred(),h=harness({attach:gate});
 h.tools.open=true;
 const pending=h.openReceipt(record(),{...receipt(),kind:'response_finished'},undefined,undefined,'changes');
 await tick();
 h.closeProjectTools();
 gate.resolve();
 await pending;
 assert.equal(h.tools.open,false);
 assert.equal(h.tools.inboxReview,null);
});
test('F5 actual App fresh phase advancement preserves original and newer unread',async()=>{let n=0;const h=harness({invoke:async command=>{if(command==='get_session'){const r=record();if(++n===2){r.agent.phase='working';r.agent.turn_id='new';r.agent.inbox.push({...receipt(),id:'generation:new:TurnComplete',revision:4,turn_id:'new'});}return r;}}});const r=record();await h.openReceipt(r,receipt(),r.agent);assert.equal(n,2);assert.equal(h.calls.filter(c=>c.command==='read_agent_receipt').length,0);});
for(const transition of ['away-back','same-id-attach','owner-error','unmount','disposed'])test('F5 actual App pending freshness fences '+transition,async()=>{
 const gate=deferred();let n=0;const h=harness({invoke:async command=>command==='claim_terminal_view'?1:command==='get_session'?(++n===2?gate.promise:record()):undefined});const r=record();const running=h.openReceipt(r,receipt(),r.agent);await tick();
 if(transition==='away-back')h.detailVersion.current+=2;
 if(transition==='same-id-attach')h.view.attachVersion++;
 if(transition==='owner-error'){h.ownerConnectionAvailable.current.version++;h.ownerConnectionAvailable.current.available=false;}
 if(transition==='unmount')h.terminalMounted.current=false;
 if(transition==='disposed')h.view.disposed=true;
 gate.resolve(record());await running;assert.equal(h.calls.filter(c=>c.command==='read_agent_receipt').length,0);assert.deepEqual(h.errors,[]);assert.deepEqual(h.writes,[]);
});
test('F5 actual App failed stale navigation never acknowledges existing same-ID view',async()=>{const gate=deferred();const h=harness({invoke:async()=>gate.promise});h.views.set('s-one',h.view);h.sessionId.current='s-one';const r=record();const running=h.openReceipt(r,receipt(),r.agent);h.detailVersion.current++;gate.resolve(r);await running;assert.equal(h.calls.filter(c=>c.command==='read_agent_receipt').length,0);});
test('F5 actual App stale read rejection cannot overwrite newer selection error',async()=>{const gate=deferred();const h=harness({invoke:async command=>command==='claim_terminal_view'?1:command==='get_session'?record():gate.promise});const r=record();const running=h.openReceipt(r,receipt(),r.agent);await tick();h.detailVersion.current++;gate.reject(Error('old receipt error'));await running;assert.deepEqual(h.errors,[])});
test('F5 actual refreshHistory fences delayed page, selected record, error and finally internally',async()=>{
 const page=deferred(),loading=[],writes=[],errors=[];let valid=true;
 const bindings={terminalMounted:{current:true},sessionId:{current:null},selectionVersion:{current:0},setSession(){},isMainWindow:true,desktopWindow:{slot:"main",epoch:1,main_epoch:1,restore_blocked:false,requested_session:null,owned_ids:[]},windowPreferenceKey:name=>windowContext.windowPreferenceKey("main",name),...layoutOperations,terminalPaneId,terminalPaneIndex,ownerConnectionAvailable:{current:{available:true,version:1}},terminalViews:{current:{get:()=>undefined}},historyRefreshVersion:{current:0},historyWindow:{current:{key:"",pages:1}},readHistoryWindow,historyContext:{current:{query:'',status:'all',titles:{},projects:[]}},historyRequest:()=>({}),invoke:c=>c==='history_overview'?Promise.resolve({}):page.promise,setHistoryLoading:v=>loading.push(v),setHistory:v=>writes.push(v),setHistoryCursor:()=>writes.push('cursor'),setHistoryOverview:()=>writes.push('overview'),refreshInbox:()=>writes.push('inbox'),refreshPendingNotifications:()=>writes.push('notifications'),selectedRecord:{current:null},setSelectedAgent:()=>writes.push('agent'),setError:e=>errors.push(e),clearDeletedSessionNames:()=>writes.push('delete'),deletionReceiptKey:{current:''}};
 const refresh=new Function(...Object.keys(bindings),functions(['refreshHistory','refreshSelectedAgent'])+';return refreshHistory')(...Object.values(bindings));const running=refresh(()=>valid);valid=false;page.resolve({items:[],next_cursor:null});await running;assert.deepEqual(writes,[]);assert.deepEqual(errors,[]);assert.deepEqual(loading,[false]);
});
for(const kind of ['needs_permission','needs_attention','response_finished','failed','interrupted'])test('F5 distinct current '+kind+' receipt keeps original action',()=>{
 const r=record();r.agent.phase=kind;r.agent.inbox[0].kind=kind;const a=captureAttention(r,r.agent.inbox[0],r.agent);assert.equal(a.state,'current');assert.equal(isCurrentAttention(a,r),true);
});
for(const [name,change] of [['duplicate receipt',r=>r.agent.inbox.push({...r.agent.inbox[0]})],['session mismatch',r=>r.summary.session_id='other'],['read already',r=>r.agent.inbox[0].read=true],['sameID changed revision',r=>r.agent.inbox[0].revision++],['unsafe integer',r=>r.agent.revision=Infinity]])test('F5 exact identity rejects '+name,()=>{const r=record(),a=captureAttention(r,receipt(),r.agent);change(r);assert.equal(isCurrentAttention(a,r),false);});
test('F5 inherited object keys are not recognized receipt kinds',()=>{const r=record();r.agent.phase='constructor';r.agent.inbox[0].kind='constructor';const a=captureAttention(r,r.agent.inbox[0],r.agent);assert.equal(a.state,'unknown');});
for(const settle of ['resolve','reject'])test('F5 actual App pending attachment '+settle+' after new selection has no stale effects',async()=>{
 const gate=deferred(),h=harness({attach:gate});const r=record();const running=h.openReceipt(r,receipt(),r.agent);await tick();h.detailVersion.current++;h.sessionId.current='s-two';gate[settle](settle==='reject'?Error('old attach'):undefined);await running;assert.equal(h.calls.filter(c=>c.command==='read_agent_receipt').length,0);assert.deepEqual(h.errors,[]);assert.deepEqual(h.writes,[]);
});
test('F5 scoped history refresh never strands an existing ordinary loading operation',async()=>{
 const pages=[],loading=[],writes=[];let valid=true;
 const bindings={terminalMounted:{current:true},sessionId:{current:null},selectionVersion:{current:0},setSession(){},isMainWindow:true,desktopWindow:{slot:"main",epoch:1,main_epoch:1,restore_blocked:false,requested_session:null,owned_ids:[]},windowPreferenceKey:name=>windowContext.windowPreferenceKey("main",name),...layoutOperations,terminalPaneId,terminalPaneIndex,ownerConnectionAvailable:{current:{available:true,version:1}},terminalViews:{current:{get:()=>undefined}},historyRefreshVersion:{current:0},historyWindow:{current:{key:"",pages:1}},readHistoryWindow,historyContext:{current:{query:'',status:'all',titles:{},projects:[]}},historyRequest:()=>({}),invoke:c=>c==='history_overview'?Promise.resolve({}):new Promise(resolve=>pages.push(resolve)),setHistoryLoading:v=>loading.push(v),setHistory:v=>writes.push(v),setHistoryCursor:()=>{},setHistoryOverview:()=>{},refreshInbox:()=>{},refreshPendingNotifications:()=>{},selectedRecord:{current:null},setSelectedAgent:()=>{},setError:()=>{},clearDeletedSessionNames:()=>{},deletionReceiptKey:{current:''}};
 const refresh=new Function(...Object.keys(bindings),functions(['refreshHistory','refreshSelectedAgent'])+';return refreshHistory')(...Object.values(bindings));
 const ordinary=refresh(),scoped=refresh(()=>valid);valid=false;pages[1]({items:[],next_cursor:null});await scoped;pages[0]({items:[],next_cursor:null});await ordinary;assert.equal(loading.at(-1),false);
});
for(const stage of ['page-success','page-error','selected-success','selected-error'])test('F5 actual scoped refresh '+stage+' after cancel does not update selected/global UI',async()=>{
 const gate=deferred(),errors=[],writes=[],loading=[],selected=record(),view={record:selected,attachVersion:1,disposed:false,status:'running'};let valid=true;
 const bindings={terminalMounted:{current:true},sessionId:{current:"s-one"},selectionVersion:{current:0},setSession(){},isMainWindow:true,desktopWindow:{slot:"main",epoch:1,main_epoch:1,restore_blocked:false,requested_session:null,owned_ids:[]},windowPreferenceKey:name=>windowContext.windowPreferenceKey("main",name),...layoutOperations,terminalPaneId,terminalPaneIndex,ownerConnectionAvailable:{current:{available:true,version:1}},terminalViews:{current:{get:()=>view}},historyRefreshVersion:{current:0},historyWindow:{current:{key:"",pages:1}},readHistoryWindow,historyContext:{current:{query:'',status:'all',titles:{},projects:[]}},historyRequest:()=>({}),invoke:c=>c==='history_overview'?Promise.resolve({}):c==='get_session'||stage.startsWith('page')?gate.promise:Promise.resolve({items:[],next_cursor:null}),setHistoryLoading:v=>loading.push(v),setHistory:v=>writes.push('history'),setHistoryCursor:()=>writes.push('cursor'),setHistoryOverview:()=>writes.push('overview'),refreshInbox:()=>{},refreshPendingNotifications:()=>assert.fail('scoped read must not fan out notification mutation'),selectedRecord:{current:record()},setSelectedAgent:()=>writes.push('agent'),setError:e=>errors.push(e),clearDeletedSessionNames:()=>{},deletionReceiptKey:{current:''}};
 const refresh=new Function(...Object.keys(bindings),functions(['refreshHistory','refreshSelectedAgent'])+';return refreshHistory')(...Object.values(bindings));const running=refresh(()=>valid);await tick();const before=[...writes];valid=false;if(stage.endsWith('error'))gate.reject(Error('stale failure'));else gate.resolve(stage.startsWith('page')?{items:[],next_cursor:null}:record());await running;assert.deepEqual(writes,before);assert.deepEqual(errors,[]);assert.deepEqual(loading,[false]);
});
for(const settle of ['resolve','reject'])test('F5 actual scoped inbox '+settle+' cannot replace new unread rows or busy owner',async()=>{
 const pending=[],writes=[],errors=[],inboxLoading={current:false},inboxVersion={current:0};let valid=true;
 const bindings={
  inboxVersion,inboxLoading,readHistoryWindow,inboxQueryRef:{current:{key:'all',request:{}}},
  inboxPageRef:{current:null},ownerConnectionAvailable:{current:{available:true,version:1}},terminalMounted:{current:true},
  invoke:()=>new Promise((resolve,reject)=>pending.push({resolve,reject})),setInboxPage:v=>writes.push(v),setError:e=>errors.push(e),
 };
 const refresh=new Function(...Object.keys(bindings),functions(['refreshInbox'])+';return refreshInbox')(...Object.values(bindings));const old=refresh(false,()=>valid),newer=refresh();valid=false;pending[0][settle](settle==='resolve'?{items:[],next_cursor:null}:Error('old inbox'));await old;assert.equal(inboxLoading.current,true);assert.deepEqual(writes,[]);assert.deepEqual(errors,[]);pending[1].resolve({items:['new unread'],next_cursor:null});await newer;assert.equal(inboxLoading.current,false);assert.equal(writes.length,1);
});

test('F5 actual openHistory waits for projection parser then fresh owner read before ACK',async()=>{
 const gate=deferred();let n=0;const h=harness({realAttach:true,attach:gate,invoke:async command=>command==='claim_terminal_view'?1:command==='get_session'?(n++,record()):command==='read_terminal_frame'?{kind:'projection'}:undefined});const r=record();const running=h.openReceipt(r,receipt(),r.agent);await tick();assert.equal(n,1);assert.equal(h.view.attaching,true);assert.equal(h.calls.filter(c=>c.command==='read_agent_receipt').length,0);gate.resolve();await running;assert.equal(n,2);assert.equal(h.calls.filter(c=>c.command==='read_agent_receipt').length,1);assert.equal(h.view.attaching,false);
});
for(const transition of ['reattach','owner-error','away-back'])test('F5 actual openHistory parser pending '+transition+' cannot authorize receipt',async()=>{
 const gate=deferred();const h=harness({realAttach:true,attach:gate,invoke:async command=>command==='claim_terminal_view'?1:command==='get_session'?record():command==='read_terminal_frame'?{kind:'projection'}:undefined});const r=record();const running=h.openReceipt(r,receipt(),r.agent);await tick();if(transition==='reattach')h.view.attachVersion++;if(transition==='owner-error'){h.ownerConnectionAvailable.current.version++;h.ownerConnectionAvailable.current.available=false;}if(transition==='away-back')h.detailVersion.current+=2;gate.resolve();await running;assert.equal(h.calls.filter(c=>c.command==='read_agent_receipt').length,0);assert.deepEqual(h.errors,[]);
});
test('the App Inbox row opens the exact receipt and exits the inbox after a successful attachment',async()=>{
 let expression;function visit(n){if(ts.isJsxSelfClosingElement(n)&&n.tagName.getText(source)==='SessionInbox')expression=n.getText(source);ts.forEachChild(n,visit)}visit(source);assert.ok(expression);
 const require=createRequire(import.meta.url);
 const code=ts.transpileModule('const widget='+expression+';', {compilerOptions:{target:ts.ScriptTarget.ESNext,module:ts.ModuleKind.CommonJS,jsx:ts.JsxEmit.ReactJSX}}).outputText;
 const h=harness(),r=record(),entry=receipt(),inboxStates=[];
 h.sessionId.current='s-one';
 const bindings={sessionId:h.sessionId,currentAgent:r.agent,openReceipt:h.openReceipt,setInboxOpen:value=>inboxStates.push(value)};
 const openInboxReceipt=new Function(...Object.keys(bindings),functions(['openInboxReceipt'])+';return openInboxReceipt')(...Object.values(bindings));
 const args={visibleInbox:{items:[{session:r,receipt:entry,current:true}]},titleFor:()=>r.summary.title,SessionInbox:()=>{},openInboxReceipt,isMainWindow:true};
 const widget=()=>new Function('require','exports',...Object.keys(args),code+';return widget')(require,{},...Object.values(args));
 widget().props.onOpen(r,entry,true);await tick();
 assert.deepEqual(h.calls.at(-1).args,{sessionId:'s-one',receipt:entry.id,revision:entry.revision,onlyCurrent:true});
 assert.deepEqual(inboxStates,[false]);
 widget().props.onReviewChanges(r,{...entry,kind:'response_finished'},false);await tick();
 assert.deepEqual(h.tools.inboxReview,{sessionId:'s-one',receiptId:entry.id,version:1});
 assert.equal(h.calls.filter(c=>c.command==='read_agent_receipt').length,1);
 args.isMainWindow=false;
 assert.equal(widget().props.onReviewChanges,undefined);
});

test('historical approval opens and acknowledges its own receipt without changing a newer same-turn approval',async()=>{
 const r=record(),old=receipt(),latest={...old,id:'generation:turn:PermissionRequest:2',revision:4,read:true};
 r.agent.inbox=[old,latest];r.agent.revision=4;
 for(const ownerCurrent of [false,undefined,true]){
  const h=harness({invoke:async command=>command==='get_session'?r:undefined});
  await h.openReceipt(r,old,undefined,ownerCurrent);
  assert.equal(h.sessionId.current,'s-one');
  const reads=h.calls.filter(call=>call.command==='read_agent_receipt');
  assert.deepEqual(reads,ownerCurrent===false?[{command:'read_agent_receipt',args:{sessionId:'s-one',receipt:old.id,revision:old.revision}}]:[]);
 }
});

test('F5 fresh reply from before terminal end cannot acknowledge the ended attachment',async()=>{
 const gate=deferred();let n=0;const h=harness({invoke:async command=>command==='claim_terminal_view'?1:command==='get_session'?(++n===2?gate.promise:record()):undefined});const r=record();const running=h.openReceipt(r,receipt(),r.agent);await tick();h.view.live=false;h.view.status='stopped';gate.resolve(record());await running;assert.equal(h.calls.filter(c=>c.command==='read_agent_receipt').length,0);
});

test('F5 receipt refresh supersedes pending ordinary page without clearing newer unread state',async()=>{
 const pages=[],applied=[],loading=[],errors=[];const bindings={terminalMounted:{current:true},sessionId:{current:null},selectionVersion:{current:0},setSession(){},isMainWindow:true,desktopWindow:{slot:"main",epoch:1,main_epoch:1,restore_blocked:false,requested_session:null,owned_ids:[]},windowPreferenceKey:name=>windowContext.windowPreferenceKey("main",name),...layoutOperations,terminalPaneId,terminalPaneIndex,ownerConnectionAvailable:{current:{available:true,version:1}},terminalViews:{current:{get:()=>undefined}},historyRefreshVersion:{current:0},historyWindow:{current:{key:"",pages:1}},readHistoryWindow,historyContext:{current:{query:'',status:'all',titles:{},projects:[]}},historyRequest:()=>({}),invoke:c=>c==='history_overview'?Promise.resolve({}):new Promise(resolve=>pages.push(resolve)),setHistoryLoading:v=>loading.push(v),setHistory:v=>applied.push(v),setHistoryCursor:()=>{},setHistoryOverview:()=>{},refreshInbox:()=>{},refreshPendingNotifications:()=>{},selectedRecord:{current:null},setSelectedAgent:()=>{},setError:e=>errors.push(e),clearDeletedSessionNames:()=>{},deletionReceiptKey:{current:''}};
 const refresh=new Function(...Object.keys(bindings),functions(['refreshHistory','refreshSelectedAgent'])+';return refreshHistory')(...Object.values(bindings));const old=refresh(),current=refresh(()=>true);pages[1]({items:['current'],next_cursor:null});await current;pages[0]({items:['old'],next_cursor:null});await old;assert.deepEqual(applied,[['current']]);assert.equal(loading.at(-1),false);assert.deepEqual(errors,[]);
});

function supersede(h,transition){if(transition==='away-back'){h.layoutRestore.current.version+=2;h.detailVersion.current+=2;}else if(transition==='new-receipt')h.attentionOperation.current++;else if(transition==='owner-error'){h.ownerConnectionAvailable.current.version++;h.ownerConnectionAvailable.current.available=false;}else if(transition==='unmount')h.terminalMounted.current=false;}
for(const transition of ['away-back','new-receipt'])for(const settle of ['resolve','reject'])test('F5 R1 actual openHistory old frame '+settle+' after '+transition+' has no inner effects',async()=>{
 const gate=deferred();const h=harness({realAttach:true,attach:deferred(),invoke:async command=>command==='claim_terminal_view'?1:command==='get_session'?record():command==='read_terminal_frame'?gate.promise:undefined});const r=record();const running=h.openReceipt(r,receipt(),r.agent);await tick();const before={cursor:h.view.cursor,availability:h.view.availability,status:h.view.status};supersede(h,transition);gate[settle](settle==='resolve'?null:Error('old frame failure'));await running;assert.deepEqual(h.errors,[]);assert.deepEqual(h.writes,[]);assert.deepEqual({cursor:h.view.cursor,availability:h.view.availability,status:h.view.status},before);assert.equal(h.view.attaching,false);assert.equal(h.calls.filter(c=>c.command==='read_agent_receipt').length,0);
});
for(const transition of ['away-back','new-receipt'])for(const settle of ['resolve','reject'])test('F5 R1 actual openHistory old raw snapshot '+settle+' after '+transition+' has no inner effects',async()=>{
 const gate=deferred();const h=harness({realAttach:true,realRaw:true,attach:deferred(),invoke:async command=>command==='claim_terminal_view'?1:command==='get_session'?record():command==='read_terminal_frame'?null:command==='read_session_snapshot'?gate.promise:undefined});const r=record();const running=h.openReceipt(r,receipt(),r.agent);await tick();const before=h.writes.length;supersede(h,transition);gate[settle](settle==='resolve'?{data:'old',offset:0,end_offset:3,status:'stopped'}:Error('old snapshot'));await tick();const parserCount=h.parserCallbacks.length;h.parserCallbacks.forEach(done=>done());await running;assert.deepEqual(h.errors,[]);assert.equal(h.writes.length,before);assert.equal(parserCount,0);assert.equal(h.view.cursor,null);assert.equal(h.view.attaching,false);
});
for(const transition of ['away-back','new-receipt','owner-error','unmount'])test('F5 R1 actual raw parser callback after '+transition+' never revives old readiness or focus',async()=>{
 const h=harness({realAttach:true,realRaw:true,attach:deferred(),invoke:async command=>command==='claim_terminal_view'?1:command==='get_session'?record():command==='read_terminal_frame'?null:command==='read_session_snapshot'?{data:'raw',offset:0,end_offset:3,status:'running'}:undefined});const r=record();const running=h.openReceipt(r,receipt(),r.agent);await tick();assert.equal(h.parserCallbacks.length,1);const before=h.writes.length;supersede(h,transition);h.parserCallbacks[0]();await running;assert.equal(h.view.ready,false);assert.equal(h.writes.length,before);assert.deepEqual(h.errors,[]);assert.equal(h.calls.filter(c=>c.command==='read_agent_receipt').length,0);assert.equal(h.view.attaching,false);assert.equal(h.view.parsing,null);
});
test('F5 R1 current raw parser completes attachment and permits exact current receipt once',async()=>{
 const h=harness({realAttach:true,realRaw:true,attach:deferred(),invoke:async command=>command==='claim_terminal_view'?1:command==='get_session'?record():command==='read_terminal_frame'?null:command==='read_session_snapshot'?{data:'raw',offset:0,end_offset:3,status:'running'}:undefined});const r=record();const running=h.openReceipt(r,receipt(),r.agent);await tick();h.parserCallbacks[0]();await running;assert.equal(h.view.ready,true);assert.equal(h.view.attaching,false);assert.equal(h.calls.filter(c=>c.command==='read_agent_receipt').length,1);
});

test('F5 R1 scoped replacement serializes old raw parser then recovers the latest same-ID attachment',async()=>{
 const h=harness({realAttach:true,realRaw:true,attach:deferred(),invoke:async command=>command==='claim_terminal_view'?1:command==='get_session'?record():command==='read_terminal_frame'?null:command==='read_session_snapshot'?{data:'raw',offset:0,end_offset:3,status:'running'}:undefined});const r=record();const old=h.openReceipt(r,receipt(),r.agent);await tick();assert.equal(h.parserCallbacks.length,1);
 const latest=h.openReceipt(r,receipt(),r.agent);await tick();assert.equal(h.parserCallbacks.length,1,'new replay waits for the old parser');h.parserCallbacks[0]();await old;await tick();assert.equal(h.view.ready,false,'old scoped parser cannot publish readiness');assert.equal(h.view.attaching,true,'old finally must not clear replacement attachment');assert.equal(h.parserCallbacks.length,2);h.parserCallbacks[1]();await latest;assert.equal(h.view.ready,true);assert.equal(h.view.attaching,false);assert.equal(h.calls.filter(c=>c.command==='read_agent_receipt').length,1);assert.deepEqual(h.errors,[]);
});

test('F5 R1 actual nested focus cancellation freezes scope after setup and does not invalidate its own attachment',async()=>{
 const h=harness({realAttach:true,realRaw:true,realFocus:true,attach:deferred(),invoke:async command=>command==='claim_terminal_view'?1:command==='get_session'?record():command==='read_terminal_frame'?null:command==='read_session_snapshot'?{data:'raw',offset:0,end_offset:3,status:'running'}:undefined});const r=record();const running=h.openReceipt(r,receipt(),r.agent);await tick();assert.ok(h.layoutRestore.current.version>=3);assert.equal(h.parserCallbacks.length,1);h.parserCallbacks[0]();await running;assert.equal(h.calls.filter(c=>c.command==='read_agent_receipt').length,1);assert.equal(h.view.ready,true);assert.deepEqual(h.errors,[]);
});

for(const historical of [false,true])test('P1 Inbox navigation opens Terminal from Conversation historical='+historical,async()=>{const h=harness({conversation:true}),r=record();await h.openReceipt(r,receipt(),historical?{...r.agent,phase:'working'}:r.agent);assert.equal(h.conversationOpenRef.current,false);assert.equal(h.sessionId.current,'s-one');const reads=h.calls.filter(c=>c.command==='read_agent_receipt');assert.equal(reads.length,1);assert.equal(reads[0].args.onlyCurrent,historical?undefined:true);});

for(const transition of ['selection','owner'])test('P1 obsolete Inbox navigation preserves the newer Conversation view '+transition,async()=>{const wait=deferred();let reads=0;const h=harness({conversation:true,invoke:async command=>command==='get_session'?(++reads===2?wait.promise:record()):undefined}),r=record();const opening=h.openReceipt(r,receipt(),r.agent);await tick();if(transition==='selection')h.detailVersion.current++;else h.ownerConnectionAvailable.current.version++;wait.resolve(record());await opening;assert.equal(h.conversationOpenRef.current,true);assert.equal(h.calls.some(c=>c.command==='read_agent_receipt'),false);});
