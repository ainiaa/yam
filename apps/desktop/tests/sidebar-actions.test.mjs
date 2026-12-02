// Author: Jeff.Liu. Exercise the actual sidebar callbacks and JSX.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import ts from 'typescript';
import {englishUiRead} from './fixtures/english-ui-source.mjs';
import './fixtures/i18n-test-init.mjs';
import * as workspaces from '../src/workspaces.ts';
import {canArchiveSession} from '../src/history.ts';
const source=englishUiRead(fs.readFileSync,new URL('../src/App.tsx',import.meta.url),'utf8');
const tree=ts.createSourceFile('App.tsx',source,ts.ScriptTarget.Latest,true,ts.ScriptKind.TSX),functions=new Map(),buttons=[];
function visit(node){if(ts.isFunctionDeclaration(node)&&node.name)functions.set(node.name.text,node.getText(tree));if(ts.isJsxElement(node)&&node.openingElement.tagName.getText(tree)==='button')buttons.push(node);ts.forEachChild(node,visit);}visit(tree);
function actual(name,bindings){assert.ok(functions.has(name),`missing ${name}`);return new Function(...Object.keys(bindings),ts.transpile(functions.get(name),{target:ts.ScriptTarget.ES2022})+';return '+name)(...Object.values(bindings));}
test('project creation passes the clicked directory rather than the selected project',()=>{
 const button=buttons.find(node=>node.getText(tree).includes('newSession(project.path)'));assert.ok(button,'project session button');
 const paths=[];const render=new Function('Plus','React','project','newSession','starting','t',ts.transpile('return ('+button.getText(tree)+')',{jsx:ts.JsxEmit.React,target:ts.ScriptTarget.ES2022}));
 const view=render("Plus",{createElement:(type,props)=>({type,props})},{name:'Other',path:'/other'},path=>paths.push(path),false,x=>x);view.props.onClick();assert.deepEqual(paths,['/other']);
});
test('removed projects remain hidden even when history reloads, without losing history',()=>{
 const sessions=[{summary:{cwd:'/gone/'}},{summary:{cwd:'/keep'}}];
 assert.deepEqual(workspaces.groupProjects([{path:'/gone',name:'Gone',hidden:true}],sessions).map(p=>p.path),['/keep']);
 assert.equal(sessions.length,2);
 assert.equal(workspaces.isProjects([{path:'/gone',name:'Gone',hidden:'yes'}]),false);
 assert.equal(workspaces.isProjects([{path:'/gone',name:'Gone',hidden:true}]),true);
 assert.equal(workspaces.groupProjects([{path:'/gone',name:'Restored'}],sessions)[0].sessions.length,1);
});
test('project order skips removed groups and re-adding a directory restores it',async()=>{
 const hidden={path:'/gone',name:'Gone',hidden:true},one={path:'/one',name:'One'},two={path:'/two',name:'Two'};
 assert.deepEqual(workspaces.moveProjectAdjacent([one,hidden,two],'/one','down'),[two,hidden,one]);
 let rows=[hidden];
 await actual('saveProject',{isMainWindow:true,projectPath:'/gone',newProjectName:'Restored',projectName:workspaces.projectName,projectKey:workspaces.projectKey,invoke:async()=>{},projectsRef:{current:rows},commitProjects:next=>rows=next,setProjectError:assert.fail,setActiveProject(){},setCollapsedProjects(){},projectDialog:{current:{close(){}}}})();
 assert.equal(rows[0].hidden,false);assert.equal(workspaces.groupProjects(rows,[]).length,1);
});
function projectDeletionFixture(){
 const intent={path:'/one',name:'One'},other={path:'/two',name:'Two'},errors=[],deleted=[];let rows=[intent,other],closed=0;
 const bindings={canArchiveSession,...workspaces,shellWindows:false,isMainWindow:true,projectDeleteRef:{current:intent},projectDeleteBusyRef:{current:false},sessionDeleteBusyRef:{current:false},projectsRef:{current:rows},setProjectDeleteBusy(){},setProjectDeleteError:e=>errors.push(e),setError:e=>errors.push(e),commitProjects:next=>{rows=next;bindings.projectsRef.current=next;},closeProjectDeletion:()=>closed++,setActiveProject(){},setHistory(){},activeProject:'/one',collectProjectDeletionTargets:async()=>[],preflightProjectDeletion:async()=>{},deleteSessionTarget:async target=>deleted.push(target.id),refreshHistory:async()=>{}};
 bindings.deleteProjectTargets=async project=>{for(const target of project.targets)await bindings.deleteSessionTarget(target);};
 return {intent,other,bindings,errors,deleted,get rows(){return rows;},get closed(){return closed;},run:()=>actual('confirmProjectDeletion',bindings)(intent)};
}
function projectArchiveCallbacks(bindings) {
 bindings.projectDeletionBatchSize=20;
 bindings.prepareSessionDeletion??=actual('prepareSessionDeletion',bindings);
 for(const name of ['previewArchiveDeletion','deleteArchiveBatch','preflightProjectDeletion','deleteProjectTargets','deleteSessionTarget']){
  bindings[name]=actual(name,bindings);
 }
}
test('an ended project bypasses archival round trips when the owner can delete it directly',async()=>{
 const h=projectDeletionFixture();
 const targets=Array.from({length:16},(_,i)=>({id:'s-'+i,archived:false,stopBeforeDelete:false,previewId:null}));
 const ids=targets.map(target=>target.id),calls=[];
 let scans=0;
 h.bindings.collectProjectDeletionTargets=async()=>scans++?[]:targets;
 h.bindings.clearDeletedSessionNames=deleted=>h.deleted.push(...deleted);
 h.bindings.invoke=async(name,args)=>{
  calls.push([name,args]);
  if(name==='preview_project_deletion')return args.validateOnly?null:{preview_id:'token',session_ids:ids};
  if(name==='confirm_archive_deletion')return {deleted_ids:ids,complete:true};
  throw Error('Unexpected command '+name);
 };
 h.bindings.prepareSessionDeletion=()=>assert.fail('ended sessions should bypass archive');
 projectArchiveCallbacks(h.bindings);
 await h.run();
 assert.equal(h.closed,1);
 assert.deepEqual(h.deleted,ids);
 assert.deepEqual(calls.map(([name])=>name),['preview_project_deletion','preview_project_deletion','confirm_archive_deletion']);
});
test('project deletion can still use the old owner without skipping archival validation',async()=>{
 const h=projectDeletionFixture(),calls=[];
 const target={id:'s-one',archived:false,stopBeforeDelete:false,previewId:null};
 let scans=0;
 h.bindings.collectProjectDeletionTargets=async()=>scans++?[]:[target];
 h.bindings.clearDeletedSessionNames=ids=>h.deleted.push(...ids);
 h.bindings.prepareSessionDeletion=async row=>{calls.push('archive');row.archived=true;};
 h.bindings.invoke=async(name,args)=>{
  calls.push(name+(args.validateOnly?' validate':''));
  if(name==='preview_project_deletion')return {supported:false};
  if(name==='preview_archive_deletion')return args.validateOnly?null:{preview_id:'token',session_ids:[target.id]};
  return {deleted_ids:[target.id],complete:true};
 };
 projectArchiveCallbacks(h.bindings);
 await h.run();
 assert.deepEqual(calls,['preview_project_deletion validate','archive','preview_archive_deletion validate','preview_archive_deletion','confirm_archive_deletion']);
 assert.equal(h.closed,1);
});
test('a new active session discovered after direct deletion uses the stop and archive flow on reconfirmation',async()=>{
 const h=projectDeletionFixture(),calls=[];
 const ended={id:'s-ended',archived:false,stopBeforeDelete:false,previewId:null};
 const running={id:'s-running',archived:false,stopBeforeDelete:true,previewId:null};
 let scans=0;
 h.bindings.collectProjectDeletionTargets=async()=>[[ended],[running],[running],[]][scans++];
 h.bindings.clearDeletedSessionNames=ids=>h.deleted.push(...ids);
 h.bindings.prepareSessionDeletion=async target=>{calls.push('stop '+target.id);target.archived=true;};
 h.bindings.invoke=async(name,args)=>{
  if(name==='confirm_archive_deletion')return {deleted_ids:[args.previewId],complete:true};
  if(name==='preview_project_deletion'&&args.sessionIds.includes(running.id))throw Error('Session is not eligible for archive');
  return {preview_id:args.sessionIds[0],session_ids:args.sessionIds};
 };
 projectArchiveCallbacks(h.bindings);
 await h.run();
 assert.equal(h.closed,0);
 assert.deepEqual(h.deleted,[ended.id]);
 await h.run();
 assert.deepEqual(calls,['stop '+running.id]);
 assert.deepEqual(h.deleted,[ended.id,running.id]);
 assert.equal(h.closed,1);
});
test('a lost direct batch is recovered before preparing the following batch on retry',async()=>{
 const h=projectDeletionFixture(),calls=[],targets=Array.from({length:21},(_,i)=>({id:'s-'+i,archived:false,stopBeforeDelete:false}));
 const ids=targets.map(t=>t.id);
 let confirm=0,scans=0;
 h.bindings.collectProjectDeletionTargets=async()=>scans++?[]:targets;
 h.bindings.clearDeletedSessionNames=rows=>h.deleted.push(...rows);
 h.bindings.prepareSessionDeletion=async target=>{calls.push('archive '+target.id);target.archived=true;};
 h.bindings.invoke=async(name,args)=>{
  if(name==='confirm_archive_deletion'){
   calls.push('confirm '+args.previewId);
   if(confirm++===0)throw Error('connection lost');
   return {deleted_ids:args.previewId==='first'?ids.slice(0,20):ids.slice(20),complete:true};
  }
  if(confirm>=1&&name==='preview_project_deletion')throw Error('Session has pending notifications');
  return args.validateOnly?null:{preview_id:args.sessionIds.length===20?'first':'last',session_ids:args.sessionIds};
 };
 projectArchiveCallbacks(h.bindings);
 await h.run();
 await h.run();
 assert.deepEqual(calls,['confirm first','confirm first','archive s-20','confirm last']);
 assert.deepEqual(h.deleted,ids);
 assert.equal(h.closed,1);
});
test('16 archived project sessions use one transaction and close before sidebar refresh settles',async()=>{
 const h=projectDeletionFixture(),targets=Array.from({length:16},(_,i)=>({id:'s-'+i,archived:true,previewId:null}));
 const ids=targets.map(target=>target.id),calls=[];
 let scans=0,resolveRefresh;
 h.bindings.collectProjectDeletionTargets=async()=>scans++?[]:targets;
 h.bindings.clearDeletedSessionNames=deleted=>h.deleted.push(...deleted);
 let visible=[...ids,'s-other'].map(session_id=>({summary:{session_id}}));
 h.bindings.setHistory=update=>visible=update(visible);
 h.bindings.refreshHistory=()=>new Promise(resolve=>resolveRefresh=resolve);
 h.bindings.invoke=async(name,args)=>{
  calls.push([name,args]);
  if(name==='preview_archive_deletion')return {preview_id:'token',session_ids:args.sessionIds};
  return {deleted_ids:ids,complete:true};
 };
 projectArchiveCallbacks(h.bindings);
 const finished=h.run();
 await new Promise(setImmediate);
 try{
  assert.deepEqual(calls,[
   ['preview_archive_deletion',{sessionIds:ids,validateOnly:true}],
   ['preview_archive_deletion',{sessionIds:ids}],
   ['confirm_archive_deletion',{previewId:'token'}],
  ]);
  assert.equal(h.closed,1);
  assert.deepEqual(h.deleted,ids);
  assert.deepEqual(visible.map(row=>row.summary.session_id),['s-other']);
 }finally{resolveRefresh?.();await finished;}
});
test('project batches keep an ambiguous confirmation token and never restart a completed batch',async()=>{
 const h=projectDeletionFixture(),targets=Array.from({length:22},(_,i)=>({id:'s-'+i,archived:true,previewId:null}));
 const ids=targets.map(target=>target.id),previews=[],confirmations=[];
 h.bindings.collectProjectDeletionTargets=async()=>confirmations.length===3?[]:targets;
 h.bindings.clearDeletedSessionNames=deleted=>h.deleted.push(...deleted);
 h.bindings.invoke=async(name,args)=>{
  if(name==='preview_archive_deletion'){
   if(args.validateOnly)return;
   previews.push(args.sessionIds);
   return {preview_id:String(previews.length),session_ids:args.sessionIds};
  }
  confirmations.push(args.previewId);
  if(confirmations.length===2)throw Error('connection lost');
  return {deleted_ids:previews[Number(args.previewId)-1],complete:true};
 };
 projectArchiveCallbacks(h.bindings);
 await h.run();
 assert.equal(h.closed,0);
 assert.deepEqual(h.deleted,ids.slice(0,20));
 await h.run();
 assert.deepEqual(previews,[ids.slice(0,20),ids.slice(20)]);
 assert.deepEqual(confirmations,['1','2','2']);
 assert.deepEqual(h.deleted,ids);
 assert.equal(h.closed,1);
});
test('project deletion removes the entry only after all sessions are permanently deleted',async()=>{
 const h=projectDeletionFixture();let scans=0;h.bindings.collectProjectDeletionTargets=async()=>scans++?[]:[{id:'running'},{id:'ended'},{id:'archived'}];
 h.bindings.deleteSessionTarget=async target=>{assert.equal(h.rows.length,2);h.deleted.push(target.id);};
 await h.run();assert.deepEqual(h.deleted,['running','ended','archived']);assert.deepEqual(h.rows,[h.other]);assert.equal(h.closed,1);
});
test('project deletion failures retain the project and reject duplicate or stale confirmation',async()=>{
 const h=projectDeletionFixture();h.bindings.collectProjectDeletionTargets=async()=>[{id:'failed'}];h.bindings.deleteSessionTarget=async()=>{throw Error('disk error');};
 await h.run();assert.equal(h.rows.length,2);assert.equal(h.closed,0);assert.ok(h.errors.some(Boolean));assert.equal(h.bindings.projectDeleteBusyRef.current,false);
 h.bindings.projectDeleteBusyRef.current=true;await h.run();h.bindings.projectDeleteBusyRef.current=false;
 h.bindings.projectsRef.current=[{...h.intent,name:'Renamed'}];await h.run();assert.equal(h.closed,0);
});
test('a session created during project deletion keeps the project available for another confirmation',async()=>{
 const h=projectDeletionFixture();h.bindings.collectProjectDeletionTargets=async()=>[{id:'new'}];await h.run();assert.equal(h.rows.length,2);assert.equal(h.closed,0);
});
test('project deletion requests the exact project inventory once and refuses unrelated directory rows',async()=>{
 const item=(id,cwd)=>({status:'succeeded',summary:{session_id:id,cwd}}),calls=[];
 const targets=await actual('collectProjectDeletionTargets',{canArchiveSession,...workspaces,shellWindows:false,invoke:async(name,args)=>{
  calls.push([name,args]);
  assert.equal(name,'list_project_deletion_sessions');
  return {
   recent:[item('head-elsewhere','/two'),item('old','/one/'),item('new','/one'),item('prefix','/one-other'),item('backslash','/one'+String.fromCharCode(92)),item('space','/one ')],
   archived:[item('archive','/one'),item('archived-elsewhere','/one-other')],
  };
 }})('/one');
 assert.deepEqual(targets.map(t=>[t.id,t.archived]),[['old',false],['new',false],['archive',true]]);
 assert.deepEqual(calls,[['list_project_deletion_sessions',{path:'/one'}]]);
});
test('project deletion preflights the entire target set before calling any delete command',async()=>{
 const h=projectDeletionFixture();
 h.bindings.invoke=async()=>({recent:[
  {summary:{session_id:'safe',cwd:'/one'},status:'succeeded'},
  {summary:{session_id:'busy',cwd:'/one'},status:'needs_attention',ended_at:null},
 ],archived:[]});
 h.bindings.collectProjectDeletionTargets=actual('collectProjectDeletionTargets',h.bindings);
 await h.run();
 assert.deepEqual(h.deleted,[]);
 assert.equal(h.closed,0);
 assert.match(h.errors.at(-1),/cannot be deleted/);
 assert.equal(workspaces.projectDeletionPath('C:\\',true),workspaces.projectDeletionPath('C:/',true));
 assert.notEqual(workspaces.projectDeletionPath('C:\\',true),workspaces.projectDeletionPath('C:',true));
});
test('an unsafe archived target is found before project deletion stops or deletes any session',async()=>{
 const h=projectDeletionFixture(),prepared=[],calls=[];
 h.bindings.collectProjectDeletionTargets=async()=>[{id:'live',archived:false},{id:'unsafe',archived:true}];
 h.bindings.prepareSessionDeletion=async target=>prepared.push(target.id);
 h.bindings.invoke=async (name,args)=>{
  calls.push([name,args]);
  throw Error('Unsafe deletion file');
 };
 projectArchiveCallbacks(h.bindings);
 await h.run();
 assert.deepEqual(calls,[['preview_archive_deletion',{sessionIds:['unsafe'],validateOnly:true}]]);
 assert.deepEqual(prepared,[]);
 assert.deepEqual(h.deleted,[]);
 assert.match(h.errors.at(-1),/Unsafe deletion file/);
});
test('project deletion validates each newly archived session before stopping the next one',async()=>{
 const h=projectDeletionFixture(),prepared=[];
 h.bindings.collectProjectDeletionTargets=async()=>[{id:'damaged',archived:false},{id:'live',archived:false}];
 h.bindings.prepareSessionDeletion=async target=>{prepared.push(target.id);target.archived=true;};
 h.bindings.invoke=async(name,args)=>{
  assert.equal(name,'preview_archive_deletion');
  assert.equal(args.validateOnly,true);
  throw Error('Unsafe deletion file');
 };
 projectArchiveCallbacks(h.bindings);
 await h.run();
 assert.deepEqual(prepared,['damaged']);
 assert.match(h.errors.at(-1),/Unsafe deletion file/);
 assert.equal(h.closed,0);
});
test('project deletion checks archived files and prepares all remaining targets before confirming any deletion',async()=>{
 const h=projectDeletionFixture(),steps=[];
 const live={id:'live',archived:false},saved={id:'saved',archived:true};
 let scans=0;
 h.bindings.collectProjectDeletionTargets=async()=>scans++?[]:[live,saved];
 h.bindings.prepareSessionDeletion=async target=>{steps.push('prepare '+target.id);target.archived=true;};
 h.bindings.invoke=async (name,args)=>{
  if(name==='confirm_archive_deletion'){steps.push('delete live,saved');return {deleted_ids:['live','saved'],complete:true};}
  assert.equal(name,'preview_archive_deletion');
  if(args.validateOnly){steps.push('validate '+args.sessionIds.join(','));return;}
  return {preview_id:'token',session_ids:args.sessionIds};
 };
 h.bindings.clearDeletedSessionNames=()=>{};
 projectArchiveCallbacks(h.bindings);
 await h.run();
 assert.deepEqual(steps,['validate saved','prepare live','validate live','delete live,saved']);
 assert.equal(h.closed,1);
});
test('project deletion revalidates untouched targets after an expired preview without deleting any',async()=>{
 const h=projectDeletionFixture(),targets=[{id:'first',archived:true,previewId:null},{id:'later',archived:true,previewId:null}];
 h.bindings.collectProjectDeletionTargets=async()=>targets;
 let unsafe=false,confirmations=0;
 h.bindings.invoke=async(name,args)=>{
  if(name==='confirm_archive_deletion'){confirmations++;throw 'Deletion preview expired; preview again';}
  const id=args.sessionIds[0];
  if(args.validateOnly){
   if(unsafe&&args.sessionIds.includes('later'))throw Error('Unsafe deletion file');
   return;
  }
  return {preview_id:id,session_ids:args.sessionIds};
 };
 h.bindings.prepareSessionDeletion=async()=>{};
 projectArchiveCallbacks(h.bindings);
 await h.run();
 assert.equal(h.intent.pendingBatch.previewId,null);
 unsafe=true;
 await h.run();
 assert.equal(confirmations,1);
 assert.match(h.errors.at(-1),/Unsafe deletion file/);
});
function deletionFixture(invoke){const target={id:'s-one',title:'One',archived:false,previewId:null};const calls=[],deleted=[],errors=[];let closed=0;
 const bindings={canArchiveSession,sessionDeleteRef:{current:target},sessionDeleteBusyRef:{current:false},projectDeleteBusyRef:{current:false},isMainWindow:true,setSessionDeleteBusy(){},setTimeout:callback=>callback(),setSessionDeleteError:e=>errors.push(e),invoke:async(name,args)=>{calls.push([name,args]);if(name==='get_session'){const value=await invoke(name,args);return value??{summary:{session_id:args.sessionId},status:'succeeded',agent:{inbox:[]}};}return invoke(name,args);},clearDeletedSessionNames:ids=>deleted.push(...ids),refreshHistory:async()=>calls.push(['refresh']),closeSessionDeletion:()=>closed++};
 bindings.prepareSessionDeletion=target=>actual('prepareSessionDeletion',bindings)(target);
 bindings.previewArchiveDeletion=actual('previewArchiveDeletion',bindings);
 bindings.deleteArchiveBatch=actual('deleteArchiveBatch',bindings);
 bindings.deleteSessionTarget=target=>actual('deleteSessionTarget',bindings)(target);return {target,bindings,calls,deleted,errors,get closed(){return closed;},run:()=>actual('confirmSessionDeletion',bindings)()};}
test('session deletion uses the captured ID, confirms its exact preview, and cleans actual IDs only',async()=>{
 const h=deletionFixture(async name=>name==='preview_archive_deletion'?{preview_id:'token',session_ids:['s-one']}:name==='confirm_archive_deletion'?{deleted_ids:['s-one'],complete:true,issues:[]}:null);
 await h.run();assert.deepEqual(h.deleted,['s-one']);assert.equal(h.closed,1);assert.deepEqual(h.calls.filter(([name])=>name!=='get_session').slice(0,3),[['archive_session',{sessionId:'s-one'}],['preview_archive_deletion',{sessionIds:['s-one']}],['confirm_archive_deletion',{previewId:'token'}]]);
});
test('recovered sessions can be archived and deleted after acknowledging their pending receipt',async()=>{
 const h=deletionFixture(async name=>name==='get_session'?{status:'needs_attention',ended_at:1,notification_pending:true}:name==='preview_archive_deletion'?{preview_id:'token',session_ids:['s-one']}:name==='confirm_archive_deletion'?{deleted_ids:['s-one'],complete:true}:null);
 await h.run();
 assert.deepEqual(h.deleted,['s-one']);
 assert.deepEqual(h.calls.find(([name])=>name==='acknowledge_notification'),['acknowledge_notification',{sessionId:'s-one',expectedStatus:'needs_attention'}]);
 assert.equal(h.calls.some(([name])=>name==='stop_session'),false);
});
test('partial deletion retains the token for retry and never removes undeleted sessions',async()=>{
 let complete=false;const h=deletionFixture(async name=>name==='preview_archive_deletion'?{preview_id:'token',session_ids:['s-one']}:name==='confirm_archive_deletion'?{deleted_ids:complete?['s-one']:[],complete,issues:['pending']}:null);
 await h.run();assert.deepEqual(h.deleted,[]);assert.equal(h.closed,0);assert.equal(h.target.previewId,'token');complete=true;await h.run();assert.deepEqual(h.deleted,['s-one']);assert.equal(h.calls.filter(([name])=>name==='archive_session').length,1);
});
test('archive failure, unrelated preview and reentrant clicks cannot delete another session',async()=>{
 for(const mode of ['archive','preview']){const h=deletionFixture(async name=>{if(name==='get_session')return null;if(mode==='archive')throw Error('Session has pending notifications');return {preview_id:'wrong',session_ids:['s-other']};});await h.run();assert.deepEqual(h.deleted,[]);assert.equal(h.closed,0);assert.equal(h.calls.some(([name])=>name==='confirm_archive_deletion'),false);assert.ok(h.errors.some(Boolean));}
 const h=deletionFixture(()=>assert.fail('busy'));h.bindings.sessionDeleteBusyRef.current=true;await h.run();assert.deepEqual(h.calls,[]);
});
test('delete dialogs are mounted before showModal and project deletion includes derived groups',()=>{
 const dialogs=[];function scan(node){if(ts.isJsxElement(node)&&node.openingElement.tagName.getText(tree)==='dialog'&&/ref=\{(?:projectDeleteDialog|sessionDeleteDialog)\}/.test(node.getText(tree)))dialogs.push(node);ts.forEachChild(node,scan);}scan(tree);
 assert.equal(dialogs.length,2);for(const dialog of dialogs)assert.ok(!ts.isBinaryExpression(dialog.parent));
 const button=buttons.find(node=>node.getText(tree).includes('deleteProject(project)'));assert.ok(!ts.isBinaryExpression(button.parent));
});
test('running sessions open a confirmation and cancellation never mutates history',()=>{
 const shown=[],errors=[];const state={canArchiveSession,isMainWindow:true,sessionDeleteBusyRef:{current:false},projectDeleteBusyRef:{current:false},selectedRecord:{current:null},setError:e=>errors.push(e),sessionDeleteRef:{current:null},setSessionDelete:v=>shown.push(v),setSessionDeleteError(){},sessionDeleteDialog:{current:{showModal(){}}},titleFor:()=> 'One'};
 actual('beginSessionDeletion',state)({summary:{session_id:'s-one'},status:'running'});assert.equal(shown.length,1);assert.equal(shown[0].stopBeforeDelete,true);assert.equal(errors.length,0);
 actual('beginSessionDeletion',state)({summary:{session_id:'s-one'},status:'stopped'});assert.equal(shown.length,2);assert.equal(shown[1].stopBeforeDelete,false);
 const commands=[];actual('closeSessionDeletion',{...state,setSessionDelete:()=>{},sessionDeleteDialog:{current:{close(){}}},invoke:async name=>commands.push(name)})();assert.equal(state.sessionDeleteRef.current,null);assert.deepEqual(commands,[]);
});
test('lost deletion reply retries the same token and rejects unrelated result IDs',async()=>{
 let attempts=0;const h=deletionFixture(async name=>{if(name==='preview_archive_deletion')return {preview_id:'token',session_ids:['s-one']};if(name==='confirm_archive_deletion'){if(attempts++===0)throw Error('connection lost');return {deleted_ids:['s-one'],complete:true,issues:[]};}});
 await h.run();assert.equal(h.target.previewId,'token');await h.run();assert.deepEqual(h.deleted,['s-one']);assert.equal(h.calls.filter(([name])=>name==='preview_archive_deletion').length,1);
 const wrong=deletionFixture(async name=>name==='get_session'?null:name==='preview_archive_deletion'?{preview_id:'token',session_ids:['s-one']}:{deleted_ids:['s-other'],complete:true,issues:[]});await wrong.run();assert.deepEqual(wrong.deleted,[]);assert.equal(wrong.closed,0);
});
test('session actions live in a context menu instead of inline buttons',()=>{
 assert.ok(source.includes('onContextMenu={event=>{event.preventDefault();'));
 assert.ok(source.includes('role="menu"'));
 assert.ok(!source.includes('className="session-pin"'));
});
test('delete confirmation has dedicated spacing and an accessible description',()=>{
 assert.ok(source.includes('className="app-dialog session-delete-dialog confirmation-dialog"'));
 assert.ok(source.includes('aria-describedby="session-delete-description"'));
 assert.ok(source.includes('className="dialog-body"'));
});
test('session context menu stays inside the window and focuses its first action',()=>{
 let focused=0;const actions={style:{},offsetWidth:180,offsetHeight:90,querySelector:()=>({focus:()=>focused++})};
 const menu={open:false,querySelector:()=>actions},row={parentElement:{querySelector:()=>menu}};
 const open=actual('openSessionMenu',{window:{innerWidth:800,innerHeight:600}});
 open(row,795,595);assert.equal(menu.open,true);assert.deepEqual(actions.style,{left:'612px',top:'502px'});assert.equal(focused,1);
 open(row,-10,-10);assert.deepEqual(actions.style,{left:'8px',top:'8px'});
 open({parentElement:null},10,10);menu.querySelector=()=>null;open(row,10,10);assert.equal(focused,2);
});


test('project and workspace action menus stay in the window and open above a bottom anchor',()=>{
 for(const [anchor,expectedTop] of [[{top:100,bottom:128,right:220},134],[{top:700,bottom:728,right:220},434]]){
  const actions={offsetWidth:232,offsetHeight:260,style:{}};
  actual('positionProjectMenu',{window:{innerWidth:800,innerHeight:760}})({open:true,getBoundingClientRect:()=>anchor,querySelector:()=>actions});
  assert.equal(actions.style.left,'8px');assert.equal(actions.style.top,expectedTop+'px');
 }
});

function activeDeletionFixture(options={}){
 let reads=0,archives=0;
 const h=deletionFixture(async(name,args)=>{
  if(name==='get_session'){reads++;return {summary:{session_id:'s-one'},status:options.neverStops?'running':reads<3?'running':'stopped',notification_pending:!!options.pending,agent:{inbox:options.agent?[{id:'receipt-one',revision:7,read:false,delivery:'pending'}]:[]}};}
  if(name==='stop_session'&&options.stopFailure)throw Error('Stop failed');
  if(name==='read_agent_receipt')options.agent=false;
  if(name==='archive_session'){if(options.agent)throw Error('Session has pending notifications');archives++;if(options.finalizing&&archives===1)throw 'Session is still finalizing';}
  if(name==='acknowledge_notification'&&options.ackFailure)throw Error('Acknowledgement failed');
  if(name==='preview_archive_deletion')return {preview_id:'token',session_ids:['s-one']};
  if(name==='confirm_archive_deletion')return {deleted_ids:['s-one'],complete:true,issues:[]};
 });h.target.stopBeforeDelete=true;return h;
}
test('confirmed active deletion stops only the captured session and waits before archiving',async()=>{
 const h=activeDeletionFixture({finalizing:true,pending:true});await h.run();
 assert.equal(h.closed,1);assert.deepEqual(h.deleted,['s-one']);
 assert.deepEqual(h.calls.filter(([n])=>n==='stop_session'),[['stop_session',{sessionId:'s-one'}]]);
 assert.ok(h.calls.findIndex(([n])=>n==='stop_session')<h.calls.findIndex(([n])=>n==='archive_session'));
 assert.equal(h.calls.filter(([n])=>n==='archive_session').length,2);
 assert.deepEqual(h.calls.find(([n])=>n==='acknowledge_notification'),['acknowledge_notification',{sessionId:'s-one',expectedStatus:'stopped'}]);
});
test('stop failure or stop timeout preserves the session without archive or deletion',async()=>{
 for(const options of [{stopFailure:true},{neverStops:true},{pending:true,ackFailure:true}]){
  const h=activeDeletionFixture(options);await h.run();assert.equal(h.closed,0);assert.deepEqual(h.deleted,[]);assert.equal(h.target.archived,false);assert.ok(h.errors.some(Boolean));assert.equal(h.calls.some(([n])=>n==='archive_session'||n==='confirm_archive_deletion'),false);assert.equal(h.bindings.sessionDeleteBusyRef.current,false);
 }
});
test('natural completion before confirmation skips stopping and double clicks share one deletion',async()=>{
 const h=activeDeletionFixture();const previous=h.bindings.invoke;h.bindings.invoke=async(name,args)=>name==='get_session'?{summary:{session_id:'s-one'},status:'succeeded'}:previous(name,args);
 const first=h.run();await h.run();await first;assert.equal(h.closed,1);assert.equal(h.calls.some(([n])=>n==='stop_session'),false);assert.equal(h.calls.filter(([n])=>n==='confirm_archive_deletion').length,1);
});
test('active and recovered sessions can be deleted in the sidebar, and active deletion warns before stopping',()=>{
 const button=buttons.find(node=>node.getText(tree).includes('beginSessionDeletion(record)'));assert.ok(button);const render=new Function('React','record','beginSessionDeletion','t','Trash2','canArchiveSession',ts.transpile('return ('+button.getText(tree)+')',{jsx:ts.JsxEmit.React,target:ts.ScriptTarget.ES2022}));
 const disabled=(status,ended_at)=>render({createElement:(type,props)=>({type,props})},{status,ended_at},()=>{},x=>x,'Trash2',canArchiveSession).props.disabled;
 for(const status of ['starting','running','stopped'])assert.equal(disabled(status,null),false);
 assert.equal(disabled('needs_attention',1),false);
 assert.equal(disabled('needs_attention',null),true);
 assert.match(source,/Stop and delete/);assert.match(source,/will be stopped before/);
});

test('confirmed deletion acknowledges only its own unread Agent receipts before archiving',async()=>{
 const h=activeDeletionFixture({agent:true});await h.run();assert.equal(h.closed,1);
 assert.deepEqual(h.calls.find(([n])=>n==='read_agent_receipt'),['read_agent_receipt',{sessionId:'s-one',receipt:'receipt-one',revision:7}]);
});

test('ended session deletion clears unread receipts and pending notification before archive',async()=>{
 const h=deletionFixture(async name=>name==='get_session'?{summary:{session_id:'s-one'},status:'succeeded',notification_pending:true,agent:{inbox:[{id:'unread',revision:4,read:false,delivery:'pending'}]}}:name==='preview_archive_deletion'?{preview_id:'token',session_ids:['s-one']}:name==='confirm_archive_deletion'?{deleted_ids:['s-one'],complete:true}:null);
 await h.run();assert.equal(h.closed,1);assert.ok(h.calls.findIndex(([n])=>n==='read_agent_receipt')<h.calls.findIndex(([n])=>n==='archive_session'));assert.ok(h.calls.some(([n])=>n==='acknowledge_notification'));
});

test('expired deletion preview can be regenerated on retry',async()=>{
 let attempts=0;const h=deletionFixture(async name=>name==='preview_archive_deletion'?{preview_id:'token',session_ids:['s-one']}:name==='confirm_archive_deletion'?(attempts++===0?Promise.reject('Deletion preview expired; preview again'):{deleted_ids:['s-one'],complete:true}):null);
 await h.run();assert.equal(h.target.previewId,null);await h.run();assert.equal(h.closed,1);assert.equal(h.calls.filter(([n])=>n==='preview_archive_deletion').length,2);
});
test('project deletion retry keeps the token after a partially completed batch',async()=>{
 const h=projectDeletionFixture();let scans=0,attempts=0;
 h.bindings.collectProjectDeletionTargets=async()=>scans++?[]:[{id:'a',archived:true},{id:'b',archived:true}];
 h.bindings.invoke=async(name,args)=>name==='preview_archive_deletion'?{preview_id:'token',session_ids:args.sessionIds}:attempts++===0?{deleted_ids:['a'],complete:false}:{deleted_ids:['a','b'],complete:true};
 h.bindings.clearDeletedSessionNames=ids=>h.deleted.push(...ids);
 projectArchiveCallbacks(h.bindings);
 await h.run();assert.deepEqual(h.deleted,['a']);assert.equal(h.closed,0);assert.equal(h.intent.pendingBatch.previewId,'token');
 await h.run();assert.deepEqual([...new Set(h.deleted)],['a','b']);assert.equal(h.closed,1);
});
test('project storage failure preserves retry and cancel while deleting keeps intent',async()=>{
 const h=projectDeletionFixture();h.bindings.commitProjects=()=>{throw Error('storage');};await h.run();assert.equal(h.closed,0);assert.equal(h.rows.length,2);
 const ref={current:h.intent};let closed=0;
 const bindings={projectDeleteBusyRef:{current:true},projectDeleteRef:ref,setProjectDelete(){},projectDeleteDialog:{current:{close:()=>closed++}}};
 actual('closeProjectDeletion',bindings)();assert.equal(ref.current,h.intent);bindings.projectDeleteBusyRef.current=false;actual('closeProjectDeletion',bindings)();assert.equal(ref.current,null);assert.equal(closed,1);
});

test('sidebar offers a direct action for the state of each local session',()=>{
 const action=actual('sidebarWorkflowAction',{});
 const row=(id,phase,status='running')=>({summary:{session_id:id,cwd:'/worktrees/'+id,adapter:'claude'},status,agent:{phase,integration:'connected'}});
 assert.equal(action(row('a','working'),true),'');
 assert.equal(action(row('r','needs_attention'),true),'Review task changes');
 assert.equal(action(row('b','needs_permission'),true),'Review approval');
 assert.equal(action(row('c','response_finished'),true),'Review round changes');
 assert.equal(action(row('d','needs_attention','needs_attention'),true),'Open recovery');
 assert.equal(action(row('a','working'),false),'Reconnect background');
 assert.equal(action(row('s','idle','succeeded'),true),'Review recorded output');
});
test('sidebar actions use the clicked session and abandon superseded lookups',async()=>{
 const calls=[],detailVersion={current:1},attentionOperation={current:0},ownerConnectionAvailable={current:{available:true,version:5}};
 let next;
 const bindings={terminalMounted:{current:true},detailVersion,attentionOperation,ownerConnectionAvailable,
  invoke:(name,args)=>{calls.push([name,args.sessionId]);return new Promise(resolve=>next=resolve);},
  openInboxReceipt:(...args)=>calls.push(['open',args[0].summary.session_id,args[1].id,args[3]]),
  setError:()=>{},closeInbox:()=>{},openSession:(id)=>{calls.push(['inspect',id]);return false;},
  sidebarWorkflowAction:actual('sidebarWorkflowAction',{}),reconnectBackground:async()=>{},showConversation:()=>{}};
 const open=actual('openSidebarWorkflow',bindings);
 const row={summary:{session_id:'s-other',cwd:'/wt',adapter:'codex'},status:'running',agent:{phase:'response_finished',integration:'connected'}};
 const entry={id:'g:t:done',kind:'response_finished',turn_id:'t',revision:9};
 const fresh={...row,summary:{...row.summary,launch:{adapter:'codex'}},agent:{...row.agent,generation:'g',turn_id:'t',inbox:[entry]}};
 const first=open(row,'Review round changes');next(fresh);await first;
 assert.deepEqual(calls,[['get_session','s-other'],['open','s-other',entry.id,'changes']]);
 const late=open(row,'Review round changes');detailVersion.current++;next(fresh);await late;
 assert.equal(calls.filter(c=>c[0]==='open').length,1);
 const wrong=open(row,'Review round changes');next({...fresh,summary:{...fresh.summary,session_id:'other'}});await wrong;
 assert.equal(calls.filter(c=>c[0]==='open').length,1);
});
test('sidebar approval opens only the same native request after attaching; recovery inspects only the target',async()=>{
 const receipt={id:'g:t:PermissionRequest:3',revision:3,turn_id:'t',permission_key:'p',kind:'needs_permission'};
 const fresh={summary:{session_id:'s',launch:{adapter:'claude'}},status:'running',
  agent:{generation:'g',turn_id:'t',phase:'needs_permission',integration:'connected',permission_keys:['p'],inbox:[receipt]}};
 const sessionId={current:null},selectedRecord={current:null},owner={current:{version:1,available:true}};
 let after=fresh;const opened=[],views=[],calls=[];
 const bindings={terminalMounted:{current:true},detailVersion:{current:1},attentionOperation:{current:0},
  ownerConnectionAvailable:owner,sessionId,selectedRecord,setError:()=>{},setInboxOpen:()=>{},
  invoke:async name=>{calls.push(name);return fresh;},hasProcessConversation:()=>true,showConversation:value=>views.push(value),
  openSession:async(id,_,valid,recorded)=>{if(!valid())return false;opened.push([id,recorded]);sessionId.current=id;selectedRecord.current=after;return true;},
  reconnectBackground:async()=>{calls.push('reconnect');owner.current={version:2,available:true};}};
 const open=actual('openSidebarWorkflow',bindings);
 await open(fresh,'Review approval');
 assert.deepEqual(views,[true]);assert.deepEqual(calls,['get_session']);
 after={...fresh,agent:{...fresh.agent,turn_id:'next',permission_keys:[]}};
 await open(fresh,'Review approval');assert.deepEqual(views,[true]);
 Object.assign(owner.current,{available:false});await open(fresh,'Reconnect background');
 assert.deepEqual(opened.at(-1),['s',true]);assert.deepEqual(views,[true,false]);
});

test('opening the result from a frozen receipt shows live managed messages or the retained terminal output',()=>{
 for(const [selectedReceipt,sessionStatus,managed,expected] of [
  ['g:one:TurnComplete','running',true,['close',true]],
  ['g:one:TurnComplete','running',false,['close',false]],
  ['g:one:TurnComplete','stopped',true,['close',false]],
  [undefined,'running',true,['logs']],
 ]){
  const actions=[];
  const open=actual('openChangeOutput',{
   selectedReceipt,sessionStatus,session:{launch:{}},hasProcessConversation:()=>managed,
   terminalStatuses:new Set(['stopped']),setLogSearchOpen:()=>actions.push('logs'),
   closeProjectTools:()=>actions.push('close'),showConversation:value=>actions.push(value),
  });
  open();
  assert.deepEqual(actions,expected);
 }
 assert.match(source,/onReviewOutput=\{openChangeOutput\}/);
});
