// Author: Jeff.Liu.
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import ts from 'typescript';

const read=name=>readFileSync(new URL(`../src/${name}`,import.meta.url),'utf8');

test('task monitor has a sidebar entry with counts and elapsed time in each running card',()=>{
 const app=read('App.tsx'),layout=read('TerminalLayout.tsx');
 assert.match(app,/className="[^"]*sidebar-monitor[^"]*"/);
 assert.match(app,/historyOverview\.approval_sessions/);
 assert.match(layout,/<TaskMonitorElapsed startedAt=/);
});

test('sidebar labels CLI identity independently of the task title, phase and unread count',()=>{
 const app=read('App.tsx');
 const row=app.slice(app.indexOf('const renderSession=(record:HistoryItem)'),app.indexOf('className="project-group"'));
 assert.match(row,/<SessionCliIcon adapter=\{record\.summary\.adapter\}/);
 assert.match(row,/session-dot status-/);
 assert.match(row,/session-unread/);
 const source=read('SessionCliIcon.tsx').replace(/^import .*\n/gm,'').replace(/^export /gm,'');
 const code=ts.transpileModule(source,{compilerOptions:{jsx:ts.JsxEmit.React,target:ts.ScriptTarget.ESNext}}).outputText;
 const React={createElement:(tag,props,...children)=>({tag,props,children})};
 const names=['Terminal','antigravity','claude','codexDark','codexLight','gemini','openCodeDark','openCodeLight','pi','omp','dsh'];
 const {SessionCliIcon:icon,sessionCliName}=new Function('React','t',...names,`${code}; return {SessionCliIcon,sessionCliName};`)(React,key=>key,...names);
 const labels={agy:'Google Antigravity',codex:'Codex',claude:'Claude Code',gemini:'Gemini CLI',opencode:'OpenCode',pi:'Pi',omp:'OMP',dsh:'DeepSeek Harness (dsh)'};
 for(const [adapter,label] of Object.entries(labels)){
  const rendered=icon({adapter});
  assert.equal(sessionCliName(adapter),label);
  assert.equal(rendered.props['aria-label'],label);
  assert.equal(rendered.props.title,label);
  assert.match(JSON.stringify(rendered),/"tag":"img"/);
  assert.match(JSON.stringify(icon({adapter,decorative:true})),/"tag":"img"/);
  if(adapter==='agy')assert.match(JSON.stringify(rendered),/"src":"antigravity"/);
  if(adapter==='omp')assert.match(JSON.stringify(rendered),/cli-mark-on-dark/);
 }
 for(const adapter of [null,'shell','custom','constructor','unknown'])assert.equal(icon({adapter}).props['aria-label'],'Terminal');
});

test('task monitor orders live sessions by active pane and project, and fits up to nine distinct IDs',async()=>{
 const {taskMonitorSessions,taskMonitorLayout,terminalLayoutRoot,terminalMembers,terminalNodeMinimum}=await import('../src/terminal-layout.ts');
 const row=(id,cwd='/other',status='running')=>({summary:{session_id:id,cwd},status});
 const records=[row('ended','/work','succeeded'),row('other'),row('focused'),row('project','/work/','starting'),row('other'),
  ...Array.from({length:8},(_,i)=>row(`more-${i}`))];
 const ids=taskMonitorSessions(records,'focused','/work');
 assert.deepEqual(ids.slice(0,3),['focused','project','other']);
 assert.equal(ids.length,11);
 const large=taskMonitorLayout(ids,{width:1000,height:660},7);
 assert.equal(large.panes.length,9);
 assert.deepEqual(terminalMembers(large),ids.slice(0,9));
 assert.equal(large.revision,8);
 const minimum=terminalNodeMinimum(terminalLayoutRoot(large));
 assert.ok(minimum.width<=1000&&minimum.height<=660);
 const small=taskMonitorLayout(ids,{width:700,height:520},7);
 assert.deepEqual(small.panes,ids.slice(0,4));
 assert.deepEqual(taskMonitorLayout(['one'],{width:1000,height:660},7).panes,['one',null,null,null]);
});

test('task monitor expands and contracts only across capacity boundaries and keeps its focused task',async()=>{
 const {resizeTaskMonitorLayout,taskMonitorLayout}=await import('../src/terminal-layout.ts');
 const all=Array.from({length:10},(_,i)=>`task-${i}`),small={width:576,height:670},large={width:1272,height:840};
 const compact=taskMonitorLayout(all,small,1);
 assert.equal(resizeTaskMonitorLayout(compact,all,small,4),compact);
 const expanded=resizeTaskMonitorLayout({...compact,focused:2},all,large,4);
 assert.deepEqual(expanded.panes,all.slice(0,9));
 assert.equal(expanded.panes[expanded.focused],all[2]);
 const contracted=resizeTaskMonitorLayout({...expanded,focused:8},all,small,9);
 assert.equal(contracted.panes.length,4);
 assert.equal(contracted.panes[contracted.focused],all[8]);
 assert.equal(new Set(contracted.panes).size,4);
 assert.doesNotMatch(read('App.tsx'),/!session&&!taskMonitor\.current&&<button[^>]*taskMonitorPending/);
});

function appCallbacks(names,bindings){
 const file=ts.createSourceFile('App.tsx',read('App.tsx'),ts.ScriptTarget.ESNext,true,ts.ScriptKind.TSX);
 const functions=new Map();
 function visit(node){
  if(ts.isFunctionDeclaration(node)&&node.name)functions.set(node.name.text,node.getText(file));
  ts.forEachChild(node,visit);
 }
 visit(file);
 const source=names.map(name=>{assert.ok(functions.has(name),name);return functions.get(name);}).join('\n');
 const code=ts.transpileModule(source,{compilerOptions:{target:ts.ScriptTarget.ESNext}}).outputText;
 return new Function(...Object.keys(bindings),`${code};return {${names.join(',')}};`)(...Object.values(bindings));
}

test('opening and closing the monitor only reads existing sessions and restores the exact split with its focus',async()=>{
 const layout=await import('../src/terminal-layout.ts');
 const original=layout.changeTerminalLayout({mode:'horizontal',panes:['left','right'],focused:1,revision:3},'horizontal');
 const ref=current=>({current});
 const records=Array.from({length:10},(_,i)=>({status:'running',summary:{session_id:`t${i}`,cwd:'/work'}}));
 const watched=ref(null),surface=ref(original),calls=[],attachments=[],errors=[],events=[];
 const selection=ref('right'),conversation=ref(false),zoom=ref('p-1'),project=ref('/work');
 const map=new Map(records.map(row=>[row.summary.session_id,row]));
 const bindings={...layout,taskMonitor:watched,taskMonitorPending:false,creatingSession:ref(false),layoutRestore:ref({pending:false}),
  ownerConnectionAvailable:ref({available:true,version:7}),taskMonitorRequest:ref(0),terminalLayoutRef:surface,
  terminalMounted:ref(true),sessionId:selection,activeProject:'/work',terminalArea:ref({getBoundingClientRect:()=>({width:1000,height:700})}),
  conversationOpenRef:conversation,zoomedPaneIdRef:zoom,detailVersion:ref(3),terminalStatuses:new Set(['succeeded']),
  setTaskMonitorPending(){},readHistoryWindow:async(read)=>read(null),historyRequest:(_q,status)=>({status}),
  async invoke(name,args){calls.push([name,args]);if(name==='list_session_summaries')return {items:records};return map.get(args.sessionId);},
  async openHistory(record,first,pane,restore,current,...rest){assert.equal(first,false);assert.equal(restore,undefined);assert.equal(current(),true);
   attachments.push([record.summary.session_id,pane,rest.at(-1),current]);},
  terminalViews:ref({get(){},preserveLayout(ids){events.push(ids);}}),setTerminalLayout(){},showTerminalLayout(){},
  cancelLayoutRestore(){},cancelTerminalLayoutFit(){},requestTerminalLayoutFit(){},setRecoveryRevision(){},
  setTerminalPaneZoom(pane){zoom.current=pane;},showConversation(open){conversation.current=open;},setActiveProject(path){project.current=path;},
  focusTerminalPane(index){surface.current={...surface.current,focused:index};selection.current=surface.current.panes[index];if(map.has(selection.current))project.current='/task-project';},
  setError(reason){if(reason)errors.push(reason);},t:key=>key,openSession(){assert.fail('monitor must attach the existing session directly');}};
 const {startTaskMonitor,stopTaskMonitor,openSidebarSession}=appCallbacks(['startTaskMonitor','stopTaskMonitor','openSidebarSession','attachTaskMonitorPane'],bindings);
 await startTaskMonitor();
 assert.deepEqual(calls[0],['list_session_summaries',{request:{status:'active'}}]);
 assert.equal(attachments.length,9);
 assert.ok(attachments.every(([,pane,attachOnly],i)=>pane===`p-${i}`&&attachOnly));
 assert.equal(watched.current.ids.length,10);
 assert.equal(zoom.current,null);
 openSidebarSession('t5');
 openSidebarSession('t9');
 await new Promise(setImmediate);
 assert.equal(surface.current.panes[5],'t9');
 assert.ok(!surface.current.panes.includes('t5'));
 assert.ok(calls.every(([name])=>name==='list_session_summaries'||name==='get_session'));
 assert.equal(project.current,'/task-project');
 stopTaskMonitor();
 assert.deepEqual(surface.current.root,original.root);
 assert.equal(surface.current.focused,original.focused);
 assert.equal(zoom.current,'p-1');
 assert.equal(project.current,'/work','restore project even when the original view cannot report its directory');
 assert.deepEqual(events,[['left','right'],[]]);
 assert.ok(attachments.every(([, , ,current])=>!current()));
 assert.deepEqual(errors,[]);
});

test('the original layout cannot lose an ended renderer when monitoring reaches capacity',async()=>{
 const {TerminalViews}=await import('../src/terminal-views.ts');
 const views=new TerminalViews(2),disposed=[];
 const view=id=>()=>({dispose:()=>disposed.push(id)});
 views.open('original',false,view('original'));
 views.open('running',true,view('running'));
 views.preserveLayout(['original']);
 views.setProtected(['running']);
 assert.equal(views.canOpen,false);
 assert.throws(()=>views.open('new',true,view('new')),/Terminal limit reached/);
 assert.deepEqual(disposed,[]);
 views.preserveLayout([]);
 views.open('new',true,view('new'));
 assert.deepEqual(disposed,['original']);
});

test('conversation cells read only the last assistant reply and approval of the claimed session',async()=>{
 const {readTaskMonitorConversation}=await import('../src/managed-conversation.ts');
 const target={sessionId:'s-owned',desktopGeneration:11};
 const launch={adapter:'dsh',mode:'interactive',extra_args:'--yam-chat'};
 const record={summary:{session_id:'s-owned',launch},status:'running',agent:{generation:'run',agent_session_id:'native',integration:'connected',phase:'needs_permission'}};
 const reply={nativeId:'native',requestId:null,ready:false,receipt:'none',messages:[{id:'one',role:'assistant',text:'first'},
  {id:'two',role:'assistant',text:'latest'},{id:'three',role:'user',text:'draft'}],approval:{id:'approval',title:'Tool',detail:'target',choices:[{value:'reject',label:'Reject'}]}};
 const calls=[];
 let current=true;
 const invoke=async(name,args)=>{calls.push([name,args]);return name==='get_session'?record:reply;};
 assert.deepEqual(await readTaskMonitorConversation(target,invoke,()=>current),{text:'latest',approval:true});
 assert.deepEqual(calls,[['get_session',{sessionId:'s-owned'}],['managed_conversation_control',{sessionId:'s-owned',generation:'run',desktopGeneration:11,
  request:{action:'conversation-state',data:{nativeId:'native',requestId:null}}}]]);
 assert.equal(await readTaskMonitorConversation(target,async name=>name==='get_session'?record:{...reply,nativeId:'foreign'},()=>true),null);
 assert.equal(await readTaskMonitorConversation(target,async name=>{assert.equal(name,'get_session');current=false;return record;},()=>current),null);
 assert.equal(await readTaskMonitorConversation(target,async name=>{assert.equal(name,'get_session');return {...record,status:'succeeded'};},()=>true),null);
 current=true;
 assert.equal(await readTaskMonitorConversation(target,async name=>{
  if(name==='get_session')return record;
  current=false;
  return reply;
 },()=>current),null);
});

test('a monitor card opens its own session and leaves the monitor without starting a task',async()=>{
 const taskMonitor={current:{}},terminalLayoutRef={current:{panes:['watched','next']}},events=[];
 const {openTaskMonitorSession}=appCallbacks(['openTaskMonitorSession'],{
  taskMonitor,terminalLayoutRef,
  stopTaskMonitor(){events.push('exit');taskMonitor.current=null;},
  async openSession(id){events.push(id);}
 });
 assert.match(read('TerminalLayout.tsx'),/title=\{t\("Open session"\)\}[^\n]+monitor\?\.open\(id\)/);
 await openTaskMonitorSession('unknown');
 await openTaskMonitorSession('next');
 await openTaskMonitorSession('watched');
 assert.deepEqual(events,['exit','next']);
});
