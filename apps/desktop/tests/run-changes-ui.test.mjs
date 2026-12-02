// Author: Jeff.Liu. Execute baseline UI without a browser or desktop process.
import test from 'node:test';import assert from 'node:assert/strict';import {readFileSync} from 'node:fs';import ts from 'typescript';
import {RunChangesController} from '../src/run-changes.ts';
function fixture(){
 const raw=readFileSync(new URL('../src/RunChanges.tsx',import.meta.url),'utf8'),source=ts.createSourceFile('RunChanges.tsx',raw,ts.ScriptTarget.Latest,true,ts.ScriptKind.TSX);
 const body=source.statements.filter(n=>!ts.isImportDeclaration(n)).map(n=>n.getText(source).replace(/^export /,'')).join('\n');
 const slots=[],effects=[];let at=0,queue=[],tree;const calls=[];
 const React={createElement:(type,props,...children)=>({type,props:{...props,children:children.flat(Infinity)}})};
 const useRef=value=>{const i=at++;return slots[i]??(slots[i]={current:value});};
 const useState=value=>{const i=at++;if(!(i in slots))slots[i]=value;return[slots[i],v=>slots[i]=typeof v==='function'?v(slots[i]):v];};
 const useEffect=(fn,deps)=>{const i=at++;if(!effects[i]||deps.some((v,k)=>v!==effects[i].deps[k]))queue.push(()=>{effects[i]?.cleanup?.();effects[i]={deps,cleanup:fn()};});};
 const component=new Function('React','useRef','useState','useEffect','RunChangesController','nativeInvoke','GitPatchView','t',ts.transpileModule(body,{compilerOptions:{target:ts.ScriptTarget.ESNext,jsx:ts.JsxEmit.React}}).outputText+';return RunChanges;')(React,useRef,useState,useEffect,RunChangesController,()=>{},()=>null,(v,args)=>v.replace(/\{\{(\w+)\}\}/g,(_,key)=>args?.[key]??''));
 const info={id:'base-one',root:'/repo',captured_at:1,files:1,skipped:0};let current=null;
 const invoke=async(name,args)=>{calls.push([name,args]);if(name==='capture_run_baseline')return current={...info,id:current?'base-two':'base-one'};if(name==='get_run_baseline_info')return current;if(name==='clear_run_baseline'){current=null;return null;}return{baseline:current,rows:[{path:'a.txt',kind:'modified'}],skipped:0,patch:args.path?{path:args.path,text:'@@ -1 +1 @@\n-before\n+after\n'}:null};};
 const props={sessionId:'s-one',root:'/repo',active:true,invoke};
 const nodes=n=>[n,...(n?.props?.children??[]).flatMap(c=>c&&typeof c==='object'?nodes(c):[])];
 const render=(flush=true)=>{at=0;tree=component(props);if(flush){const batch=queue;queue=[];batch.forEach(fn=>fn());}};
 const settle=async()=>{await new Promise(r=>setImmediate(r));render();};
 const button=label=>nodes(tree).find(n=>n.type==='button'&&(n.props['aria-label']===label||n.props.children.filter(v=>typeof v==='string').join('').trim()===label));
 render();return{props,calls,render,settle,button,patchView:()=>nodes(tree).find(n=>typeof n.type==='function'&&n.props.patch),text:()=>JSON.stringify(tree),cleanup:()=>effects.forEach(e=>e?.cleanup?.())};
}
test('recording is explicit and replacing a baseline uses inline confirmation without touching files',async()=>{
 const f=fixture();await f.settle();assert.deepEqual(f.calls.map(([name])=>name),['get_run_baseline_info']);
 f.button('Record baseline').props.onClick();await f.settle();f.button('Compare since baseline').props.onClick();await f.settle();
 assert.match(f.text(),/a.txt/);f.button('Compare a.txt').props.onClick();await f.settle();assert.match(f.text(),/\\n\+after/);
 const before=f.calls.filter(([name])=>name==='capture_run_baseline').length;
 f.button('Replace baseline').props.onClick();f.render();assert.equal(f.calls.filter(([name])=>name==='capture_run_baseline').length,before);
 f.button('Keep baseline').props.onClick();f.render();f.button('Replace baseline').props.onClick();f.render();f.button('Confirm new baseline').props.onClick();await f.settle();
 assert.equal(f.calls.at(-1)[1].expected_id,'base-one');assert.match(f.text(),/human and concurrent edits/);assert.match(f.text(),/Untracked files compare names only/);f.cleanup();
});
test('another selected session cannot display or confirm the previous baseline',async()=>{
 const f=fixture();await f.settle();f.button('Record baseline').props.onClick();await f.settle();f.button('Replace baseline').props.onClick();f.render();
 f.props.sessionId='different';f.render(false);assert.equal(f.button('Confirm new baseline'),undefined);assert.doesNotMatch(f.text(),/base-one/);
 f.props.active=false;f.render();f.props.sessionId=null;f.props.active=true;const before=f.calls.length;f.render();await f.settle();assert.equal(f.calls.length,before);f.cleanup();
});
test('creating, replacing and clearing a baseline fence review before IPC until settlement',async()=>{
 const f=fixture(),events=[],invoke=f.props.invoke;
 f.props.onBaselineMutation=()=>{events.push('start');return()=>events.push('finish');};
 f.props.invoke=async(name,args)=>{
  if(name==='capture_run_baseline'||name==='clear_run_baseline'){
   assert.equal(events.at(-1),'start');
   events.push(name);
  }
  return invoke(name,args);
 };
 f.render();await f.settle();
 f.button('Record baseline').props.onClick();await f.settle();
 f.button('Replace baseline').props.onClick();f.render();
 assert.deepEqual(events,['start','capture_run_baseline','finish']);
 f.button('Confirm new baseline').props.onClick();await f.settle();
 f.button('Clear baseline').props.onClick();await f.settle();
 assert.deepEqual(events,[
  'start','capture_run_baseline','finish',
  'start','capture_run_baseline','finish',
  'start','clear_run_baseline','finish',
 ]);
 f.cleanup();
});
test('baseline IPC commands and UI are reachable through existing project tools',()=>{
 const app=readFileSync(new URL('../src/App.tsx',import.meta.url),'utf8'),native=readFileSync(new URL('../src-tauri/src/lib.rs',import.meta.url),'utf8');assert.match(app,/<RunChanges\s/);
 for(const name of ['get_run_baseline_info','capture_run_baseline','compare_run_baseline','clear_run_baseline'])assert.match(native,new RegExp(`run_changes::${name}`));
});
test('baseline retention is explicit and survives closing the GUI',async()=>{
 const f=fixture();await f.settle();assert.match(f.text(),/saved privately until explicitly cleared/);
 assert.doesNotMatch(f.text(),/kept only while this YAM window is open/);f.cleanup();
});
test('directory aliases are compared by the backend identity check, with clearing still available',async()=>{
 const f=fixture();await f.settle();f.button('Record baseline').props.onClick();await f.settle();
 f.props.root='/another';f.render();await f.settle();
 assert.equal(f.button('Compare since baseline').props.disabled,false);
 f.button('Compare since baseline').props.onClick();await f.settle();assert.equal(f.calls.at(-1)[0],'compare_run_baseline');
 assert.equal(f.button('Clear baseline').props.disabled,false);f.cleanup();
});

test('baseline metadata and clearing do not require an available project directory',()=>{
 const native=readFileSync(new URL('../src-tauri/src/run_changes.rs',import.meta.url),'utf8');
 for(const command of ['get_run_baseline_info','clear_run_baseline']){
  const body=native.split(`pub(crate) async fn ${command}(`)[1].split('\n#[tauri::command')[0];
  assert.doesNotMatch(body,/project_files::session_root\(/);assert.match(body,/project_files::session_directory\(/);
 }
});

test('task changes expose worktree and recorded output alongside the baseline without running commands',async()=>{
 const f=fixture(),navigation=[];
 Object.assign(f.props,{branch:'feature/task',worktree:'/repo',deliveryNotice:'Agent response available. Tests and task acceptance are not verified by YAM.',
  onOpenWorktree:()=>navigation.push('worktree'),onReviewOutput:()=>navigation.push('logs')});
 await f.settle();
 assert.match(f.text(),/feature\/task/);
 assert.match(f.text(),/Tests and task acceptance are not verified/);
 f.button('View worktree').props.onClick();
 f.button('Review recorded output').props.onClick();
 assert.deepEqual(navigation,['worktree','logs']);
 assert.deepEqual(f.calls.map(([name])=>name),['get_run_baseline_info']);
 f.props.sessionId=null;f.render(false);
 assert.doesNotMatch(f.text(),/feature\/task|Review recorded output/);
});

test('owner replacement immediately removes old baseline and ignores a late comparison',async()=>{
 const f=fixture();f.props.owner=1;f.render();await f.settle();
 f.button('Record baseline').props.onClick();await f.settle();
 let oldCompare, newBaseline;
 const invoke=f.props.invoke;
 f.props.invoke=async(name,args)=>{
  if(name==='compare_run_baseline')return new Promise(resolve=>oldCompare=resolve);
  if(name==='get_run_baseline_info'&&f.props.owner===2)return new Promise(resolve=>newBaseline=resolve);
  return invoke(name,args);
 };
 f.render();await f.settle();
 f.button('Compare since baseline').props.onClick();
 assert.equal(typeof oldCompare,'function');
 f.props.owner=2;f.render(false);
 assert.equal(f.button('Replace baseline'),undefined);
 assert.equal(f.button('Compare since baseline').props.disabled,true);
 f.render();await f.settle();
 assert.equal(typeof newBaseline,'function');
 oldCompare({baseline:{id:'base-one',root:'/repo',captured_at:1,files:1,skipped:0},rows:[{path:'stale.txt',kind:'modified'}],skipped:0,patch:null});
 await f.settle();
 assert.doesNotMatch(f.text(),/stale.txt/);
 newBaseline({id:'new-owner',root:'/repo',captured_at:2,files:2,skipped:0});
 await f.settle();
 assert.equal(f.button('Compare since baseline').props.disabled,false);
 f.cleanup();
});

test('the task difference scope follows a successful background reconnect without a gap event',()=>{
 const text=readFileSync(new URL('../src/App.tsx',import.meta.url),'utf8');
 const props=text.match(/<RunChanges[^>]+/s)?.[0];
 assert.match(props,/owner=\{[^}]*ownerConnectionAvailable\.current\.version/);
 assert.match(props,/active=\{[^}]*ownerConnectionAvailable\.current\.available/);
});

test('notification panel preserves one selected receipt and offers only frozen comparison actions',async()=>{
 const f=fixture();await f.settle();f.props.receiptId='g:round-one:TurnComplete';
 const info={id:'base-one',root:'/repo',captured_at:1,files:1,skipped:0};
 f.props.invoke=async(name,args)=>{f.calls.push([name,args]);assert.equal(name,'get_receipt_changes');return {baseline:info,rows:[{path:'a.txt',kind:'modified'}],skipped:0,patch:args.path?{path:args.path,text:'-old\n+frozen\n'}:null};};
 f.render();await f.settle();
 assert.ok(f.button('Compare a.txt'));assert.equal(f.button('Record baseline'),undefined);
 assert.equal(f.button('Replace baseline'),undefined);assert.equal(f.button('Review this file'),undefined);
 f.button('Compare a.txt').props.onClick();await f.settle();assert.match(f.text(),/frozen/);
 assert.equal(f.calls.at(-1)[1].receipt_id,'g:round-one:TurnComplete');
 f.props.receiptId='g:old:TurnComplete';f.props.invoke=async()=>{throw 'round_receipt_unavailable';};
 f.render();await f.settle();assert.match(f.text(),/No frozen changes/);assert.equal(f.button('Compare a.txt'),undefined);
 f.cleanup();
});

test('frozen file and line feedback carry the exact receipt while opening a current file carries no historic line number',async()=>{
 const f=fixture(),reviews=[],opens=[];await f.settle();
 const receipt='g:round-one:TurnComplete',info={id:'base-one',root:'/repo',captured_at:1,files:1,skipped:0};
 const text='@@ -1 +1 @@\n-before\n+after\n';
 Object.assign(f.props,{root:'/logical/alias',receiptId:receipt,onReview:target=>reviews.push(target),onOpenFile:target=>opens.push(target),
  invoke:async(_name,args)=>({baseline:info,rows:[{path:'a.txt',kind:'modified'}],skipped:0,patch:args.path?{path:args.path,text}:null})});
 f.render();await f.settle();
 assert.ok(f.button('Review this file'));f.button('Review this file').props.onClick();
 assert.equal(reviews[0].line,null);assert.equal(reviews[0].reviewPatch.receiptId,receipt);assert.equal(reviews[0].reviewPatch.baselineId,info.id);
 f.button('Compare a.txt').props.onClick();await f.settle();
 assert.equal(f.patchView().props.onEditLine,undefined);f.patchView().props.onReviewLine('old',1);
 assert.deepEqual(reviews[1],{sessionId:'s-one',expectedRoot:info.root,absolutePath:'/logical/alias/a.txt',line:1,side:'old',basis:'round',reviewPatch:{root:'/repo',baselineId:info.id,receiptId:receipt,text}});
 f.button('Edit current file').props.onClick();assert.equal(opens[0].line,null);assert.equal(opens[0].absolutePath,'/logical/alias/a.txt');assert.equal(opens[0].expectedRoot,info.root);f.cleanup();
});

test('receipt result stays visible when the diff is missing or contains a new working-tree file',async()=>{
 const f=fixture(),opened=[],reviews=[];
 const receiptId='g:old:TurnComplete',info={id:'base-added',root:'/repo',captured_at:1,files:1,skipped:0};
 Object.assign(f.props,{receiptId,deliveryNotice:'A newer turn is running',onReviewOutput:()=>opened.push('output'),onReview:t=>reviews.push(t),invoke:async()=>{throw 'round_receipt_unavailable';}});
 f.render();await f.settle();
 assert.match(f.text(),/This notification records a completed response/);
 assert.doesNotMatch(f.text(),/A newer turn is running/);
 assert.match(f.text(),/No frozen changes/);f.button('Review recorded output').props.onClick();assert.deepEqual(opened,['output']);
 const text='@@ -0,0 +1 @@\n+new file\n';
 f.props.invoke=async(_name,args)=>({baseline:info,rows:[{path:'new.txt',kind:'added'}],skipped:0,patch:args.path?{path:args.path,text}:null});
 f.render();await f.settle();f.button('Compare new.txt').props.onClick();await f.settle();
 f.patchView().props.onReviewLine('new',1);assert.equal(reviews[0].reviewPatch.receiptId,receiptId);assert.equal(reviews[0].line,1);
 assert.match(f.text(),/working-tree text/i);assert.match(f.text(),/index-only/i);
 f.cleanup();
});

test('a frozen notification explains the specific capture failure and retains output access',async()=>{
 for(const [reason,message] of [
  ['round_timeout',/snapshot ran out of time/],
  ['round_capture_capacity',/snapshot capacity/],
  ['round_shared_worktree',/another session was active/],
  ['round_context_changed',/directory or session changed/],
 ]){
  const f=fixture(), opened=[];
  Object.assign(f.props,{receiptId:'g:a:TurnComplete',onReviewOutput:()=>opened.push('output'),invoke:async()=>{throw reason;}});
  f.render();await f.settle();
  assert.match(f.text(),message,reason);
  f.button('Review recorded output').props.onClick();
  assert.deepEqual(opened,['output']);
  f.cleanup();
 }
});
