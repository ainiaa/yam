// Author: Jeff.Liu.
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {test} from 'node:test';
import ts from 'typescript';
import * as history from '../src/history.ts';

const source=ts.createSourceFile('App.tsx',readFileSync(new URL('../src/App.tsx',import.meta.url),'utf8'),ts.ScriptTarget.Latest,true,ts.ScriptKind.TSX);
test('sidebar Enter opens only a result for the displayed query and respects monitor selection',()=>{
 const app=source.statements.find(node=>ts.isFunctionDeclaration(node)&&node.name?.text==='App');
 const handler=app.body.statements.find(node=>ts.isFunctionDeclaration(node)&&node.name?.text==='handleHistorySearchKey');
 assert.ok(handler);
 const code=ts.transpileModule(handler.getText(source),{compilerOptions:{target:ts.ScriptTarget.ESNext}}).outputText;
 const opened=[],projects=[{sessions:[{summary:{session_id:'current'}}]}];
 for(const [current,rows,composing] of [[false,projects,false],[true,[],false],[true,projects,true],[true,projects,false]]){
  const key=new Function('historyResultsCurrent','visibleProjects','openSidebarSession',code+';return handleHistorySearchKey;')(current,rows,id=>opened.push(id));
  key({key:'Enter',nativeEvent:{isComposing:composing},preventDefault(){}});
 }
 assert.deepEqual(opened,['current']);
 const appText=app.getText(source);
 const projectList=appText.slice(appText.indexOf('<nav className="project-list"'),appText.indexOf('<div className="sidebar-footer"'));
 assert.match(projectList,/historyCursor[\s\S]*Load more sessions/);
});

function fixture({loadingMore=false,expired=false,replayExpiry=false}={}) {
 const query={query:'',status:'all',titles:{},projects:[]};
 const request=history.historyRequest('', 'all', {}, []);
 const initial=Array.from({length:200},(_,id)=>({summary:{session_id:String(id)}}));
 const calls=[],errors=[];
 const window={key:JSON.stringify(request),pages:2,loadingMore,queued:false,refreshing:false};
 const cursor={revision:'old',offset:200,context:'fixture'};
 let records=initial;
 let replays=0;
 const bindings={...history,historyWindow:{current:window},historyContext:{current:query},historyRefreshVersion:{current:1},historyLoading:false,historyCursor:cursor,
  terminalMounted:{current:true},ownerConnectionAvailable:{current:{available:true}},isMainWindow:false,setHistoryLoading(){},setHistoryCursor(){},setHistoryOverview(){},
  setHistory(value){records=typeof value==='function'?value(records):value;},setError(error){errors.push(error);},refreshInbox(){},refreshPendingNotifications(){},refreshSelectedAgent(){},
  invoke:async (command,{request}={})=>{calls.push([command,request?.cursor?.offset??0]);if(command==='history_overview')return {};
   if(expired&&request.cursor?.revision==='old')throw Error('History cursor expired');
   const offset=request.cursor?.offset??0;
   if(replayExpiry){
    if(offset===0)replays++;
    if(offset===100&&(replays===1||replayExpiry==='always'))throw Error('History cursor expired');
   }
   return {revision:'new',items:Array.from({length:100},(_,i)=>({summary:{session_id:String(offset+i)}})),next_cursor:{revision:'new',offset:offset+100,context:'fixture'}};
  }};
 const names=['refreshHistory','loadMoreHistory','scheduleHistoryRefresh'],declarations=[];
 function visit(node){if(ts.isFunctionDeclaration(node)&&names.includes(node.name?.text))declarations.push(node.getText(source));ts.forEachChild(node,visit);}
 visit(source);
 const code=ts.transpileModule(declarations.join('\n'),{compilerOptions:{target:ts.ScriptTarget.ESNext}}).outputText;
 const actions=new Function(...Object.keys(bindings),code+';return {refreshHistory,loadMoreHistory,scheduleHistoryRefresh:typeof scheduleHistoryRefresh===\'function\'?scheduleHistoryRefresh:undefined}')(...Object.values(bindings));
 return {...actions,window,query,calls,errors,records:()=>records};
}

test('a refresh retains two loaded pages and a new filter starts at page one',async()=>{
 const f=fixture();
 await f.refreshHistory();
 assert.equal(f.records().length,200);
 assert.deepEqual(f.calls.filter(([name])=>name==='list_session_summaries').map(([,offset])=>offset),[0,100]);
 f.query.status='running';
 await f.refreshHistory();
 assert.equal(f.records().length,100);
 assert.deepEqual(f.errors,[]);
});

test('an expired cursor reopens the same window and loads the requested next page',async()=>{
 const f=fixture({expired:true});
 await f.loadMoreHistory();
 assert.equal(f.records().length,300);
 assert.equal(f.window.pages,3);
 assert.deepEqual(f.errors,[]);
});

test('a revision change between replay pages retries the window once',async()=>{
 for(const paging of [false,true]){
  const f=fixture({expired:paging,replayExpiry:true});
  await (paging?f.loadMoreHistory():f.refreshHistory());
  const offsets=f.calls.filter(([name])=>name==='list_session_summaries').map(([,offset])=>offset);
  assert.deepEqual(offsets,paging?[200,0,100,0,100,200]:[0,100,0,100]);
  assert.equal(f.records().length,paging?300:200);
  assert.deepEqual(f.errors,[]);
 }
});

test('repeated expiry retains the visible history and gives a retryable error',async()=>{
 const f=fixture({replayExpiry:'always'}),visible=f.records();
 await f.refreshHistory();
 assert.equal(f.records(),visible);
 assert.deepEqual(f.errors,['History cursor expired']);
 assert.equal(f.calls.filter(([name,offset])=>name==='list_session_summaries'&&offset===0).length,2);
});

test('a burst defers while the user is paging and then refreshes the visible window once',async()=>{
 const f=fixture({loadingMore:true});
 f.scheduleHistoryRefresh();f.scheduleHistoryRefresh();f.scheduleHistoryRefresh();
 assert.deepEqual(f.calls,[]);
 f.window.loadingMore=false;
 f.scheduleHistoryRefresh();
 await new Promise(setImmediate);
 assert.equal(f.calls.filter(([name])=>name==='history_overview').length,1);
 assert.equal(f.records().length,200);
});
