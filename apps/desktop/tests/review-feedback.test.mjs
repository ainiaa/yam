// Author: Jeff.Liu. Review input is scoped to the original verified CLI; no auto-submit.
import test from 'node:test';import assert from 'node:assert/strict';
import {cachedCompilation} from './fixtures/component-function.mjs';
import * as review from '../src/review-feedback.ts';
import {RunChangesController} from '../src/run-changes.ts';
import {execFileSync} from 'node:child_process';
import {mkdtempSync,rmSync,writeFileSync,realpathSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {reviewOrigin,reviewReady,formatReviewFeedback,combineReviewComments,deliverReviewFeedback} from '../src/review-feedback.ts';
const record=()=>({summary:{session_id:'s-one',cwd:'/repo',status:'running',launch:{adapter:'codex',mode:'interactive'}},status:'running',agent:{generation:'generation-one',agent_session_id:'native-one',integration:'connected',phase:'response_finished'}});
const location={sessionId:'s-one',path:'src/a.ts',line:3,side:'new',basis:'worktree'};
const anchoredLocation={...location,anchor:{root:'/repo',baselineId:null,fingerprint:'a'.repeat(64),context:'+original line',position:JSON.stringify([location.path,location.basis,location.side,location.line])}};
test('feedback retains file and side context while rejecting terminal controls, invalid Unicode and oversized input',()=>{
 const origin=reviewOrigin(record());assert.ok(origin);const text=formatReviewFeedback(origin,location,'请修复边界条件\n再检查错误处理');assert.match(text,/src\/a.ts/);assert.match(text,/new.*3/);assert.match(text,/请修复/);assert.doesNotMatch(text,/\x1b/);
 for(const body of ['', 'bad\x1b[201~\rwhoami','bad\0text','\ud800','x'.repeat(16385)])assert.throws(()=>formatReviewFeedback(origin,location,body));
 for(const path of ['../outside','/absolute','.git/config','bad\nname'])assert.throws(()=>formatReviewFeedback(origin,{...location,path},'comment'));
 assert.throws(()=>formatReviewFeedback(origin,{...location,sessionId:'other'},'comment'));
 assert.throws(()=>formatReviewFeedback(origin,{...location,line:0},'comment'));
});
test('readiness requires the original native identity and a connected running interactive agent',()=>{
 const origin=reviewOrigin(record());assert.equal(reviewReady(record(),origin),true);
 for(const phase of ['working','needs_permission','needs_attention','unknown']){const value=record();value.agent.phase=phase;assert.equal(reviewReady(value,origin),false);}
 for(const edit of [v=>v.status='stopped',v=>v.agent.integration='unavailable',v=>v.agent.generation='another',v=>v.agent.agent_session_id='another',v=>v.summary.cwd='/different',v=>v.summary.launch.adapter='shell',v=>v.summary.ssh={}]){const value=record();edit(value);assert.equal(reviewReady(value,origin),false);}
 const legacy=record();delete legacy.agent.generation;assert.equal(reviewOrigin(legacy),null);
});
test('delivery checks fresh native state and invokes only the explicit paste callback',async()=>{
 const origin=reviewOrigin(record()),pasted=[];await deliverReviewFeedback(origin,location,'comment',async()=>record(),async text=>pasted.push(text));assert.equal(pasted.length,1);assert.equal(pasted[0].endsWith('\r'),false);
 const changed=record();changed.agent.generation='other';await assert.rejects(deliverReviewFeedback(origin,location,'comment',async()=>changed,async()=>{throw Error('cannot paste');}),error=>error==='review_target_unavailable');
 await assert.rejects(deliverReviewFeedback(origin,location,'comment',async()=>{throw Error('secret detail');},async()=>{}),error=>error==='review_target_unavailable');
});

import {readFileSync} from 'node:fs';import ts from 'typescript';
import {sameReviewOrigin} from '../src/review-feedback.ts';
const compileFeedback=cachedCompilation(raw=>{
 const source=ts.createSourceFile('ReviewFeedback.tsx',raw,ts.ScriptTarget.Latest,true,ts.ScriptKind.TSX);
 const body=source.statements.filter(n=>!ts.isImportDeclaration(n)).map(n=>n.getText(source).replace(/^export /,'')).join('\n');
 return ts.transpileModule(body,{compilerOptions:{target:ts.ScriptTarget.ESNext,jsx:ts.JsxEmit.React}}).outputText;
});
function reviewStorage(){
 const entries=new Map();
 return {getItem:key=>entries.get(key)??null,setItem:(key,value)=>entries.set(key,value),removeItem:key=>entries.delete(key)};
}
function feedbackFixture(storage=reviewStorage(),browser){
 const body=compileFeedback(readFileSync(new URL('../src/ReviewFeedback.tsx',import.meta.url),'utf8'));
 const slots=[],effects=[];let at=0,queue=[],tree;const fills=[],copies=[];
 const clipboard={writeText:async text=>copies.push(text)};
 const React={createElement:(type,props,...children)=>({type,props:{...props,children:children.flat(Infinity)}})};
 const useRef=value=>{const i=at++;return slots[i]??(slots[i]={current:value});};
 const useState=value=>{const i=at++;if(!(i in slots))slots[i]=typeof value==='function'?value():value;return[slots[i],v=>slots[i]=typeof v==='function'?v(slots[i]):v];};
 const useEffect=(fn,deps)=>{const i=at++;if(!effects[i]||deps.some((v,k)=>v!==effects[i].deps[k]))queue.push(()=>{effects[i]?.cleanup?.();effects[i]={deps,cleanup:fn()};});};
 const scope={React,useRef,useState,useEffect,...review,...browser,t:v=>v,navigator:{clipboard}};
 const component=new Function(...Object.keys(scope),body+';return ReviewFeedback;')(...Object.values(scope));
 const props={active:true,origin:reviewOrigin(record()),ready:true,location:anchoredLocation,storage:browser?undefined:storage,onCheck:async(_origin,locations)=>locations.map(()=> 'current'),onFill:async(...args)=>fills.push(args)};
 const nodes=n=>[n,...(n?.props?.children??[]).flatMap(c=>c&&typeof c==='object'?nodes(c):[])];
 const render=()=>{at=0;tree=component(props);const batch=queue;queue=[];batch.forEach(fn=>fn());};
 const button=label=>nodes(tree).find(n=>n.type==='button'&&n.props.children.filter(c=>typeof c==='string').join('')===label);
 const settle=async()=>{await new Promise(r=>setImmediate(r));render();};
 render();return{props,fills,copies,clipboard,render,settle,button,field:()=>nodes(tree).find(n=>n.type==='textarea'),text:()=>JSON.stringify(tree),cleanup:()=>effects.forEach(e=>e?.cleanup?.())};
}

test('an unready original CLI permits copying the saved preview without attempting to fill or clearing it',async()=>{
 const f=feedbackFixture();f.props.ready=false;f.render();
 f.field().props.onChange({target:{value:'check the connection'}});f.render();await f.settle();
 assert.equal(f.button('Fill original CLI input').props.disabled,true);
 await f.button('Copy feedback draft').props.onClick();f.render();
 assert.match(f.copies[0],/check the connection/);
 assert.deepEqual(f.fills,[]);assert.equal(f.field().props.value,'check the connection');
 assert.match(f.text(),/original CLI is not ready/i);
 f.clipboard.writeText=async()=>{throw Error('clipboard denied');};
 await f.button('Copy feedback draft').props.onClick();f.render();
 assert.match(f.text(),/could not copy/i);
 assert.equal(f.field().props.value,'check the connection');f.cleanup();
});
test('reopening review restores queued notes and draft with the original session binding',()=>{
 const storage=reviewStorage(),first=feedbackFixture(storage);
 first.field().props.onChange({target:{value:'saved comment'}});first.render();
 first.button('Add comment').props.onClick();first.render();
 first.props.location={...anchoredLocation,path:'src/second.ts',anchor:{...anchoredLocation.anchor,context:'+second line'}};
 first.render();first.button('Use selected diff location').props.onClick();first.render();
 first.field().props.onChange({target:{value:'second comment'}});first.render();
 first.button('Add comment').props.onClick();first.render();
 first.field().props.onChange({target:{value:'unfinished draft'}});first.render();first.cleanup();
 const reopened=feedbackFixture(storage);
 assert.equal(reopened.field().props.value,'unfinished draft');
 assert.match(reopened.text(),/saved comment/);
 assert.match(reopened.text(),/second comment/);
 assert.match(reopened.text(),/original line/);
 reopened.props.origin={...reopened.props.origin,sessionId:'s-two',nativeSessionId:'native-two'};
 reopened.render();
 assert.doesNotMatch(reopened.text(),/unfinished draft|saved comment|second comment/);
 assert.equal(reopened.button('Fill original CLI input').props.disabled,true);
 assert.deepEqual(reopened.fills,[]);
 reopened.cleanup();
});
test('a stale line disables fill while keeping the original comment visible',async()=>{
 const f=feedbackFixture();
 f.props.onCheck=async(_origin,locations)=>locations.map(point=>point===anchoredLocation?'stale':'current');
 f.field().props.onChange({target:{value:'keep this old note'}});f.render();
 f.button('Add comment').props.onClick();f.render();
 await f.settle();
 assert.match(f.text(),/Original diff location is stale/);
 assert.match(f.text(),/keep this old note/);
 assert.equal(f.button('Fill original CLI input').props.disabled,true);
 assert.match(f.text(),/original line/);
 f.props.location={...anchoredLocation,line:4,anchor:{...anchoredLocation.anchor,context:'+new line'}};
 f.render();f.button('Relocate comment to selected diff location').props.onClick();f.render();await f.settle();
 assert.match(f.text(),/new line/);
 assert.equal(f.button('Fill original CLI input').props.disabled,false);
 f.cleanup();
});
test('real Git insertion and deletion invalidate the original patch position',async()=>{
 assert.equal(typeof review.createReviewAnchor,'function');
 const root=realpathSync(mkdtempSync(join(tmpdir(),'yam-review-diff-')));
 const file=join(root,'a.txt');
 const git=(...args)=>execFileSync('git',['-C',root,...args],{
  encoding:'utf8',env:{...process.env,GIT_CONFIG_GLOBAL:'/dev/null',GIT_CONFIG_SYSTEM:'/dev/null'},
 });
 const origin={...reviewOrigin(record()),cwd:root};
 const point={...location,path:'a.txt',line:2};
 const original='top\nreview me\nbottom\n';
 try{
  git('init','-q');writeFileSync(file,'top\nold\nbottom\n');git('add','a.txt');
  writeFileSync(file,original);
  const diff=()=>git('diff','--no-ext-diff','--no-textconv','--no-color','--','a.txt');
  const invoke=async(name,args)=>{
   assert.equal(name,'get_git_changes');
   assert.equal(args.path,root);assert.equal(args.selected_path,'a.txt');assert.equal(args.side,'worktree');
   const patch=diff();
   if(!patch)throw 'git_context_changed';
   return {query_token:args.query_token,path:root,root,rows:[{path:'a.txt',staged:'A',worktree:'M',untracked:false,unsupported:false}],patch:{path:'a.txt',side:'worktree',kind:'text',text:patch}};
  };
  const anchor=await review.createReviewAnchor(point,{root,baselineId:null,text:diff()});
  assert.equal(anchor.context,'+review me');
  const saved={...point,anchor};
  assert.deepEqual(await review.checkReviewLocations(origin,[saved],invoke),['current']);
  assert.deepEqual(await review.checkReviewLocations(origin,[
   {...saved,line:999},
   {...saved,side:'old'},
   {...saved,anchor:{...anchor,context:'+wrong context'}},
  ],invoke),['stale','stale','stale']);
  writeFileSync(file,'top\ninserted\nreview me\nbottom\n');
  assert.deepEqual(await review.checkReviewLocations(origin,[saved],invoke),['stale']);
  writeFileSync(file,'top\nbottom\n');
  assert.deepEqual(await review.checkReviewLocations(origin,[saved],invoke),['stale']);
  assert.equal(saved.anchor.context,'+review me');
  writeFileSync(file,'top\nold\nbottom\n');
  assert.deepEqual(await review.checkReviewLocations(origin,[saved],invoke),['stale']);
 }finally{rmSync(root,{recursive:true,force:true});}
});
test('round location requires its original baseline and reports unreadable diffs separately',async()=>{
 const origin=reviewOrigin(record());
 const point={...location,basis:'round',line:2};
 const patch='@@ -1,2 +1,2 @@\n top\n-old\n+new\n';
 const baseline={id:'baseline-one',root:'/repo',captured_at:1,files:1,skipped:0};
 const saved={...point,anchor:await review.createReviewAnchor(point,{root:'/repo',baselineId:baseline.id,text:patch})};
 const invoke=async(name,args)=>{
  assert.equal(args.session_id,origin.sessionId);
  if(name==='get_run_baseline_info')return baseline;
  assert.deepEqual([name,args.baseline_id,args.path],['compare_run_baseline',baseline.id,point.path]);
  return {baseline,rows:[{path:point.path,kind:'modified'}],skipped:0,patch:{path:point.path,text:patch}};
 };
 assert.deepEqual(await review.checkReviewLocations(origin,[saved],invoke),['current']);
 assert.deepEqual(await review.checkReviewLocations(origin,[saved],async()=>({...baseline,id:'baseline-two'})),['stale']);
 assert.deepEqual(await review.checkReviewLocations(origin,[saved],async()=>null),['stale']);
 assert.deepEqual(await review.checkReviewLocations(origin,[saved],async()=>{throw 'round_timeout';}),['unavailable']);
});
test('a line outside the durable location range cannot produce a review anchor',async()=>{
 const point={...location,line:1048577};
 const text='@@ -1048577 +1048577 @@\n-old\n+new\n';
 await assert.rejects(review.createReviewAnchor(point,{root:'/repo',baselineId:null,text}),reason=>reason==='review_location_unavailable');
 const storage=reviewStorage(),origin=reviewOrigin(record());
 const valid={origin,location:anchoredLocation,text:'keep previous',comments:[]};
 review.saveReviewDraft(valid,storage);
 assert.throws(()=>review.saveReviewDraft({...valid,location:{...anchoredLocation,line:point.line}},storage));
 assert.deepEqual(review.loadReviewDraft(storage,origin).draft,valid);
});
test('a changed round baseline refreshes the panel status without losing the comment',async()=>{
 const f=feedbackFixture();
 f.props.location={...anchoredLocation,basis:'round',anchor:{...anchoredLocation.anchor,baselineId:'base-one'}};
 f.props.locationRevision=0;
 let status='current';
 f.props.onCheck=async()=>[status];
 f.render();
 f.field().props.onChange({target:{value:'round comment'}});f.render();await f.settle();
 assert.equal(f.button('Fill original CLI input').props.disabled,false);
 f.props.locationRevision=null;f.render();await f.settle();
 assert.equal(f.button('Fill original CLI input').props.disabled,true);
 status='stale';f.props.locationRevision=1;f.render();await f.settle();
 assert.match(f.text(),/Original diff location is stale/);
 assert.equal(f.field().props.value,'round comment');
 assert.equal(f.button('Fill original CLI input').props.disabled,true);
 f.cleanup();
});
test('invalid saved bytes are preserved and write failures keep editable text visible',()=>{
 const corrupt=reviewStorage();corrupt.setItem(review.REVIEW_DRAFT_KEY,'broken');
 const first=feedbackFixture(corrupt);
 assert.match(first.text(),/Saved feedback could not be read/);
 first.field().props.onChange({target:{value:'temporary'}});first.render();
 assert.equal(corrupt.getItem(review.REVIEW_DRAFT_KEY),'broken');
 first.button('New feedback').props.onClick();first.render();
 assert.equal(corrupt.getItem(review.REVIEW_DRAFT_KEY),'broken');
 first.button('Discard saved review batch').props.onClick();first.render();
 assert.equal(review.loadReviewDraft(corrupt,first.props.origin).problem,null);
 first.cleanup();
 const failed=feedbackFixture({getItem:()=>null,setItem:()=>{throw new Error('quota');}});
 failed.field().props.onChange({target:{value:'still editable'}});failed.render();
 assert.match(failed.text(),/Feedback could not be saved/);
 assert.equal(failed.field().props.value,'still editable');failed.cleanup();
});
test('failed discard preserves the in-memory draft and reports the failed operation',()=>{
 const storage={getItem:()=>'corrupt',setItem:()=>{throw new Error('quota');}};
 const f=feedbackFixture(storage);
 f.field().props.onChange({target:{value:'keep this'}});f.render();
 f.button('New feedback').props.onClick();f.render();
 f.button('Discard saved review batch').props.onClick();f.render();
 assert.equal(f.field().props.value,'keep this');
 assert.match(f.text(),/Could not discard saved feedback/);
 f.cleanup();
});
test('a changed saved coordinate stays stale even when another line has identical text',async()=>{
 const origin=reviewOrigin(record()), point={...location,line:1};
 const text='@@ -0,0 +1,2 @@\n+same\n+same\n';
 const anchor=await review.createReviewAnchor(point,{root:'/repo',baselineId:null,text});
 const invoke=async(_name,args)=>({query_token:args.query_token,path:'/repo',root:'/repo',rows:[
  {path:point.path,staged:' ',worktree:'M',untracked:false,unsupported:false},
 ],patch:{path:point.path,side:'worktree',kind:'text',text}});
 assert.deepEqual(await review.checkReviewLocations(origin,[{...point,anchor},{...point,anchor,line:2}],invoke),['current','stale']);
});
test('relocation that exceeds the paste budget still preserves the saved batch',async()=>{
 const storage=reviewStorage(),f=feedbackFixture(storage);
 f.props.onCheck=async(_origin,locations)=>locations.map(point=>point===anchoredLocation?'stale':'current');
 for(const letter of ['a','b']){
  f.field().props.onChange({target:{value:letter.repeat(7650)}});f.render();
  f.button('Add comment').props.onClick();f.render();
 }
 await f.settle();
 const longPath=Array.from({length:20},()=> 'nested'.repeat(16)).join('/')+'/file.ts';
 f.props.location={...anchoredLocation,path:longPath,line:4};
 f.render();f.button('Relocate comment to selected diff location').props.onClick();f.render();
 f.cleanup();
 const reopened=feedbackFixture(storage);await reopened.settle();
 assert.match(reopened.text(),new RegExp(longPath));
 assert.match(reopened.text(),/bbbbbbbb/);
 assert.equal(reopened.button('Fill original CLI input').props.disabled,true);
 reopened.cleanup();
});
test('late location check after switching sessions cannot enable fill',async()=>{
 const f=feedbackFixture();let resolve;
 f.props.onCheck=()=>new Promise(done=>{resolve=done;});
 f.field().props.onChange({target:{value:'wrong session'}});f.render();
 f.props.origin={...f.props.origin,sessionId:'s-two',nativeSessionId:'native-two'};f.render();
 resolve(['current']);await f.settle();
 assert.equal(f.button('Fill original CLI input').props.disabled,true);
 f.button('Fill original CLI input').props.onClick();
 assert.deepEqual(f.fills,[]);f.cleanup();
});
test('actual feedback UI requires explicit fill, retains text and prevents duplicate delivery',async()=>{
 const f=feedbackFixture();f.field().props.onChange({target:{value:'review this'}});f.render();await f.settle();assert.equal(f.fills.length,0);
 const fill=f.button('Fill original CLI input');assert.equal(fill.props.disabled,false);fill.props.onClick();fill.props.onClick();await f.settle();assert.equal(f.fills.length,1);assert.equal(f.fills[0][0].nativeSessionId,'native-one');assert.equal(f.field().props.value,'review this');assert.equal(f.button('Fill original CLI input').props.disabled,true);f.cleanup();
});
test('changing the native target keeps the draft and blocks delivery until deliberate rebinding',async()=>{
 const f=feedbackFixture();f.field().props.onChange({target:{value:'keep this'}});f.render();f.props.origin={...f.props.origin,generation:'changed'};f.render();
 assert.equal(f.button('Fill original CLI input').props.disabled,true);assert.equal(f.field().props.value,'keep this');assert.equal(f.fills.length,0);
 f.button('Bind current native session').props.onClick();f.render();await f.settle();assert.equal(f.button('Fill original CLI input').props.disabled,false);f.cleanup();
});

test('compiled feedback fixtures keep hook state and callbacks separate',()=>{
 const first=feedbackFixture(),second=feedbackFixture();
 first.field().props.onChange({target:{value:'first draft'}});first.render();second.render();
 assert.equal(first.field().props.value,'first draft');assert.equal(second.field().props.value,'');
 assert.notEqual(first.props,second.props);assert.notEqual(first.fills,second.fills);
 first.cleanup();second.cleanup();
});

const compileAppPaste=cachedCompilation(raw=>{
 const source=ts.createSourceFile('App.tsx',raw,ts.ScriptTarget.Latest,true,ts.ScriptKind.TSX);let fn;
 const visit=node=>{if(ts.isFunctionDeclaration(node)&&node.name?.text==='fillReviewInOriginalTerminal')fn=node;ts.forEachChild(node,visit);};visit(source);assert.ok(fn,'actual existing-terminal adapter must be wired');
 return ts.transpileModule(fn.getText(source),{compilerOptions:{target:ts.ScriptTarget.ESNext}}).outputText;
});
function appPasteFixture(){
 const body=compileAppPaste(readFileSync(new URL('../src/App.tsx',import.meta.url),'utf8'));
 const pasted=[],notices=[],errors=[];let focus=false,closed=false,current=true,unknown=false;
 const owner={current:{available:true}},mounted={current:true},selected={current:'s-one'};
 const view={ready:true,moving:false,persisted:false,attaching:false,parsing:null,updating:false,projecting:false,resizing:false,clearPending:false,disposed:false,writable:true,instance:{modes:{bracketedPasteMode:true},focus(){focus=true;},paste(text){pasted.push(text);const queue=view.inputQueue??={write:null,version:0,length:0,count:0};queue.write=Promise.resolve().then(()=>{if(unknown)queue.version++;view.writable=!unknown;queue.write=null;});}}};
 let check=async()=>['current'],readRecord=async()=>record();
 const reviewBaselineFence={current:{version:0,pending:0}};
 const reviewAgentVersion={current:0};
 const reviewRecordRef={current:record()};
 const values={isMainWindow:true,terminalMounted:mounted,terminalViews:{current:new Map([['s-one',view]])},sessionId:selected,terminalPasteTarget:()=>({sessionId:'s-one',view}),sameTerminalPasteTarget:()=>current,checkOriginalReviewLocations:(...args)=>check(...args),deliverReviewFeedback,invoke:async(name,args)=>{assert.equal(name,'get_session');assert.equal(args.sessionId,'s-one');return readRecord();},inspectTerminalPaste:text=>({text}),terminalPasteCurrent:()=>current&&owner.current.available&&selected.current==='s-one',ownerConnectionAvailable:owner,pastePending:{current:null},fileDropPending:{current:null},setProjectToolsOpen(){closed=true;},terminalHasInputFocus:()=>focus,setTerminalNotice:value=>notices.push(value),setError:value=>errors.push(value),reviewBaselineFence,reviewReady,reviewRecordRef};
 values.reviewAgentVersion=reviewAgentVersion;
 const render=new Function(...Object.keys(values),body+';return fillReviewInOriginalTerminal;')(...Object.values(values));
 return{view,pasted,notices,errors,owner,selected,run:(point=anchoredLocation,locations=[point])=>render(reviewOrigin(record()),point,'comment',locations),closed:()=>closed,stale:()=>current=false,uncertain:()=>unknown=true,check:fn=>check=fn,read:fn=>readRecord=fn,reviewBaselineFence,reviewRecordRef,reviewAgentVersion};
}
test('actual App fills through the original terminal paste path without Enter and rejects unsafe target states',async()=>{
 const good=appPasteFixture();await good.run();assert.equal(good.pasted.length,1);assert.equal(good.pasted[0].endsWith('\r'),false);assert.equal(good.closed(),true);assert.equal(good.notices.length,1);
 for(const change of [f=>f.view.instance.modes.bracketedPasteMode=false,f=>f.owner.current.available=false,f=>f.selected.current='other',f=>f.view.moving=true,f=>f.view.parsing=Promise.resolve(),f=>f.view.inputQueue={write:Promise.resolve(),version:0,length:1,count:1}]){
  const f=appPasteFixture();change(f);await assert.rejects(f.run(),error=>error==='review_target_unavailable');assert.equal(f.pasted.length,0);
 }
 const uncertain=appPasteFixture();uncertain.uncertain();await assert.rejects(uncertain.run(),error=>error==='review_delivery_unknown');assert.equal(uncertain.pasted.length,1);
});
test('actual App revalidates target and focus after the fresh native read',async()=>{
 const stale=appPasteFixture();const pending=stale.run();stale.stale();await assert.rejects(pending,error=>error==='review_target_unavailable');assert.equal(stale.pasted.length,0);
 const noFocus=appPasteFixture();noFocus.view.instance.focus=()=>{};await assert.rejects(noFocus.run(),error=>error==='review_target_unavailable');assert.equal(noFocus.pasted.length,0);
});
test('actual App never pastes stale locations or a result returned after switching sessions',async()=>{
 const stale=appPasteFixture();stale.check(async()=>['stale']);
 await assert.rejects(stale.run(),reason=>reason==='review_location_stale');
 assert.deepEqual(stale.pasted,[]);assert.equal(stale.closed(),false);
 const unavailable=appPasteFixture();unavailable.check(async()=>['unavailable']);
 await assert.rejects(unavailable.run(),reason=>reason==='review_location_unavailable');
 assert.deepEqual(unavailable.pasted,[]);
 const switched=appPasteFixture();let finish;
 switched.check(()=>new Promise(resolve=>{finish=resolve;}));
 const pending=switched.run();
 await new Promise(resolve=>setImmediate(resolve));
 switched.selected.current='s-two';finish(['current']);
 await assert.rejects(pending,reason=>reason==='review_target_unavailable');
 assert.deepEqual(switched.pasted,[]);
});
test('a round baseline mutation during the native session read stops the paste',async()=>{
 const f=appPasteFixture();
 let finish;
 f.read(()=>new Promise(resolve=>{finish=resolve;}));
 const point={...anchoredLocation,basis:'round',anchor:{...anchoredLocation.anchor,baselineId:'base-one'}};
 const pending=f.run(point);
 await new Promise(resolve=>setImmediate(resolve));
 f.reviewBaselineFence.current={version:2,pending:0};
 finish(record());
 await assert.rejects(pending,reason=>reason==='review_location_stale');
 assert.deepEqual(f.pasted,[]);
 assert.equal(f.closed(),false);
});
test('a Git change while the session read is pending is checked before the paste',async()=>{
 const f=appPasteFixture();
 let finish;
 f.read(()=>new Promise(resolve=>{finish=resolve;}));
 const pending=f.run();
 await new Promise(resolve=>setImmediate(resolve));
 f.check(async()=>['stale']);
 finish(record());
 await assert.rejects(pending,reason=>reason==='review_location_stale');
 assert.deepEqual(f.pasted,[]);
});
test('a native agent that becomes busy while checking the diff cannot receive feedback',async()=>{
 const f=appPasteFixture();
 let finish;
 f.check(()=>new Promise(resolve=>{finish=resolve;}));
 const pending=f.run();
 await new Promise(resolve=>setImmediate(resolve));
 f.reviewRecordRef.current.agent.phase='working';
 finish(['current']);
 await assert.rejects(pending,reason=>reason==='review_target_unavailable');
 assert.deepEqual(f.pasted,[]);
});
test('a received agent state event cancels an in-flight fill before the UI refresh',async()=>{
 const f=appPasteFixture();
 let finish;
 f.check(()=>new Promise(resolve=>{finish=resolve;}));
 const pending=f.run();
 await new Promise(resolve=>setImmediate(resolve));
 f.reviewAgentVersion.current++;
 finish(['current']);
 await assert.rejects(pending,reason=>reason==='review_target_unavailable');
 assert.deepEqual(f.pasted,[]);
});
test('multi-file fill rechecks an earlier file after the initial batch read settles',async()=>{
 const f=appPasteFixture(), second={...anchoredLocation,path:'src/b.ts'};
 let checks=0;
 f.check(async(_origin,points)=>{
  checks++;
  return points.map(point=>checks>1&&point.path===anchoredLocation.path?'stale':'current');
 });
 await assert.rejects(f.run(anchoredLocation,[anchoredLocation,second]),reason=>reason==='review_location_stale');
 assert.equal(checks,2);
 assert.deepEqual(f.pasted,[]);
});
import {createRequire} from 'node:module';
test('native terminal snapshot serialization preserves bracketed paste mode without any desktop launch',async()=>{
 const require=createRequire(import.meta.url),{Terminal}=require('@xterm/headless'),{SerializeAddon}=require('@xterm/addon-serialize');
 const original=new Terminal({allowProposedApi:true}),restored=new Terminal({allowProposedApi:true}),addon=new SerializeAddon();original.loadAddon(addon);
 try{await new Promise(resolve=>original.write('\x1b[?2004h',resolve));await new Promise(resolve=>restored.write(addon.serialize(),resolve));assert.equal(restored.modes.bracketedPasteMode,true);}finally{original.dispose();restored.dispose();}
});

test('multiple locations collect into one bounded original-session input',async()=>{
 const {combineReviewComments}=await import('../src/review-feedback.ts');const origin=reviewOrigin(record());
 const text=combineReviewComments(origin,[{location,text:'first'},{location:{...location,path:'b.ts',line:8},text:'second'}]);assert.match(text,/src\/a.ts/);assert.match(text,/b.ts/);assert.match(text,/second/);
 assert.throws(()=>combineReviewComments(origin,[]));assert.throws(()=>combineReviewComments(origin,Array.from({length:21},()=>({location,text:'a'}))));assert.throws(()=>combineReviewComments(origin,[{location:{...location,sessionId:'other'},text:'bad'}]));assert.throws(()=>combineReviewComments(origin,[{location,text:'a'.repeat(9000)},{location,text:'b'.repeat(9000)}]));
});
test('feedback UI retains comments at separate locations and fills them once',async()=>{
 const f=feedbackFixture();f.field().props.onChange({target:{value:'first'}});f.render();f.button('Add comment').props.onClick();f.render();assert.equal(f.field().props.value,'');assert.equal(f.fills.length,0);
 f.props.location={...anchoredLocation,path:'b.ts',line:8};f.render();f.button('Use selected diff location').props.onClick();f.render();f.field().props.onChange({target:{value:'second'}});f.render();await f.settle();f.button('Fill original CLI input').props.onClick();await f.settle();assert.equal(f.fills.length,1);assert.match(f.fills[0][2],/first/);assert.match(f.fills[0][2],/b.ts/);assert.match(f.fills[0][2],/second/);assert.deepEqual(f.fills[0][3].map(point=>point.path),['src/a.ts','b.ts']);f.cleanup();
});

test('queue budget rejects oversized framing before clearing the draft and explains changed queued targets',async()=>{
 const f=feedbackFixture();f.field().props.onChange({target:{value:'x'.repeat(16300)}});f.render();assert.equal(f.button('Add comment').props.disabled,true);assert.equal(f.field().props.value.length,16300);
 f.field().props.onChange({target:{value:'kept'}});f.render();f.button('Add comment').props.onClick();f.render();f.props.origin={...f.props.origin,generation:'changed'};f.render();assert.match(f.text(),/native target changed/);assert.equal(f.button('Bind current native session').props.disabled,true);assert.equal(f.button('Fill original CLI input').props.disabled,true);f.cleanup();
});


function selectReview(f, origin) {
 f.props.origin=origin;
 f.props.location={...anchoredLocation,sessionId:origin.sessionId};
 f.render();
}
function typeReview(f,value) {
 f.field().props.onChange({target:{value}});f.render();
}

test('parallel worktrees keep native review drafts separate across navigation, reload and concurrent windows',async()=>{
 const storage=reviewStorage(),a=feedbackFixture(storage),b=feedbackFixture(storage);
 const first=a.props.origin,other={...first,cwd:'/linked',sessionId:'s-two',nativeSessionId:'native-two'};
 selectReview(b,other);
 typeReview(a,'unfinished A');
 typeReview(b,'unfinished B');
 selectReview(a,other);assert.equal(a.field().props.value,'unfinished B');
 selectReview(a,first);assert.equal(a.field().props.value,'unfinished A');
 selectReview(a,{...other,nativeSessionId:first.nativeSessionId});assert.equal(a.field().props.value,'');
 selectReview(a,{...first,nativeSessionId:other.nativeSessionId});assert.equal(a.field().props.value,'');
 selectReview(a,{...first,adapter:'claude'});assert.equal(a.field().props.value,'');
 const reopened=feedbackFixture(storage);
 assert.equal(reopened.field().props.value,'unfinished A');
 selectReview(reopened,other);assert.equal(reopened.field().props.value,'unfinished B');
 await reopened.settle();await reopened.button('Fill original CLI input').props.onClick();
 assert.equal(reopened.fills.length,1);assert.deepEqual(reopened.fills[0][0],other);
 assert.equal(reopened.fills[0][2],'unfinished B');
 a.cleanup();b.cleanup();reopened.cleanup();
});
test('resolved comments keep their source evidence on reload and only pending comments enter review delivery',async()=>{
 const storage=reviewStorage(),f=feedbackFixture(storage);
 typeReview(f,'original note');f.button('Add comment').props.onClick();f.render();
 assert.match(f.text(),/Pending review/);
 f.button('Mark resolved').props.onClick();f.render();await f.settle();
 assert.match(f.text(),/original line/);assert.match(f.text(),/Resolved/);
 assert.equal(f.button('Fill original CLI input').props.disabled,true);assert.equal(f.button('Copy feedback draft'),undefined);
 f.cleanup();
 const reopened=feedbackFixture(storage);
 assert.ok(reopened.button('Reopen comment'));assert.match(reopened.text(),/original note/);
 reopened.props.onCheck=async(_origin,locations)=>locations.map(l=>l.path==='src/a.ts'?'stale':'current');
 reopened.props.location={...anchoredLocation,path:'src/next.ts'};
 reopened.render();reopened.button('Use selected diff location').props.onClick();reopened.render();
 typeReview(reopened,'next pending note');await reopened.settle();
 assert.equal(reopened.button('Fill original CLI input').props.disabled,false);
 await reopened.button('Copy feedback draft').props.onClick();assert.match(reopened.copies[0],/next pending note/);assert.doesNotMatch(reopened.copies[0],/original note/);
 await reopened.button('Fill original CLI input').props.onClick();assert.deepEqual(reopened.fills[0][3].map(p=>p.path),['src/next.ts']);
 reopened.button('Reopen comment').props.onClick();reopened.render();await reopened.settle();
 assert.match(reopened.text(),/Original diff location is stale/);assert.equal(reopened.button('Fill original CLI input').props.disabled,true);
 reopened.cleanup();
});
test('legacy bound review is available only to its original native session and migrates on edit',()=>{
 const storage=reviewStorage(),origin=reviewOrigin(record()),{adapter:_adapter,...oldOrigin}=origin,legacy={origin:oldOrigin,location:anchoredLocation,text:'v1 pending',comments:[{location:anchoredLocation,text:'v1 note'}]};
 storage.setItem(review.REVIEW_DRAFT_KEY,JSON.stringify(legacy));
 const f=feedbackFixture(storage);
 assert.equal(f.field().props.value,'v1 pending');assert.match(f.text(),/v1 note/);
 selectReview(f,{...origin,sessionId:'another-launch',adapter:'claude'});assert.doesNotMatch(f.text(),/v1 note|v1 pending/);
 selectReview(f,{...origin,nativeSessionId:'unrelated'});assert.doesNotMatch(f.text(),/v1 note|v1 pending/);
 typeReview(f,'another session');assert.equal(storage.getItem(review.REVIEW_DRAFT_KEY),JSON.stringify(legacy));
 selectReview(f,origin);typeReview(f,'v2 pending');
 assert.equal(storage.getItem(review.REVIEW_DRAFT_KEY),null);
 f.cleanup();const second=feedbackFixture(storage);assert.equal(second.field().props.value,'v2 pending');assert.match(second.text(),/v1 note/);second.cleanup();
});
test('a stale same-target writer retains its local edit until explicitly loading the latest saved review',()=>{
 const storage=reviewStorage(),left=feedbackFixture(storage),right=feedbackFixture(storage);
 typeReview(left,'saved left');typeReview(right,'local right');
 assert.equal(right.field().props.value,'local right');
 assert.match(right.text(),/Saved feedback changed in another window/);
 const original=right.props.origin;selectReview(right,{...original,cwd:'/other'});selectReview(right,original);
 assert.equal(right.field().props.value,'local right');assert.match(right.text(),/Saved feedback changed in another window/);
 right.button('Load saved feedback').props.onClick();right.render();
 assert.equal(right.field().props.value,'saved left');assert.ok(!right.button('Load saved feedback'));
 left.cleanup();right.cleanup();
});

test('a draft written before the native identity arrives can be bound and recovered after reload',()=>{
 const storage=reviewStorage(),f=feedbackFixture(storage),origin=f.props.origin;
 f.props.origin=null;f.props.location=null;f.render();typeReview(f,'unbound note');
 selectReview(f,origin);
 assert.equal(f.field().props.value,'unbound note');
 const other={...origin,nativeSessionId:'other'};
 assert.equal(f.field().props.readOnly,true);
 typeReview(f,'accidental adoption');
 assert.equal(storage.getItem(review.reviewDraftKey(origin)),null);
 selectReview(f,other);assert.equal(f.field().props.value,'unbound note');
 selectReview(f,origin);assert.equal(f.field().props.readOnly,true);
 assert.equal(f.button('Fill original CLI input').props.disabled,true);
 f.button('Bind current native session').props.onClick();f.render();
 assert.equal(review.loadReviewDraft(storage,origin).draft.text,'unbound note');
 assert.equal(review.loadReviewDraft(storage,null).draft.text,'');
 selectReview(f,{...origin,nativeSessionId:'other'});assert.equal(f.field().props.value,'');
 f.cleanup();
});

test('unbound notes survive independently in two worktrees and bind only within their worktree',()=>{
 const storage=reviewStorage(),a=reviewOrigin(record()),b={...a,cwd:'/worktree-b',nativeSessionId:'native-b'};
 const make=text=>({...review.emptyReviewDraft(),text});
 review.saveReviewDraft(make('A note'),storage,null,{raw:null},'/worktree-a');
 assert.equal(review.loadReviewDraft(storage,b,'/worktree-b').draft.text,'');
 review.saveReviewDraft(make('B note'),storage,null,{raw:null},'/worktree-b');
 const draft=review.loadReviewDraft(storage,a,'/worktree-a');
 assert.equal(draft.draft.text,'A note');
 review.saveReviewDraft({...draft.draft,origin:a},storage,a,draft.version,'/worktree-a');
 assert.equal(review.loadReviewDraft(storage,a,'/worktree-a').draft.text,'A note');
 assert.equal(review.loadReviewDraft(storage,null,'/worktree-a').draft.text,'');
 assert.equal(review.loadReviewDraft(storage,b,'/worktree-b').draft.text,'B note');
});

test('an old global draft can be claimed explicitly without assigning it to the first worktree opened',()=>{
 const storage=reviewStorage(),legacy={...review.emptyReviewDraft(),text:'old global draft'};
 review.saveReviewDraft(legacy,storage);
 const first=review.loadReviewDraft(storage,null,'/worktree-a');
 assert.equal(first.draft.text,'');
 assert.equal(first.legacyUnbound,true);
 const selected=review.loadReviewDraft(storage,null,'/worktree-b',true);
 review.saveReviewDraft(selected.draft,storage,null,selected.version,'/worktree-b');
 assert.equal(review.loadReviewDraft(storage,null,'/worktree-b').draft.text,'old global draft');
 assert.equal(review.loadReviewDraft(storage,null,'/worktree-a').legacyUnbound,undefined);
});

test('the review panel scopes unbound edits and explicitly claims an old draft once',async()=>{
 const storage=reviewStorage(),f=feedbackFixture(storage),origin=f.props.origin;
 f.props.origin=null;f.props.worktree='/worktree-a';f.props.location=null;f.render();
 typeReview(f,'A note');
 f.props.worktree='/worktree-b';f.render();typeReview(f,'B note');
 f.props.worktree='/worktree-a';f.render();assert.equal(f.field().props.value,'A note');
 selectReview(f,origin);
 assert.equal(f.field().props.readOnly,true);
 f.button('Bind current native session').props.onClick();f.render();
 assert.equal(review.loadReviewDraft(storage,origin,'/worktree-a').draft.text,'A note');
 assert.equal(review.loadReviewDraft(storage,null,'/worktree-b').draft.text,'B note');
 review.saveReviewDraft({...review.emptyReviewDraft(),text:'old global draft'},storage);
 f.props.origin=null;f.props.worktree='/worktree-c';f.render();
 assert.equal(f.field().props.value,'');
 await f.button('Import older unassigned review draft here').props.onClick();f.render();
 assert.equal(f.field().props.value,'old global draft');
 f.props.worktree='/worktree-d';f.render();
 assert.equal(f.field().props.value,'');assert.equal(f.button('Import older unassigned review draft here'),undefined);
 f.cleanup();
});
test('invalid review statuses preserve corrupt bytes and a failed legacy cleanup keeps durable edits usable',()=>{
 const storage=reviewStorage(),origin=reviewOrigin(record());
 const draft={origin,location:anchoredLocation,text:'legacy',comments:[{location:anchoredLocation,text:'item'}]};
 storage.setItem(review.REVIEW_DRAFT_KEY,JSON.stringify(draft));storage.removeItem=()=>{throw Error('unavailable');};
 const f=feedbackFixture(storage);typeReview(f,'migrated');
 assert.doesNotMatch(f.text(),/Feedback could not be saved/);
 typeReview(f,'still writable');assert.equal(review.loadReviewDraft(storage,origin).draft.text,'still writable');
 const key=review.reviewDraftKey(origin),bad=JSON.stringify({...draft,comments:[{...draft.comments[0],resolved:'true'}]});
 storage.setItem(key,bad);assert.equal(review.loadReviewDraft(storage,origin).problem,'corrupt');assert.equal(storage.getItem(key),bad);
 f.cleanup();
});
test('an outdated review window cannot fill a batch another window has since changed',async()=>{
 const storage=reviewStorage(),first=feedbackFixture(storage);
 typeReview(first,'superseded');await first.settle();
 const second=feedbackFixture(storage);typeReview(second,'current review');await second.settle();
 await first.button('Fill original CLI input').props.onClick();first.render();
 assert.equal(first.fills.length,0);assert.match(first.text(),/Saved feedback changed in another window/);
 first.button('Load saved feedback').props.onClick();first.render();
 assert.equal(first.field().props.value,'current review');
 first.cleanup();second.cleanup();
});

test('OMP and DeepSeek native sessions receive distinct review scopes without extending terminal fill eligibility',()=>{
 for(const adapter of ['omp','dsh']){
  const value=record();value.summary.launch.adapter=adapter;
  const origin=reviewOrigin(value);assert.ok(origin,adapter);
  assert.equal(origin.nativeSessionId,value.agent.agent_session_id);
  assert.equal(reviewReady(value,origin),false);
 }
});
test('resuming a native session permits local review status changes while its old terminal binding remains protected',async()=>{
 const f=feedbackFixture();typeReview(f,'recheck on reopen');f.button('Add comment').props.onClick();f.render();
 selectReview(f,{...f.props.origin,sessionId:'s-resumed',generation:'new-generation'});
 assert.match(f.text(),/recheck on reopen/);assert.equal(f.button('Mark resolved').props.disabled,false);
 f.button('Mark resolved').props.onClick();f.render();await f.settle();
 assert.ok(f.button('Reopen comment'));assert.equal(f.button('Fill original CLI input').props.disabled,true);
 f.cleanup();
});

test('an unbound memory-only note can be explicitly bound after the native identity arrives and storage recovers',async()=>{
 const storage=reviewStorage(),write=storage.setItem;let fail=true;
 storage.setItem=(key,raw)=>{if(fail)throw Error('quota');write(key,raw);};
 const f=feedbackFixture(storage),origin=f.props.origin,b={...origin,cwd:'/other',nativeSessionId:'other-native'};
 f.props.origin=null;f.props.location=null;f.render();typeReview(f,'memory-only note');
 selectReview(f,origin);assert.equal(f.field().props.value,'memory-only note');
 assert.equal(f.button('Fill original CLI input').props.disabled,true);
 f.button('Bind current native session').props.onClick();f.render();
 assert.equal(f.field().props.value,'memory-only note');assert.match(f.text(),/Feedback could not be saved/);
 assert.ok(f.button('Bind current native session'),'a failed adoption stays unbound for explicit retry');
 fail=false;
 // A different target can keep its own saved draft while the orphan awaits a successful bind.
 const other=feedbackFixture(storage);selectReview(other,b);typeReview(other,'B saved');
 selectReview(f,b);assert.equal(f.field().props.value,'B saved');typeReview(f,'B revised');
 selectReview(f,origin);assert.equal(f.field().props.value,'memory-only note');
 f.button('Bind current native session').props.onClick();f.render();await f.settle();
 assert.equal(review.loadReviewDraft(storage,origin).draft.text,'memory-only note');
 assert.equal(review.loadReviewDraft(storage,b).draft.text,'B revised');
 selectReview(f,{...b,nativeSessionId:'third'});assert.equal(f.field().props.value,'');
 f.props.origin=null;f.props.location=null;f.render();assert.equal(f.field().props.value,'');
 f.cleanup();other.cleanup();
});

test('a target draft created after showing an unbound memory fallback cannot be overwritten by binding',()=>{
 const storage=reviewStorage(),write=storage.setItem;
 storage.setItem=()=>{throw Error('quota');};
 const f=feedbackFixture(storage),origin=f.props.origin;
 f.props.origin=null;f.props.location=null;f.render();typeReview(f,'local unbound');
 selectReview(f,origin);assert.equal(f.field().props.value,'local unbound');
 storage.setItem=write;
 const second=feedbackFixture(storage);typeReview(second,'arrived from another window');
 f.button('Bind current native session').props.onClick();f.render();
 assert.match(f.text(),/Saved feedback changed in another window/);
 assert.equal(review.loadReviewDraft(storage,origin).draft.text,'arrived from another window');
 f.button('Load saved feedback').props.onClick();f.render();assert.equal(f.field().props.value,'arrived from another window');
 f.props.origin=null;f.props.location=null;f.render();assert.equal(f.field().props.value,'local unbound');
 f.cleanup();second.cleanup();
});

test('binding a memory-only note preserves an unrelated durable unbound note written by another window',()=>{
 const storage=reviewStorage(),write=storage.setItem;
 storage.setItem=()=>{throw Error('quota');};
 const f=feedbackFixture(storage),origin=f.props.origin;
 f.props.origin=null;f.props.location=null;f.render();typeReview(f,'local note');
 storage.setItem=write;
 review.saveReviewDraft({...review.emptyReviewDraft(),text:'other unbound note'},storage);
 selectReview(f,origin);assert.equal(f.field().props.value,'local note');assert.equal(f.field().props.readOnly,true);
 f.button('Bind current native session').props.onClick();f.render();
 assert.equal(review.loadReviewDraft(storage,origin).draft.text,'local note');
 assert.equal(review.loadReviewDraft(storage,null).draft.text,'other unbound note');
 f.cleanup();
});

test('persisted frozen file and line review rechecks only their exact receipt, including when another receipt has the same path and baseline metadata',async()=>{
 const origin={...reviewOrigin(record()),cwd:'/logical/alias'},storage=reviewStorage(),one='g:one:TurnComplete',two='g:two:TurnComplete';
 const info={id:'base-one',root:'/repo',captured_at:1,files:1,skipped:0};
 const patches=new Map([[one,'@@ -1 +1 @@\n-old\n+first\n'],[two,'@@ -1 +1 @@\n-old\n+second\n']]);
 const calls=[];
 const invoke=async(name,args)=>{
  calls.push([name,args]);assert.equal(name,'get_receipt_changes');assert.equal(args.session_id,origin.sessionId);
  if(!patches.has(args.receipt_id))throw 'round_receipt_unavailable';
  return {baseline:info,rows:[{path:'a.txt',kind:'modified'}],skipped:0,patch:args.path?{path:args.path,text:patches.get(args.receipt_id)}:null};
 };
 const locations=[];
 for(const [receiptId,line] of [[one,1],[two,1],[one,null]]){
  const point={sessionId:origin.sessionId,path:'a.txt',line,side:'new',basis:'round'};
  const anchor=await review.createReviewAnchor(point,{root:'/repo',baselineId:info.id,text:line?patches.get(receiptId):'',receiptId});
  assert.equal(anchor.receiptId,receiptId);locations.push({...point,anchor});
 }
 review.saveReviewDraft({origin,text:'',location:null,comments:locations.map(location=>({location,text:'review evidence'}))},storage);
 const saved=review.loadReviewDraft(storage,origin).draft.comments.map(c=>c.location);
 assert.deepEqual(await review.checkReviewLocations(origin,saved,invoke),['current','current','current']);
 assert.deepEqual(calls.map(([,a])=>[a.receipt_id,a.path]),[[one,'a.txt'],[two,'a.txt'],[one,null]]);
 const changed={...saved[0],anchor:{...saved[0].anchor,receiptId:two}};
 assert.deepEqual(await review.checkReviewLocations(origin,[changed],invoke),['stale']);
 patches.delete(one);
 assert.deepEqual(await review.checkReviewLocations(origin,saved,invoke),['unavailable','current','unavailable']);
 assert.deepEqual(await review.checkReviewLocations(origin,[saved[2]],async()=>({baseline:info,rows:[],skipped:0,patch:null})),['stale']);
 assert.throws(()=>review.saveReviewDraft({origin,text:'',location:{...saved[0],anchor:{...saved[0].anchor,receiptId:''}},comments:[]},storage));
});

test('manual baseline replacement in progress leaves verified frozen review feedback available',async()=>{
 const f=feedbackFixture(),receiptId='g:first:TurnComplete';
 const point={...location,basis:'round',line:1};
 f.props.location={...point,anchor:await review.createReviewAnchor(point,{root:'/repo',baselineId:'base-one',receiptId,text:'@@ -1 +1 @@\n-old\n+new\n'})};
 f.props.locationRevision=null;f.render();typeReview(f,'frozen review');await f.settle();
 assert.equal(f.button('Fill original CLI input').props.disabled,false);f.cleanup();
});

test('App delivery fences manual replacements separately from a frozen receipt',async()=>{
 const f=appPasteFixture(),point={...anchoredLocation,basis:'round',anchor:{...anchoredLocation.anchor,baselineId:'base-one',receiptId:'g:one:TurnComplete'}};
 f.reviewBaselineFence.current={version:2,pending:1};await f.run(point);assert.equal(f.pasted.length,1);
});
test('App delivery rechecks two frozen receipts of the same path and baseline separately before paste',async()=>{
 const f=appPasteFixture(),first={...anchoredLocation,basis:'round',anchor:{...anchoredLocation.anchor,baselineId:'base-one',receiptId:'g:one:TurnComplete'}};
 const second={...first,anchor:{...first.anchor,receiptId:'g:two:TurnComplete'}},batches=[];
 f.check(async(_o,locations)=>{batches.push(locations.map(l=>l.anchor.receiptId));return locations.map(()=>batches.length===2?'unavailable':'current');});
 await assert.rejects(f.run(first,[first,second]),reason=>reason==='review_location_unavailable');
 assert.deepEqual(batches,[[first.anchor.receiptId,second.anchor.receiptId],[second.anchor.receiptId,first.anchor.receiptId]]);assert.equal(f.pasted.length,0);
});
test('App feedback selection captures the frozen receipt anchor for a whole file and preserves ordinary file selection',async()=>{
 const raw=readFileSync(new URL('../src/App.tsx',import.meta.url),'utf8');
 const src=ts.createSourceFile('App.tsx',raw,ts.ScriptTarget.Latest,true,ts.ScriptKind.TSX);let fn;
 const visit=n=>{if(ts.isFunctionDeclaration(n)&&n.name?.text==='reviewDiffFile')fn=n;ts.forEachChild(n,visit);};visit(src);
 const saved=[],asked=[],ref=current=>({current}),origin=reviewOrigin(record());
 const env={diffProjectPath:()=> 'a.txt',reviewOriginRef:ref(origin),reviewSelectionIntent:ref(0),selectionVersion:ref(0),ownerConnectionAvailable:ref({version:0}),terminalMounted:ref(true),projectToolsOpenRef:ref(true),sameReviewOrigin,createReviewAnchor:async(_l,patch)=>{asked.push(patch);return {receiptId:patch.receiptId};},setProjectToolsTab:()=>{},setReviewSelection:r=>saved.push(r),setError:reason=>assert.fail(reason)};
 const body=ts.transpileModule(fn.getText(src),{compilerOptions:{target:ts.ScriptTarget.Latest}}).outputText;
 const select=new Function(...Object.keys(env),body+';return reviewDiffFile;')(...Object.values(env));
 const target={sessionId:origin.sessionId,line:null,side:'new',basis:'round',reviewPatch:{root:'/repo',baselineId:'base-one',receiptId:'g:one:TurnComplete',text:''}};
 await select(target);await select({...target,reviewPatch:undefined});
 assert.equal(asked.length,1);assert.equal(saved[0].location.anchor.receiptId,target.reviewPatch.receiptId);assert.equal(saved[1].location.anchor,undefined);
});

test('comments from two notifications identify each receipt in the exact agent feedback',()=>{
 const origin=reviewOrigin(record());
 const feedback=id=>({...anchoredLocation,basis:'round',anchor:{...anchoredLocation.anchor,baselineId:'base-one',receiptId:id}});
 const one='g:one:TurnComplete',two='g:two:TurnComplete';
 const text=review.combineReviewComments(origin,[{location:feedback(one),text:'first'},{location:feedback(two),text:'second'}]);
 assert.ok(text.includes(one)&&text.includes(two));assert.throws(()=>review.formatReviewFeedback(origin,feedback('bad\nidentity'),'unsafe'));
 assert.doesNotMatch(review.formatReviewFeedback(origin,anchoredLocation,'manual'),/Notification:/);
});

test('reviewing a new file from a notification survives worktree switching and reopens on the original receipt', async () => {
 const storage=reviewStorage(), panel=feedbackFixture(storage);
 const origin={...panel.props.origin,cwd:'/alias/worktree'}, receiptId='g:turn:TurnComplete';
 const text='@@ -0,0 +1 @@\n+new code\n', path='src/new.ts';
 const baseline={id:'base-one',root:'/physical/worktree',captured_at:1,files:1,skipped:0};
 const invoke=async (name,args) => {
  assert.equal(name,'get_receipt_changes');
  assert.equal(args.session_id,origin.sessionId);
  assert.equal(args.receipt_id,receiptId);
  if(args.path!==null) assert.equal(args.path,path);
  return {baseline,rows:[{path,kind:'added'}],skipped:0,patch:args.path?{path,text}:null};
 };
 const changes=new RunChangesController();
 changes.select(origin.sessionId,origin.cwd,0,receiptId);
 await changes.load(invoke);
 await changes.compare(invoke,changes.report.rows[0].path);
 const point={sessionId:origin.sessionId,path:changes.report.patch.path,line:1,side:'new',basis:'round'};
 const anchor=await review.createReviewAnchor(point,{root:changes.baseline.root,baselineId:changes.baseline.id,receiptId,text:changes.report.patch.text});
 let verification;
 const check=(owner,points,current)=>(verification=review.checkReviewLocations(owner,points,invoke,current));
 Object.assign(panel.props,{origin,location:{...point,anchor},onCheck:check});
 panel.render();typeReview(panel,'review the new code');
 panel.button('Add comment').props.onClick();panel.render();
 selectReview(panel,{...origin,cwd:'/elsewhere',nativeSessionId:'other'});
 assert.doesNotMatch(panel.text(),/review the new code/);panel.cleanup();
 const reopened=feedbackFixture(storage);
 reopened.props.onCheck=check;selectReview(reopened,origin);
 await verification;await reopened.settle();
 assert.equal(reopened.button('Fill original CLI input').props.disabled,false);
 await reopened.button('Fill original CLI input').props.onClick();
 assert.equal(reopened.fills[0][1].anchor.receiptId,receiptId);
 assert.deepEqual(reopened.fills[0][0],origin);
 assert.match(reopened.fills[0][2],/review the new code/);
 reopened.cleanup();
});

test('transactional draft saves reject a competing writer and reload the durable version',async()=>{
 const data=new Map();
 let tail=Promise.resolve();
 const factory={open(){
  const open={result:{
   close(){},
   transaction(_name,mode){
    assert.equal(mode,'readwrite');
    const tx={abort(){changes.clear();},objectStore(){return {
     get(key){
      const request={};
      pending.push(()=>{request.result=data.get(key);request.onsuccess();});
      return request;
     },
     put(value,key){changes.set(key,value);}
    };}};
    const changes=new Map(),pending=[];
    tail=tail.then(()=>{for(const request of pending)request();for(const [key,value] of changes)data.set(key,value);tx.oncomplete();});
    return tx;
   }
  }};
  queueMicrotask(()=>open.onsuccess());
  return open;
 }};
 const storage=reviewStorage();
 const origin=reviewOrigin(record());
 const old={...review.emptyReviewDraft(),origin,location:anchoredLocation,text:'legacy'};
 review.saveReviewDraft(old,storage);
 const loaded=await review.loadBrowserReviewDraft(origin,factory,storage);
 assert.equal(loaded.draft.text,'legacy');
 const results=await Promise.allSettled([
  review.saveBrowserReviewDraft({...old,text:'first'},origin,loaded.version,factory,storage),
  review.saveBrowserReviewDraft({...old,text:'second'},origin,loaded.version,factory,storage)
 ]);
 assert.equal(results[0].status,'fulfilled');
 assert.deepEqual(results[1],{status:'rejected',reason:'review_storage_conflict'});
 assert.equal((await review.loadBrowserReviewDraft(origin,factory,storage)).draft.text,'first');
 assert.equal(review.loadReviewDraft(storage,origin).draft.text,'legacy');
});

test('the browser draft UI queues rapid edits with the last committed version across selection changes',async()=>{
 const storage=reviewStorage(),tail=[];
 const browser={
  loadBrowserReviewDraft:async origin=>review.loadReviewDraft(storage,origin),
  saveBrowserReviewDraft:(draft,origin,version)=>new Promise((resolve,reject)=>tail.push(()=>{
   try{resolve(review.saveReviewDraft(draft,storage,origin,version));}catch(err){reject(err);}
  })),
 };
 const f=feedbackFixture(storage,browser);
 await f.settle();
 const origin=f.props.origin;
 for(const value of ['first','second']){
  f.field().props.onChange({target:{value}});f.render();
  assert.equal(f.field().props.value,value);
 }
 assert.equal(tail.length,1);
 f.props.origin={...origin,sessionId:'selected-b',nativeSessionId:'native-b'};f.render();await f.settle();
 tail.shift()();await f.settle();assert.equal(tail.length,1);
 tail.shift()();await f.settle();
 assert.equal(f.field().props.value,'');
 f.props.origin=origin;f.render();await f.settle();
 assert.equal(f.field().props.value,'second');
 assert.equal(review.loadReviewDraft(storage,origin).draft.text,'second');
 f.cleanup();
});

test('a failed queued worktree write can retry against the panel’s last successful save',async()=>{
 const storage=reviewStorage(),settlements=[];
 const browser={
  loadBrowserReviewDraft:async(origin,_factory,_legacy,worktree)=>review.loadReviewDraft(storage,origin,worktree),
  saveBrowserReviewDraft:(draft,origin,version,_factory,_legacy,worktree)=>new Promise((resolve,reject)=>settlements.push((fail=false)=>{
   try{if(fail)throw 'review_storage_unavailable';resolve(review.saveReviewDraft(draft,storage,origin,version,worktree));}catch(error){reject(error);}
  })),
 };
 const f=feedbackFixture(storage,browser);
 f.props.origin=null;f.props.worktree='/retry-worktree';f.render();await f.settle();
 for(const value of ['first','second','third'])typeReview(f,value);
 settlements.shift()();await f.settle();
 settlements.shift()(true);await f.settle();
 assert.equal(f.field().props.value,'third');
 typeReview(f,'retried');settlements.shift()();await f.settle();
 assert.equal(review.loadReviewDraft(storage,null,'/retry-worktree').draft.text,'retried');
 assert.doesNotMatch(f.text(),/changed in another window/);
 f.cleanup();
});

test('switching to a native target during an unbound write migrates its exact committed source',async()=>{
 const storage=reviewStorage(),settlements=[];
 const browser={
  loadBrowserReviewDraft:async origin=>review.loadReviewDraft(storage,origin),
  saveBrowserReviewDraft:(draft,origin,version)=>new Promise((resolve,reject)=>settlements.push(()=>{
   try{resolve(review.saveReviewDraft(draft,storage,origin,version));}catch(error){reject(error);}
  })),
 };
 const f=feedbackFixture(storage,browser),origin=f.props.origin;
 f.props.origin=null;f.props.location=null;f.render();await f.settle();
 f.field().props.onChange({target:{value:'unbound edit'}});f.render();
 selectReview(f,origin);
 await f.settle();settlements.shift()();await f.settle();
 assert.equal(f.field().props.value,'unbound edit');
 f.button('Bind current native session').props.onClick();f.render();settlements.shift()();await f.settle();
 assert.equal(review.loadReviewDraft(storage,origin).draft.text,'unbound edit');
 assert.equal(review.loadReviewDraft(storage,null).draft.text,'');
 f.cleanup();
});
