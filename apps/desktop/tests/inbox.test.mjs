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

test('bulk read submits the displayed snapshot once and refreshes from the owner',async()=>{
 const pending=deferred(),calls=[],updates=[],refreshes=[];
 const inboxPageRef={current:page('owner:4',101,['only loaded row'])};
 const mark=actual('markAllReceiptsRead',{
  inboxPageRef,inboxBulkBusy:{current:false},terminalMounted:{current:true},ownerConnectionAvailable:{current:{available:true,version:1}},
  invoke:(name,args)=>{calls.push([name,args]);return pending.promise;},
  setInboxBulkPending:value=>updates.push(value),refreshHistory:current=>refreshes.push(current()),setError:assert.fail,
 });
 const running=mark();
 inboxPageRef.current=page('owner:5',102,['new arrival']);
 await mark();
 pending.resolve(101);
 await running;
 assert.deepEqual(calls,[['read_all_agent_receipts',{snapshot:'owner:4'}]]);
 assert.deepEqual(refreshes,[true]);
 assert.deepEqual(updates,[true,false]);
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
