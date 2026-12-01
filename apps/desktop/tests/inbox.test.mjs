// Jeff.Liu. Exercise App inbox queries, bulk operations and window refresh wiring.
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import ts from 'typescript';
import {readHistoryWindow} from '../src/history.ts';

const source=readFileSync(new URL('../src/App.tsx',import.meta.url),'utf8');
const ast=ts.createSourceFile('App.tsx',source,ts.ScriptTarget.Latest,true,ts.ScriptKind.TSX);
function actual(name,bindings){
 let fn;
 function visit(node){if(ts.isFunctionDeclaration(node)&&node.name?.text===name)fn=node.getText(ast);ts.forEachChild(node,visit);}
 visit(ast);assert.ok(fn);
 const compiled=ts.transpileModule(fn,{compilerOptions:{target:ts.ScriptTarget.ESNext}}).outputText;
 return new Function(...Object.keys(bindings),compiled+';return '+name)(...Object.values(bindings));
}
const page=(revision,unread_total,items,next_cursor=null)=>({revision,unread_total,items,next_cursor});
const deferred=()=>{let resolve;const promise=new Promise(done=>{resolve=done;});return {promise,resolve};};

test('filter requests go to the owner, and pagination refresh preserves the loaded extent',async()=>{
 const cursor={revision:'owner:4',offset:100,context:'filter'};
 const query={key:'project',request:{inbox_filter:{project:'/repo'}}};
 const writes=[],calls=[];
 const refresh=actual('refreshInbox',{
  inboxQueryRef:{current:query},inboxPageRef:{current:null},inboxVersion:{current:0},inboxLoading:{current:false},
  ownerConnectionAvailable:{current:{available:true,version:1}},terminalMounted:{current:true},readHistoryWindow,
  invoke:async(command,{request})=>{calls.push([command,request]);return request.cursor?page('owner:4',101,['older']):page('owner:4',101,['latest'],cursor);},
  setInboxPage:value=>writes.push(value),setError:assert.fail,
 });
 await refresh();
 await refresh(true);
 await refresh();
 assert.deepEqual(calls.map(([,request])=>request.cursor),[null,cursor,null,cursor]);
 assert.ok(calls.every(([command,request])=>command==='list_unread_receipts'&&request.inbox_filter.project==='/repo'));
 assert.deepEqual(writes.at(-1).items,['latest','older']);
 assert.equal(writes.at(-1).unread_total,101);
});

test('bulk read shows pending immediately and refreshes only the inbox after the owner commits',async()=>{
 const pending=deferred(),inboxRefresh=deferred(),calls=[],updates=[];
 const inboxPageRef={current:page('owner:4',101,['only loaded row'])};
 const mark=actual('markAllReceiptsRead',{
  inboxPageRef,inboxBulkBusy:{current:false},terminalMounted:{current:true},ownerConnectionAvailable:{current:{available:true,version:1}},
  invoke:(name,args)=>{calls.push([name,args]);return pending.promise;},
  setInboxBulkPending:value=>updates.push(value),
  refreshHistory:()=>assert.fail('bulk read should not wait for session history'),
  refreshInbox:(more,current)=>{calls.push(['inbox refresh',more,current()]);return inboxRefresh.promise;},
  setError:assert.fail,
 });
 const running=mark();
 assert.deepEqual(updates,[true]);
 inboxPageRef.current=page('owner:5',102,['new arrival']);
 await mark();
 pending.resolve(101);
 await new Promise(setImmediate);
 assert.deepEqual(calls,[['read_all_agent_receipts',{snapshot:'owner:4'}],['inbox refresh',false,true]]);
 assert.deepEqual(updates,[true]);
 inboxRefresh.resolve();
 await running;
 assert.deepEqual(updates,[true,false]);
});

test('an unsuccessful bulk read releases pending state without refreshing the inbox',async()=>{
 const updates=[],errors=[];
 const mark=actual('markAllReceiptsRead',{
  inboxPageRef:{current:page('owner:4',101,[])},inboxBulkBusy:{current:false},
  terminalMounted:{current:true},ownerConnectionAvailable:{current:{available:true,version:1}},
  invoke:async()=>{throw Error('save failed');},
  setInboxBulkPending:value=>updates.push(value),refreshInbox:assert.fail,refreshHistory:assert.fail,
  setError:value=>errors.push(value),
 });
 await mark();
 assert.deepEqual(updates,[true,false]);
 assert.match(errors[0],/save failed/);
});

test('bulk read keeps paint available and exposes a progress indicator',()=>{
 const native=readFileSync(new URL('../src-tauri/src/lib.rs',import.meta.url),'utf8');
 assert.match(native,/#\[tauri::command\(async\)\]\s+fn read_all_agent_receipts/);
 assert.match(native,/#\[tauri::command\(async\)\]\s+fn list_unread_receipts/);
 const header=source.slice(source.indexOf('className="workspace-inbox-actions"'),source.indexOf('className="workspace-inbox-filters"'));
 assert.match(header,/aria-busy=\{inboxBulkPending\}/);
 assert.match(header,/inboxBulkPending&&<LoaderCircle/);
 assert.match(header,/role="status"/);
});

test('a different window refreshes receipt mutations through the owner event',()=>{
 assert.match(source,/\["inbox-updated", \(\) => scheduleHistoryRefresh\(\)\]/);
 const native=readFileSync(new URL('../src-tauri/src/lib.rs',import.meta.url),'utf8');
 assert.match(native,/relay\.push\("inbox-updated", "\{\}"\.into\(\)\)/);
});

test('the sidebar entry stays present at zero and the full list belongs to the main workspace',()=>{
 const opening=source.indexOf('ref={inboxEntry}');
 const main=source.indexOf('<main className="main-panel">');
 const panel=source.indexOf('<section id="workspace-inbox"');
 assert.ok(opening>source.indexOf('<aside')&&opening<main);
 assert.match(source.slice(opening,main),/\{unreadTotal>0&&<span/);
 assert.ok(panel>main&&panel<source.indexOf('</main>',main));
 assert.match(source.slice(panel,source.indexOf('</main>',main)),/onClick=\{\(\)=>void markAllReceiptsRead\(\)\}/);
});
