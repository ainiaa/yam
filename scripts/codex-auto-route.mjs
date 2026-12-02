#!/usr/bin/env node
// Author: Jeff.Liu.
import {createHash,randomUUID} from 'node:crypto';
import {access,lstat,mkdir,mkdtemp,stat,open as openFile,readFile,readdir,realpath,rm,rmdir,writeFile} from 'node:fs/promises';
import {constants,fsyncSync,renameSync} from 'node:fs';
import {homedir} from 'node:os';
import {basename,dirname,isAbsolute,join,resolve,sep} from 'node:path';
import {pathToFileURL} from 'node:url';
import {parseArgs,isDeepStrictEqual} from 'node:util';
import {spawn} from 'node:child_process';
import {addAbortListener,once} from 'node:events';
import {connect} from 'node:net';
import {createNativeRelay} from './codex-native-routing.mjs';
import {serveControls} from '../apps/desktop/src-tauri/pi/control.mjs';
import {turnExecution} from '../apps/desktop/src-tauri/pi/conversation.mjs';
import {discoverAgents,executeAgent,isNativeSessionId,runProcess,validateAgentPrompt} from '../apps/desktop/src-tauri/pi/agent-executor.mjs';
import {failureOf} from '../apps/desktop/src-tauri/pi/failure.mjs';
import {efforts} from '../apps/desktop/src-tauri/pi/policy.mjs';
import {
 backupKeys,classifierPrompt,classifyCandidates,classifyWithRules,defaultTierRules,needsWorkflowClassification,orderedExecutionCandidates,routeFacts,selectExecutionRule,routingPreview,workflowRequest,
} from '../apps/desktop/src-tauri/pi/task-rules.mjs';
import {openCodexThread,codexConnectionArgs,mixedCodexProvider,resumeCodexConnection} from './codex-route-app-server.mjs';
import {codexModelRequirements,readCodexPolicy,validateCodexModelCatalog,validateCodexPolicy} from '../apps/desktop/src-tauri/pi/codex-route-config.mjs';

const tiers=['small','medium','strong'];
const enumerated=values=>({type:'string',enum:values});
const factProperties={
 intent:enumerated(['new','continue','unknown']),
 task:enumerated(defaultTierRules.rules.map(rule=>rule.task)),
 context:enumerated(['independent','dependent','insufficient']),
 action:enumerated(['none','read','write','external','unknown']),
 depth:enumerated(['normal','deep']),
 uncertain:{type:'boolean'},readOnly:{type:'boolean'},
 requires:{type:'array',items:enumerated(['text','files','image_input','image_generation'])},
};
const factsSchema={type:'object',properties:factProperties,required:Object.keys(factProperties),additionalProperties:false};
const stickyFields=['cwd','runtimeWorkspaceRoots','approvalPolicy','approvalsReviewer','sandboxPolicy','permissions','disabledPluginIds','serviceTier','summary','collaborationMode','environments'];
const canShareNativeHome=connection=>connection?.native||connection?.gateway;

// The same facts and continuation rule used by Pi; native Codex retains the thread.
export function createCodexTurnRouter({config,connectionName,models,classify,switchConnection,loadCatalog,beforeDispatch,beginDispatch,cancelDispatch,cwd,initial={},save=async()=>{},onSaved=()=>{}}){
 let state={v:2,status:'idle',requestId:null,enabled:true,name:'',policyId:null,...initial,connectionName,config:readCodexPolicy(JSON.stringify(config))};
 let preDispatch=null,submitting=false,applying=null,priorSubmission=null;
 let recoveringSwitch=!!initial.connectionSwitch,pendingSettings=null,policyFailure=null;
 const settings={};
 function rememberSettings(source,patch=false){
  // Native turn requests use null to inherit; only serviceTier supports an explicit null reset.
  for(const key of stickyFields)if(Object.prototype.hasOwnProperty.call(source,key)&&(!patch||source[key]!=null||key==='serviceTier'&&source[key]===null))settings[key]=source[key];
  if(source.sandbox&&typeof source.sandbox==='object')settings.sandboxPolicy=source.sandbox;
  if(source.activePermissionProfile!==undefined)settings.permissions=source.activePermissionProfile?.id?.startsWith(':')?null:source.activePermissionProfile?.id??null;
  else if(source.sandboxPolicy&&!source.permissions)settings.permissions=null;
 }
 const acceptSettings=()=>{if(pendingSettings)rememberSettings(pendingSettings,true);pendingSettings=null;};
 const starts=new Map();let writes=Promise.resolve(),activeRequestId=null,recoveryHistory=null;
 const earlyTurnEvents=new Map(),terminalStatuses=['completed','interrupted','failed'];
 const pendingReply=()=>activeRequestId!==null&&state.status==='pending'&&state.requestId===activeRequestId;
 const rememberEarlyTurnEvent=(id,change)=>{
  if(!pendingReply()||!id||id===state.pendingAfterTurnId)return;
  // The owner allows 1024 turns per session. Preserve evidence already seen while waiting for the reply.
  if(!earlyTurnEvents.has(id)&&earlyTurnEvents.size>=1025)return;
  earlyTurnEvents.set(id,{...earlyTurnEvents.get(id),...change});
 };
 const reroutedModel=(model,prior)=>{
  const original=prior?.original??(prior&&!prior.rerouted?{model:prior.model,effort:prior.effort}:null);
  return {nativeModel:{model,effort:null},dispatched:{model:connectionName+'/'+model,effort:'unknown',rerouted:true,...original?{original}:{}}};
 };
 const checkPending=next=>{
  if(next===null||next===undefined)return;
  if(!next||typeof next!=='object'||Array.isArray(next))throw Error('Invalid routing strategy');
  if(Object.keys(next).length===0)return;
  if(typeof next.config!=='string'||typeof next.name!=='string'||!next.name.trim()||next.name.length>80||typeof next.id!=='string'||Object.keys(next).some(key=>!['config','name','id'].includes(key)))throw Error('Invalid routing strategy');
  const checked=readCodexPolicy(next.config);
  const policy=state.config;
  if(!sameNativeConnection(policy,checked,connectionName)||policy.respectSystemProxy!==checked.respectSystemProxy||switchConnection&&
   !isDeepStrictEqual(policy.connections,checked.connections))throw Error('The strategy changes a prepared Codex connection; start a new session');
 };
 checkPending(state.pendingPolicy);
 const enqueue=operation=>{
  const write=writes.then(operation);
  writes=write.catch(()=>{});
  return write;
 };
 const persist=async changes=>{
  const snapshot={...state,...changes};
  await save(structuredClone(snapshot));state=snapshot;
 };
 const publish=changes=>enqueue(async()=>{await persist(typeof changes==='function'?changes(state):changes);onSaved();});
 // Retry the same observed response once if its durable write fails.
 const publishReply=async changes=>{try{await publish(changes);}catch{await publish(changes);}};
 const busy=()=>submitting||!!state.connectionSwitch||['pending','working','unknown'].includes(state.status);
 const canUseConnection=(entry,active)=>entry.name===connectionName||!!switchConnection&&canShareNativeHome(active)&&canShareNativeHome(entry);
 function settle(){
  if(busy()||!state.pendingPolicy)return;
  if(!applying)applying=(async()=>{
   while(!busy()&&state.pendingPolicy){
    const requested=state.pendingPolicy;
    let config,catalog,error=null;
    try{
     if(requested.config){
      config=readCodexPolicy(requested.config);
      const workspace=settings.cwd??cwd;
      catalog=await loadCatalog(config,workspace);
      const {connections}=validateCodexPolicy(config);
      const usable=[...connections.values()].filter(entry=>canUseConnection(entry,connections.get(connectionName))).map(entry=>entry.name);
      validateCodexModelCatalog(config,catalog.models,catalog.checkedConnections,usable,workspace);
     }
    }catch(reason){error=reason.message;}
    await enqueue(async()=>{
     if(busy()||state.pendingPolicy!==requested)return;
     const changes={pendingPolicy:null,error};
     if(!error){
      changes.enabled=!!config;
      if(config){
       Object.assign(changes,{config,name:requested.name,policyId:requested.id});
       if(!isDeepStrictEqual(state.config,config))Object.assign(changes,{previous:null,previousPrompt:''});
      }
     }
     await persist(changes);
     policyFailure=error?{message:error}:null;
     if(!error&&catalog)models=[...catalog.models,...models.filter(model=>!catalog.checkedConnections.includes(model.key.split('/',1)[0]))];
     onSaved();
    });
   }
  })().finally(()=>{applying=null;});
  return applying;
 }
 const recover=async turn=>{
  if(!turn||!['completed','interrupted','failed','inProgress'].includes(turn.status))return false;
  if(state.turnId&&turn.id===state.turnId){await publish({status:turn.status==='inProgress'?'working':turn.status});return true;}
  if(!state.turnId&&state.pendingAfterTurnId!==undefined&&turn.id!==state.pendingAfterTurnId){
   // History confirms the turn status. Resume settings do not establish which model ran it.
   await publish({status:turn.status==='inProgress'?'working':turn.status,turnId:turn.id,requestId:null,pendingRoute:null,previous:null,previousPrompt:'',decision:null,dispatched:null,error:null,turnModelUnconfirmed:true});return true;
  }
  return false;
 };
 return {
  get state(){return structuredClone(state);},
  get models(){return models;},
  setDesktopOption(option,value){return enqueue(async()=>{
   if(!state.enabled||busy()||preDispatch||state.pendingPolicy)throw Error('Codex routing is busy');
   const config={...state.config,[option]:value};
   if(option==='model')config.effort='auto';
   await persist({config:readCodexPolicy(JSON.stringify(config)),previous:null,previousPrompt:''});
   onSaved();
  });},
  async preview(text,{signal}={}){
   if(typeof text!=='string'||!text.trim()||text.length>4000)throw Error('Invalid preview input');
   if(!state.enabled||preDispatch||busy())throw Error('Wait for the current task to finish before previewing routing');
   const policy=structuredClone(state.config),{rules}=validateCodexPolicy(policy),manual=workflowRequest(text);
   const prompt=manual?.text??text,started=Date.now();
   const fixed=policy.model&&policy.model!=='auto'?policy.model:null;
   const fixedEffort=policy.effort&&policy.effort!=='auto'?policy.effort:null;
   const workspace=settings.cwd??cwd;
   const classified=fixed&&fixedEffort&&!needsWorkflowClassification(rules,workspace,manual?.workflow)?{answer:null,source:'fixed',cost:0}:
    await classifyWithRules({rules,prompt,firstTextTurn:true,signal},
     task=>classify({policy,prompt,previousPrompt:'',previous:null,signal,...task?{task}:{}}));
   signal?.throwIfAborted();
   return routingPreview(rules,{latencyMs:Date.now()-started,...classified},{cwd:workspace,
    configuredKeys:tier=>policy.executionGroups.map(group=>group[tier]),fixed,fixedEffort,workflow:manual?.workflow,collaboration:false});
  },
  settlePolicy:settle,
  filterEvent(message){
   const params=message.params;
   return !state.connectionSwitch||params?.threadId!==state.threadId||
    !(message.method==='thread/closed'||message.method==='thread/status/changed'&&['idle','notLoaded'].includes(params.status?.type));
  },
  setPolicy(next){const checked=readCodexPolicy(JSON.stringify(next));if(!isDeepStrictEqual(state.config,checked))state={...state,config:checked,previous:null,previousPrompt:''};},
  queuePolicy(next,checkRevision=()=>{}){return enqueue(async()=>{
   checkRevision();checkPending(next);await persist({pendingPolicy:next});onSaved();
  });},
  async acknowledgeLifecycle(marker){await publish({lifecycleAcknowledged:marker});},
  async unknownDesktopDispatch(id){
   if(!pendingReply()||activeRequestId!==id)return;
   await publishReply({status:'unknown',error:'Codex delivery could not be confirmed. Check its native history.',requestId:null});
   activeRequestId=null;pendingSettings=null;earlyTurnEvents.clear();
  },
  setEnabled(value){state={...state,enabled:value===true};},
  async request(message,{signal,respond,requestBackend}={}){
   const params=message.params??{};
   if(['thread/start','thread/resume','thread/fork'].includes(message.method)&&params.ephemeral!==true){
    if(state.threadId&&(message.method!=='thread/resume'||params.threadId!==state.threadId))throw Error('Use YAM New session or Continue to change conversations. The current native session is preserved.');
    if(state.connectionSwitch&&!recoveringSwitch)throw Error('Reopen this Codex session after an unconfirmed connection change');
    starts.set(message.id,{method:message.method,threadId:params.threadId,params});return message;
   }
   if(message.method==='thread/turns/list'&&params.threadId===state.threadId){starts.set(message.id,{method:message.method,threadId:params.threadId,cursor:params.cursor??null,descending:params.sortDirection!=='asc'});return message;}
   if(message.method==='turn/interrupt'&&params.threadId===state.threadId&&preDispatch){
    preDispatch.abort(Error('Routing cancelled before task dispatch'));
    respond?.({id:message.id,result:{}});return null;
   }
   if(message.method!=='turn/start'||params.threadId!==state.threadId)return message;
   if(preDispatch||busy())throw Error('Inspect the current Codex turn before starting another task');
   const controller=new AbortController();preDispatch=controller;
   const failureAtSubmission=policyFailure;
   const requestSignal=signal?AbortSignal.any([signal,controller.signal]):controller.signal;
   const waitFor=async operation=>{
    let listener;
    const cancelled=new Promise((_,reject)=>{listener=addAbortListener(requestSignal,()=>reject(requestSignal.reason));});
    try{return await Promise.race([operation,cancelled]);}finally{listener[Symbol.dispose]();}
   };
   let before,changing=false,confirmedConnection=null,reserved=false;
   try{
    requestSignal.throwIfAborted();
    if(beforeDispatch){
     await waitFor(beforeDispatch());
     requestSignal.throwIfAborted();
    }
    if(beginDispatch){
     reserved=true;
     await beginDispatch(params.threadId);
     requestSignal.throwIfAborted();
    }
    const policyCheck=settle();
    if(policyCheck)await waitFor(policyCheck);
    if(policyFailure&&policyFailure!==failureAtSubmission)throw Error(policyFailure.message);
    requestSignal.throwIfAborted();
    if(busy())throw Error('Inspect the current Codex turn before starting another task');
    submitting=true;
    activeRequestId=message.id;recoveryHistory=null;earlyTurnEvents.clear();
    before=structuredClone(state);priorSubmission=before;
    const previous=state.previous;
    if(!state.enabled){
     const model=params.collaborationMode?.settings?.model??params.model??state.nativeModel?.model;
     const effort=params.collaborationMode?.settings?.reasoning_effort??params.effort??state.nativeModel?.effort??null;
     const nativeModel={model,effort:effort==='none'?'off':effort};
     await publish({status:'pending',requestId:message.id,pendingAfterTurnId:state.turnId??state.pendingAfterTurnId,turnId:null,decision:null,dispatched:null,pendingRoute:{previous:null,previousPrompt:'',nativeModel,turnModelUnconfirmed:false},error:null});
     requestSignal.throwIfAborted();pendingSettings=params;return message;
    }
    const current=structuredClone(state.config),{candidate,connections,rules}=validateCodexPolicy(current);
    const input=params.input??[];
    const prompt=input.filter(item=>item.type==='text').map(item=>item.text??'').join('\n');
    requestSignal.throwIfAborted();
    await publish({status:'classifying'});
    const fixed=current.model&&current.model!=='auto'?current.model:null;
    const fixedEffort=current.effort&&current.effort!=='auto'?current.effort:null;
    const firstTextTurn=!previous&&!state.turnId&&state.pendingAfterTurnId===null&&
     input.length===1&&input[0].type==='text'&&!input[0].text_elements?.length;
    const markerText=input.find(item=>item.type==='text')?.text??'';
    const manual=workflowRequest(markerText);
    if(manual&&manual.workflow!=='single')throw Error('This collaboration workflow requires a Pi session');
    const workspace=params.cwd??settings.cwd??cwd;
    const classification=fixed&&fixedEffort&&!needsWorkflowClassification(rules,workspace,manual?.workflow)?{answer:null,source:'fixed'}:
     await classifyWithRules({rules,prompt:manual?.text??markerText,firstTextTurn,signal:requestSignal},
      task=>classify({policy:current,prompt,previousPrompt:state.previousPrompt??'',previous,signal:requestSignal,...task?{task}:{}}));
    requestSignal.throwIfAborted();
    const decision=routeFacts(classification.answer,rules,previous);
    const intent=nativeRouteIntent(decision,classification.answer,rules,previous);
    const imageInput=input.some(item=>['image','localImage'].includes(item.type));
    let continued=!fixed&&intent==='continue'&&previous?.identity?previous:null;
    const restoredImage=!fixed&&imageInput&&intent==='continue'&&!continued&&!!state.turnId;
    if(restoredImage){
     const nativeModel=state.nativeModel;
     const unconfirmed=state.turnModelUnconfirmed??(state.requestId===null&&state.previous===null&&state.decision===null&&state.dispatched===null);
     if(unconfirmed||!nativeModel?.model||nativeModel.effort==null)throw Error('The previous Codex model or reasoning level is unknown; choose a fixed model or start a new task');
     const identity=connectionName+'/'+nativeModel.model;
     const model=tiers.find(role=>current.executionGroups.some(group=>group[role]===identity));
     continued={identity,model,effort:nativeModel.effort};
    }
    const configuredKeys=tier=>current.executionGroups.map(group=>group[tier]).filter(Boolean);
    const execution=selectExecutionRule(rules,classification.answer,decision.selection,{cwd:workspace,
     modelLocked:!!fixed,effortLocked:!!fixedEffort,continuing:intent==='continue',configuredKeys});
    if(!manual&&execution.workflow!=='single')throw Error('This collaboration workflow requires a Pi session');
    let tier=continued?.model??execution.selection.model;
    const tierKeys=fixed?[fixed]:continued?[continued.identity]:configuredKeys(tier);
    const primary=candidate(tierKeys[0]);
    const keys=execution.modelKey?[execution.modelKey]:tierKeys;
    if(execution.modelKey&&candidate(execution.modelKey).billing!==primary.billing)throw Error('Execution rule changes the configured tier billing channel');
    if(classification.source==='local'&&primary.billing==='paid'&&!(fixed&&fixedEffort))throw Error('Classification unavailable; automatic paid dispatch is disabled');
    const keepEffort=restoredImage||rules.v===1&&!classification.answer;
    let effort=fixedEffort??(keepEffort?continued?.effort:undefined)??execution.selection.effort;
    const candidateTiers=imageInput&&!fixed&&!continued&&!execution.modelKey&&(!state.turnId&&!previous||intent==='new')?tiers.slice(tiers.indexOf(tier)):[tier];
    let selected,issue='No compatible execution model';
    for(const candidateTier of candidateTiers){
     const candidates=candidateTier===tier?keys:current.executionGroups.map(group=>group[candidateTier]).filter(Boolean);
     const level=fixedEffort??execution.effort??(candidateTier===tier?effort:efforts[Math.max(efforts.indexOf(effort),efforts.indexOf(rules.fallback.effort))]);
     for(const {model:entry} of orderedExecutionCandidates(candidates[0],candidates.slice(1),candidate,entry=>entry.billing,primary.billing)){
      if(!entry||entry.billing!==primary.billing)continue;
      if(!canUseConnection(entry.connection,connections.get(connectionName))){issue='This task requires another Codex connection; the existing thread is preserved. Start a new routed session for that connection.';continue;}
      const available=models.find(model=>model.key===entry.identity);
      if(!available){issue='Codex model unavailable: '+entry.identity;continue;}
      if(!available.levels.includes(level)){issue='Unsupported reasoning '+level+' for '+entry.identity;continue;}
      if(imageInput&&!available.input?.includes('image')){issue='Selected Codex model does not support image input';continue;}
      selected=entry;tier=candidateTier;effort=level;break;
     }
     if(selected)break;
    }
    if(!selected)throw Error(issue);
    const next={...params,model:selected.model,effort:effort==='off'?'none':effort};
    if(selected.connection.name!==connectionName){
     const sticky=structuredClone(settings);
     if(!sticky.cwd||sticky.approvalPolicy==null||!sticky.approvalsReviewer||!sticky.sandboxPolicy)throw Error('Codex thread permissions are unavailable; connection was not changed');
     for(const key of stickyFields)if(!['sandboxPolicy','permissions'].includes(key)&&next[key]==null&&(key!=='serviceTier'||next[key]===undefined)&&sticky[key]!==undefined)next[key]=sticky[key];
     if(params.permissions==null&&params.sandboxPolicy==null){
      if(sticky.permissions)next.permissions=sticky.permissions;
      else next.sandboxPolicy=sticky.sandboxPolicy;
     }
     await publish({connectionSwitch:{to:selected.connection.name}});
     requestSignal.throwIfAborted();
     changing=true;
     await switchConnection({threadId:state.threadId,connection:selected.connection,model:selected.model,effort,settings:sticky,requestBackend,respond,signal:requestSignal});
     connectionName=selected.connection.name;
     confirmedConnection={connectionName,nativeModel:{model:selected.model,effort}};
     await publish({...confirmedConnection,connectionSwitch:null});
    }
    if(next.collaborationMode?.settings)next.collaborationMode={...next.collaborationMode,settings:{...next.collaborationMode.settings,model:selected.model,reasoning_effort:next.effort}};
    await publish({status:'pending',requestId:message.id,pendingAfterTurnId:state.turnId??state.pendingAfterTurnId,turnId:null,dispatched:null,error:null,pendingRoute:{nativeModel:{model:selected.model,effort},turnModelUnconfirmed:false,previousPrompt:prompt.slice(-4000),
     previous:{v:rules.v,model:tier,effort,identity:selected.identity}},decision:{...decision,selection:execution.selection,model:selected.identity,effort,executionRule:execution.executionRule,workflow:manual?.workflow??execution.workflow,classificationSource:classification.source,classificationRule:classification.classificationRule,classificationTask:classification.classificationTask??classification.answer?.task,classificationAttempts:classification.attempts??[]}});
    requestSignal.throwIfAborted();
    pendingSettings=next;
    return {...message,params:next};
   }catch(error){
    try{
     if(changing&&!confirmedConnection)await publish({status:'unknown',requestId:null,error:'Codex connection change could not be confirmed. Reopen this session before sending another task.'});
     else if(before&&(state.status==='classifying'||state.status==='pending'&&state.requestId===message.id))await publish(current=>({...before,...confirmedConnection,
      connectionSwitch:null,pendingPolicy:current.pendingPolicy,lifecycleAcknowledged:current.lifecycleAcknowledged,requestId:null,error:error.message}));
    }finally{if(reserved)await cancelDispatch?.(params.threadId);}
    throw error;
   }finally{submitting=false;preDispatch=null;priorSubmission=null;}
  },
  async event(message){
   const start=starts.get(message.id);
   if(start){
    starts.delete(message.id);
    if(start.method==='thread/turns/list'&&start.threadId===state.threadId&&!state.connectionSwitch&&!pendingReply()){
     if(recoveryHistory&&start.descending&&start.cursor===recoveryHistory.cursor){if(await recover(message.result?.data?.[0]))recoveryHistory=null;}
     else if(['pending','working','unknown'].includes(state.status))await recover(message.result?.data?.find(turn=>turn.id===state.turnId));
    }
    const thread=message.result?.thread;
    if(thread?.id){
     const same=thread.id===state.threadId;
     if(same&&pendingReply())return;
     if(switchConnection&&message.result.modelProvider!==mixedCodexProvider)throw Error('Codex did not load the prepared mixed connection');
     const nativeModel=typeof message.result.model==='string'?{model:message.result.model,effort:message.result.reasoningEffort==='none'?'off':message.result.reasoningEffort??null}:null;
     rememberSettings(start.params,true);rememberSettings(message.result);
     await publish({threadId:thread.id,...nativeModel?{nativeModel}:{},...same?{}:{previous:null,previousPrompt:'',status:'idle',turnId:null,decision:null,dispatched:null,pendingRoute:null,requestId:null,error:null,pendingAfterTurnId:thread.turns?.at(-1)?.id??(start.method==='thread/start'?null:undefined)}});
     const last=thread.turns?.at(-1);
     if(same&&recoveringSwitch&&message.result.modelProvider===mixedCodexProvider){
      recoveringSwitch=false;
      await publish({status:'failed',connectionSwitch:null,error:'Codex connection restored. The interrupted submission was not dispatched.'});
     }else if(same&&!state.connectionSwitch&&['pending','working','unknown'].includes(state.status)){
      if(!state.turnId)recoveryHistory={cursor:message.result.turnsBackwardsCursor??null};
      if(await recover(last))recoveryHistory=null;
      else if(!state.turnId&&thread.status?.type==='idle')await publish({status:'failed',requestId:null,pendingRoute:null,previous:null,previousPrompt:'',decision:null,dispatched:null,error:'Codex is idle; check native history for the previous submission before sending again'});
     }
    }
   }
   if(pendingReply()&&message.id===activeRequestId&&message.error){
    try{
     await publishReply({status:'failed',error:'Native Codex rejected this turn before starting',requestId:null,pendingRoute:null});
    }finally{await cancelDispatch?.(state.threadId);}
    pendingSettings=null;earlyTurnEvents.clear();activeRequestId=null;
   }
   if(pendingReply()&&message.id===activeRequestId&&message.result?.turn?.id){
    const turn=message.result.turn,early=earlyTurnEvents.get(turn.id),status=early?.status??turn.status;
    const dispatched=state.decision?{model:state.decision.model,effort:state.decision.effort}:null;
    const confirmed={...state.pendingRoute,pendingRoute:null,requestId:null,turnId:turn.id,
     status:terminalStatuses.includes(status)?status:'working',dispatched,
     ...early?.toModel?reroutedModel(early.toModel,dispatched):{}};
    await publishReply(confirmed);
    acceptSettings();
    earlyTurnEvents.clear();activeRequestId=null;
   }
   const params=message.params;
   if(params?.threadId!==state.threadId)return;
   if(message.method==='thread/settings/updated'&&params.threadSettings&&!state.connectionSwitch)rememberSettings(params.threadSettings);
   if(message.method==='model/rerouted'&&typeof params.turnId==='string'&&typeof params.toModel==='string'){
    if(priorSubmission?.turnId===params.turnId&&terminalStatuses.includes(priorSubmission.status))
     Object.assign(priorSubmission,reroutedModel(params.toModel,priorSubmission.dispatched));
    if(params.turnId===state.turnId&&(state.status==='working'||terminalStatuses.includes(state.status)))await publish(reroutedModel(params.toModel,state.dispatched));
    else rememberEarlyTurnEvent(params.turnId,{toModel:params.toModel});
   }
   if(message.method==='turn/completed'){
    const {id,status}=params.turn??{};
    if(typeof id==='string'&&id&&terminalStatuses.includes(status)){
     if(id===state.turnId&&state.status==='working')await publish({status});
     else rememberEarlyTurnEvent(id,{status});
    }
   }
   // An idle notification carries no turn ID and cannot settle a live request.
   if(message.method==='thread/status/changed'&&params.status?.type==='idle'&&!pendingReply()&&!state.turnId&&!state.connectionSwitch&&['pending','unknown'].includes(state.status))await publish({status:'failed',requestId:null,pendingRoute:null,error:'Codex is idle; check native history for the previous submission before sending again'});
  },
 };
}


function nativeRouteIntent(decision,answer,rules,previous){
 return rules.v===2?decision.intent:previous?.v===1&&(!answer||answer.intent==='unknown')?'continue':answer?.intent;
}

export function sameNativeConnection(config,next,name){
 const before=validateCodexPolicy(config).connections.get(name),after=validateCodexPolicy(next).connections.get(name);
 return !!before&&!!after&&isDeepStrictEqual(before,after);
}
export function nativeConnectionBinding(codex,cwd,connection,home,legacy=false){
 return createHash('sha256').update(JSON.stringify([codex,cwd,legacy?connection:Object.entries(connection).sort(([a],[b])=>a.localeCompare(b)),home])).digest('hex');
}

export function nativeSessionConnection(connections,prior,fallback,initialName){
 const name=prior?.v===2&&prior.threadId?prior.connectionName:initialName;
 if(!name&&!(prior?.v===2&&prior.threadId))return fallback;
 const connection=connections.get(name);
 if(!connection)throw Error('The original Codex connection is unavailable; its thread is preserved');
 return connection;
}

export function nativeInitialModel({connection,selected,effort,snapshot,models}){
 if(!snapshot&&selected.connection.name!==connection.name)throw Error('The original Codex model is unknown; reopen the source session before copying');
 const initial=snapshot??{model:selected.model,effort};
 const model=models.find(row=>row.key===connection.name+'/'+initial.model);
 if(!model)throw Error('The original Codex model is unavailable');
 if(!model.levels.includes(initial.effort))throw Error('The original Codex reasoning level is unsupported or unknown');
 return {model:initial.model,effort:initial.effort};
}

const overlaps=(left,right)=>left===right||left===sep||right===sep||left.startsWith(right+sep)||right.startsWith(left+sep);
async function canonicalOrResolved(path){
 try{return await realpath(path);}catch(error){
  const absolute=resolve(path),parent=dirname(absolute);
  if(error.code!=='ENOENT'||absolute===parent)throw error;
  return join(await canonicalOrResolved(parent),basename(absolute));
 }
}
const defaultCodexHome=()=>join(homedir(),'.codex');
const effectiveCodexHome=()=>process.env.CODEX_HOME??defaultCodexHome();
const protectedCodexHomes=()=>Promise.all([...new Set([defaultCodexHome(),effectiveCodexHome()].filter(Boolean))].map(canonicalOrResolved));
async function privateDirectory(path){
 const info=await lstat(path);
 if(!info.isDirectory()||(info.mode&0o077)||info.uid!==process.getuid?.())
  throw Error('Use an owned, private directory with mode 0700');
 return realpath(path);
}
async function profileEnvironment(connection,connections,protectedPaths=[],session=''){
 const env={...process.env};
 for(const key of Object.keys(env))if(/^YAM_|^CODEX_|^OPENAI_(?:API_KEY|BASE_URL)$/.test(key))delete env[key];
 if(connection.native||connection.gateway){
  env.CODEX_HOME=effectiveCodexHome();
  if(connection.gateway){env.YAM_PROVIDER_API_KEY=connection.apiKeyEnv?process.env[connection.apiKeyEnv]:'yam-local-gateway';if(!env.YAM_PROVIDER_API_KEY)throw Error('Local gateway credential unavailable');}
  return env;
 }
 const home=await privateDirectory(connection.home);
 if([...await protectedCodexHomes(),...protectedPaths,session].some(path=>path&&overlaps(home,path)))
  throw Error('Codex connection must use a separate CODEX_HOME');
 for(const other of connections.values())if(other!==connection&&!other.native&&!other.gateway&&overlaps(home,await canonicalOrResolved(other.home)))
  throw Error('Codex connections must have separate homes');
 if((await readdir(home,{withFileTypes:true})).some(entry=>entry.isSymbolicLink()))
  throw Error('Codex connection home contains a redirected file or directory');
 env.CODEX_HOME=home;
 if(connection.billing==='paid'){
  const credential=process.env[connection.apiKeyEnv];
  if(!credential)throw Error('Explicit paid connection credential unavailable');
  env.YAM_PROVIDER_API_KEY=credential;
 }
 return env;
}

async function localGatewayModels(connection,signal){
 const headers={};if(connection.apiKeyEnv){const key=process.env[connection.apiKeyEnv];if(!key)throw Error('Local gateway credential unavailable');headers.Authorization='Bearer '+key;}
 const response=await fetch(connection.baseUrl+'/models',{headers,redirect:'error',signal:signal?AbortSignal.any([signal,AbortSignal.timeout(10000)]):AbortSignal.timeout(10000)});
 if(!response.ok)throw Error('Local gateway model catalog unavailable ('+response.status+')');
 let bytes=0,raw='';const decoder=new TextDecoder();
 for await(const chunk of response.body){bytes+=chunk.length;if(bytes>1024*1024)throw Error('Local gateway catalog exceeds size limit');raw+=decoder.decode(chunk,{stream:true});}
 const data=JSON.parse(raw+decoder.decode());if(!Array.isArray(data.data)||data.data.length>1000)throw Error('Invalid local gateway model catalog');
 return data.data.filter(row=>typeof row.id==='string'&&row.id.length<=450&&!/^(codex|openai-codex|chatgpt)\//i.test(row.id)).map(row=>({model:row.id,displayName:row.display_name??row.id,
  supportedReasoningEfforts:(Array.isArray(row.reasoning_levels)?row.reasoning_levels:row.reasoning===false?['off']:[]).filter(level=>['none','off','minimal','low','medium','high','xhigh','max','ultra'].includes(level)).map(reasoningEffort=>({reasoningEffort})),inputModalities:row.modalities?.input??['text']}));
}

export async function codexCatalog({config,codex,cwd,session,probeModel,signal,onlyConnections},{inspect=openCodexThread,probe=executeAgent}={}){
 const {connections,candidate}=validateCodexPolicy(config),models=[],warnings=[],checkedConnections=[];
 let nativeLoginRequired=false;
 for(const connection of connections.values()){
  if(onlyConnections&&!onlyConnections.has(connection.name))continue;
  try{
   const env=await profileEnvironment(connection,connections,[cwd],session);
   const rows=connection.gateway?await localGatewayModels(connection,signal):await inspect({executable:codex,env,cwd,connection,signal,catalogOnly:true,respectSystemProxy:config.respectSystemProxy});
   const connectionModels=[];
   for(const row of rows){
    if(typeof row.model!=='string'||!Array.isArray(row.supportedReasoningEfforts))continue;
    const key=connection.name+'/'+row.model;candidate(key);
    connectionModels.push({key,cli:'codex',name:row.displayName??row.model,levels:row.supportedReasoningEfforts.map(item=>item.reasoningEffort==='none'?'off':item.reasoningEffort),input:row.inputModalities??['text'],context_window:0,billing:connection.billing==='subscription'?'subscription':'api',source:connection.billing==='subscription'?'chatgpt-subscription':undefined});
   }
   models.push(...connectionModels);checkedConnections.push(connection.name);
  }catch(error){
   if(signal?.aborted)throw error;
   if(connection.native&&error.code==='codex_chatgpt_login_required')nativeLoginRequired=true;
   warnings.push(connection.name+': '+error.message);
  }
 }
 let verified;
 if(probeModel){
  const entry=candidate(probeModel),model=models.find(row=>row.key===probeModel);
  if(!model||!model.levels.includes('high'))throw Error('Codex model unavailable or high reasoning unsupported');
  const env=await profileEnvironment(entry.connection,connections,[cwd],session);
  let result;
  if(entry.billing==='paid'){
   const thread=await inspect({executable:codex,env,cwd,model:entry.model,connection:entry.connection,signal,readOnly:true,respectSystemProxy:config.respectSystemProxy});
   try{const turn=await thread.run('Reply exactly YAM_MODEL_OK. Do not use tools.','high');result={finalText:turn.status==='completed'?turn.text:''};}finally{await thread.close();}
  }else result=await probe({kind:'codex',auth:'subscription',executable:codex,model:entry.model,thinking:'high',runtimeFeatures:await classifierFeatures(codex,env,config.respectSystemProxy)},
   {prompt:'Reply exactly YAM_MODEL_OK. Do not use tools.',mode:'readonly',signal},(file,args,options)=>runProcess(file,[...args.slice(0,-1),...codexConnectionArgs(entry.connection,config.respectSystemProxy),args.at(-1)],{...options,env}));
  verified={ok:result.finalText.trim()==='YAM_MODEL_OK'};
 }
 return {models,checkedConnections,...nativeLoginRequired?{nativeLoginRequired:true}:{},preferred:models.find(model=>model.key.endsWith('/gpt-6.1-sol'))?.key??models[0]?.key??null,warning:warnings.length?warnings.join('; '):null,...verified?{probe:verified}:{}};
}

export async function classifyNativeTurn({policy,prompt,previousPrompt,previous,signal,task},codex,cwd,session,{classify=classifyCodex,timeout}={}){
 const {candidate,connections,rules}=validateCodexPolicy(policy);
 const input=classifierPrompt(rules,task)+'\n'+JSON.stringify({request:prompt,previousRequest:previousPrompt,previousRoute:previous});
 return classifyCandidates({keys:prompt.length<=16000?policy.classifiers:[],channel:policy.classifiers.length?candidate(policy.classifiers[0]).billing:undefined,rules,requestSignal:signal,
  classificationBudget:135000,maxAttemptBudget:45000,timeout,resolve:candidate,readResult:text=>typeof text==='string'?{text}:text,
  run:async(entry,attemptSignal)=>{
   try{return await classify({executable:codex,model:entry.model,effort:policy.classifierEffort??(entry.billing==='paid'?'high':'medium'),connection:entry.connection,prompt:input,env:await profileEnvironment(entry.connection,connections,[cwd],session),signal:attemptSignal,respectSystemProxy:policy.respectSystemProxy});}
   catch(error){if(attemptSignal.aborted&&!error.mayBeRunning)return {failure:failureOf(error,{dispatch:'not-started'})};throw error;}
  }});
}

async function classifierFeatures(executable,env,respectSystemProxy){
 if(typeof respectSystemProxy==='boolean')return {respect_system_proxy:respectSystemProxy};
 const [native]=await discoverAgents({codex:executable},(file,args,options)=>runProcess(file,args,{...options,env}));
 return native?.runtimeFeatures;
}

async function classifyCodex({executable,model,effort,connection,prompt,env,signal,respectSystemProxy}){
 if(connection?.billing==='paid'){
  const thread=await openCodexThread({executable,model,connection,env,signal,readOnly:true,outputSchema:factsSchema,respectSystemProxy});
  try{const turn=await thread.run(prompt,effort);if(turn.status!=='completed')throw Error('Gateway classification failed');return turn.text;}finally{await thread.close();}
 }
 const result=await executeAgent({kind:'codex',auth:'subscription',executable,model,thinking:effort,
  runtimeFeatures:await classifierFeatures(executable,env,respectSystemProxy)},
  {prompt,mode:'readonly',readonlySchema:factsSchema,signal},(file,args,options)=>runProcess(file,
   args,{...options,env}));
 return result.finalText;
}

async function writeState(session,state,signal){
 const temporary=join(session,'.state-'+randomUUID());
 let renamed=false;
 try{
  await writeFile(temporary,JSON.stringify(state)+'\n',{flag:'wx',mode:0o600,flush:true});
  // Pending must survive a crash before native dispatch. A lost completion stays pending.
  const directory=state.status==='pending'||state.connectionSwitch?await openFile(session,'r'):null;
  try{
   // Cancellation and publication are ordered on the same event-loop turn.
   signal?.throwIfAborted();
   renameSync(temporary,join(session,'state.json'));
   renamed=true;
   if(directory)fsyncSync(directory.fd);
  }finally{if(directory)await directory.close();}
 }finally{if(!renamed)await rm(temporary,{force:true});}
}

export async function routeCodex({config,cwd,session,prompt,signal},{classify=classifyCodex,open=openCodexThread}={}){
 if(process.platform==='win32')throw Error('Codex routing requires POSIX process isolation');
 validateAgentPrompt(prompt);
 signal?.throwIfAborted();
 const manual=workflowRequest(prompt);
 if(manual&&manual.workflow!=='single')throw Error('This collaboration workflow requires a Pi session');
 const classificationPrompt=manual?.text??prompt;
 if(!isAbsolute(session??''))throw Error('Use an absolute path for the private routing session');
 const {codex,...policy}=config??{};
 if(typeof codex!=='string'||!isAbsolute(codex))throw Error('Invalid Codex executable');
 const {candidate,connections,rules}=validateCodexPolicy(policy);
 const executable=await realpath(codex);
 await access(executable,constants.X_OK);
 cwd=await realpath(cwd);
 if(!(await lstat(cwd)).isDirectory())throw Error('Invalid working directory');
 const protectedPaths=await protectedCodexHomes();
 // Resolve the parent before creating a directory, including when the parent is a symlink.
 session=join(await realpath(resolve(session,'..')),resolve(session).split(sep).at(-1));
 if([...protectedPaths,cwd].some(path=>overlaps(session,path)))throw Error('Use a private session directory outside Codex homes and the workspace');
 if(await Promise.all([...connections.values()].filter(connection=>!connection.native&&!connection.gateway).map(async connection=>overlaps(session,await canonicalOrResolved(connection.home)))).then(values=>values.some(Boolean)))
  throw Error('Use a session directory separate from connection homes');
 await mkdir(session,{mode:0o700}).catch(error=>{if(error.code!=='EEXIST')throw error;});
 session=await privateDirectory(session);
 const lock=join(session,'.lock');
 await mkdir(lock,{mode:0o700}).catch(error=>{if(error.code==='EEXIST')throw Error('Routing session is locked; inspect the owning process before retrying');throw error;});
 const statePath=join(session,'state.json');
 let thread;
 try{
  const info=await lstat(statePath).catch(error=>{if(error.code==='ENOENT')return null;throw error;});
  if(info&&(!info.isFile()||info.size>8192))throw Error('Invalid routing state file');
  const prior=info?JSON.parse(await readFile(statePath,'utf8')):null;
  if(info&&(!prior||prior.v!==1||!['completed','interrupted','failed'].includes(prior.status)||!isNativeSessionId(prior.threadId)||
   !tiers.includes(prior.tier)||!['off','minimal',...efforts].includes(prior.effort)||!Number.isInteger(prior.index)||prior.index<0||prior.index>7))
   throw Error('Routing session is pending or invalid; inspect its Codex thread before starting another task');
  const envFor=connection=>profileEnvironment(connection,connections,[cwd],session);
  const openCandidate=async(entry,resume,env)=>open({executable,env,cwd,model:entry.model,connection:entry.connection,resume,signal,
   respectSystemProxy:config.respectSystemProxy});
  const binding=(entry,env)=>createHash('sha256').update(JSON.stringify([executable,cwd,entry.identity,env.CODEX_HOME,
   entry.billing,entry.connection.baseUrl,entry.connection.apiKeyEnv])).digest('hex');
  let selected,classification,tier,effort,index,identity,previous;
  if(prior){
   previous=candidate(prior.model);
   const env=await envFor(previous.connection);
   if(prior.binding!==binding(previous,env)||prior.billing!==previous.billing)throw Error('Previous execution connection changed; Codex session preserved');
  }
  const fixed=config.model&&config.model!=='auto'?config.model:null;
  const fixedEffort=config.effort&&config.effort!=='auto'?config.effort:null;
  classification=fixed&&fixedEffort&&!needsWorkflowClassification(rules,cwd,manual?.workflow)?{answer:null,source:'fixed'}:
   await classifyWithRules({rules,prompt:classificationPrompt,firstTextTurn:!prior,signal},task=>{
   const classifierInput=classifierPrompt(rules,task)+'\n'+JSON.stringify({request:classificationPrompt,previousRequest:prior?.previousPrompt??'',previousRoute:prior?{tier:prior.tier,effort:prior.effort}:null});
   return classifyCandidates({
    keys:prompt.length<=16000?config.classifiers:[],channel:policy.classifiers.length?candidate(policy.classifiers[0]).billing:undefined,rules,requestSignal:signal,
    classificationBudget:135000,maxAttemptBudget:45000,
    resolve:candidate,readResult:text=>typeof text==='string'?{text}:text,
    run:async(entry,attemptSignal)=>{
     try{
      const env=await envFor(entry.connection);
      return await classify({executable,env,model:entry.model,connection:entry.connection,prompt:classifierInput,signal:attemptSignal,
       respectSystemProxy:config.respectSystemProxy});
     }catch(error){
      const failure=failureOf(error,{dispatch:'not-started'});
      if(attemptSignal.aborted&&!error.mayBeRunning)return {failure};
      throw error;
     }
    },
   });
  });
  const previousRoute=prior?{v:rules.v,model:prior.tier,effort:prior.effort}:undefined;
  const decision=routeFacts(classification.answer,rules,previousRoute);
  const intent=nativeRouteIntent(decision,classification.answer,rules,previousRoute);
  const configuredKeys=tier=>config.executionGroups.map(group=>group[tier]??'');
  const execution=selectExecutionRule(rules,classification.answer,decision.selection,{cwd,modelLocked:!!fixed,
   effortLocked:!!fixedEffort,continuing:intent==='continue',configuredKeys});
  if(!manual&&execution.workflow!=='single')throw Error('This collaboration workflow requires a Pi session');
  ({model:tier,effort}=execution.selection);
  if(fixedEffort)effort=fixedEffort;
  const keep=prior&&intent==='continue'&&!fixed;
  if(keep)tier=prior.tier;
  if(keep&&rules.v===1&&!classification.answer&&(!config.effort||config.effort==='auto'))effort=prior.effort;
  const tierKeys=fixed?[fixed]:keep?[prior.model]:configuredKeys(tier);
  const first=tierKeys.findIndex(Boolean);
  if(first===-1)throw Error('Configure an execution model for the '+tier+' tier');
  const anchor=candidate(tierKeys[first]);
  const primary=execution.modelKey?candidate(execution.modelKey):anchor;
  if(primary.billing!==anchor.billing)throw Error('Execution rule changes the configured tier billing channel');
  if(classification.source==='local'&&primary.billing==='paid'&&!(fixed&&fixedEffort))throw Error('Classification unavailable; automatic paid dispatch is disabled');
  const backups=execution.modelKey?[]:backupKeys(primary.identity,tierKeys.slice(first+1),true);
  for(const option of orderedExecutionCandidates(primary.identity,backups,candidate,entry=>entry.billing,primary.billing)){
   signal?.throwIfAborted();
   if(!option.model)continue;
   if(previous&&option.model.connection.name!==previous.connection.name)continue;
   try{
    const env=await envFor(option.model.connection);
    thread=await openCandidate(option.model,prior?.threadId??null,env);
    selected=option.model;identity=binding(selected,env);index=keep?prior.index:execution.modelKey?tierKeys.indexOf(execution.modelKey):first+option.index;
    break;
   }catch{signal?.throwIfAborted();}
  }
  if(!thread)throw Error(previous?'The new task requires another connection; the Codex thread is preserved':'No available execution model in the configured '+tier+' billing channel');
  signal?.throwIfAborted();
  const state={v:1,status:'pending',threadId:thread.threadId,model:selected.identity,billing:selected.billing,binding:identity,tier,effort,index,previousPrompt:prompt.slice(-1000)};
  await writeState(session,state);
  try{signal?.throwIfAborted();}catch(error){
   if(prior)await writeState(session,prior);else await rm(statePath);
   throw error;
  }
  let result;
  try{result=await thread.run(prompt,effort==='off'?'none':effort);}
  catch{throw Error('Codex dispatch outcome unknown; inspect the owned thread before retrying');}
  if(!['completed','interrupted','failed'].includes(result.status))throw Error('Codex turn outcome unknown; inspect the owned thread before retrying');
  await thread.close();
  thread=null;
  await writeState(session,{...state,status:result.status,turnId:result.turnId});
  if(result.status!=='completed')throw Error('Codex turn '+result.status+'; the confirmed terminal state was saved');
  return {threadId:state.threadId,turnId:result.turnId,model:state.model,billing:state.billing,tier,effort,
   group:String.fromCharCode(65+index),classification:classification?{source:classification.source,attempts:classification.attempts}:null,text:result.text};
 }finally{
  try{await thread?.close();}finally{await rm(lock,{recursive:true});}
 }
}

// Lifecycle ingestion deduplicates by native turn ID; retries never resubmit a model request.
export function createNativeLifecycleBridge({deliver=deliverNative,wait=ms=>new Promise(resolve=>setTimeout(resolve,ms)),initial=null,acknowledge=async()=>{}}={}){
 let threadId=null,turnId=null,terminal=null,reservedThread=null,acknowledged=initial,queue=Promise.resolve();
 const send=async(kind,thread,turn,restored=false)=>{
  for(let attempt=0;;attempt++)try{return await deliver(kind,thread,turn,...restored?[undefined,'codex-resume']:[]);}catch(error){if(attempt===2)throw error;await wait(150*(attempt+1));}
 };
 const enqueue=operation=>{
  const run=queue.catch(()=>{}).then(operation);
  queue=run;return run;
 };
 return {
  reserve:thread=>enqueue(async()=>{reservedThread=thread;await send('RoutingStarted',thread);}),
  cancel:thread=>enqueue(async()=>{if(reservedThread===thread){await send('RoutingCancelled',thread);reservedThread=null;}}),
  sync:state=>enqueue(async()=>{
   if(!state.threadId)return;
   if(threadId!==state.threadId){await send('SessionStart',state.threadId);threadId=state.threadId;turnId=null;terminal=null;}
   if(!state.turnId||!['working','completed','interrupted','failed'].includes(state.status))return;
   const restored=acknowledged?.threadId===state.threadId&&acknowledged.turnId===state.turnId&&acknowledged.status===state.status;
   if(turnId!==state.turnId){await send('UserPromptSubmit',threadId,state.turnId);reservedThread=null;turnId=state.turnId;terminal=null;}
   const kind={completed:'TurnComplete',interrupted:'Interrupt',failed:'TurnFailed'}[state.status];
   if(kind&&terminal!==kind){await send(kind,threadId,turnId,restored);const marker={threadId,turnId,status:state.status};await acknowledge(marker);acknowledged=marker;terminal=kind;}
  })
 };
}

async function deliverNative(kind,threadId,turnId,permissionKey,source){
 const address=process.env.YAM_AGENT_ADDRESS,token=process.env.YAM_AGENT_TOKEN;
 if(!address||!token)return;
 if(!/^127\.0\.0\.1:\d+$/.test(address)||!/^[a-f0-9]{64}$/.test(token))throw Error('Invalid YAM event connection');
 await new Promise((resolve,reject)=>{
  const socket=connect({host:'127.0.0.1',port:Number(address.split(':')[1])});let bytes='';
  socket.setTimeout(1500,()=>socket.destroy(Error('YAM event timeout')));socket.on('error',reject);
  socket.on('data',chunk=>{bytes+=chunk;if(bytes.length>128)socket.destroy(Error('Invalid YAM acknowledgement'));});
  socket.on('end',()=>{try{if(JSON.parse(bytes).accepted!==true)throw Error('YAM event not saved');resolve();}catch(error){reject(error);}});
  socket.on('connect',()=>socket.end(JSON.stringify({version:1,token,run:process.env.YAM_AGENT_RUN,
   event:{kind,agent_session_id:threadId,turn_id:turnId??null,...permissionKey?{permission_key:permissionKey}:{},...source?{source}:{}}})));
 });
}

async function acquireNativeLock(session){
 const mac=process.platform==='darwin';
 if(!mac&&process.platform!=='linux')throw Error('Native Codex routing requires POSIX file locking');
 const file=await openFile(join(session,'.native-owner.lock'),constants.O_CREAT|constants.O_RDWR|constants.O_NOFOLLOW,0o600);
 try{
  const info=await file.stat();
  if(!info.isFile()||info.uid!==process.getuid()||info.nlink!==1||(info.mode&0o077))throw Error('Invalid native Codex lock file');
  // The lock attaches to the shared file description and survives the utility exiting.
  const child=spawn(mac?'/usr/bin/lockf':'/usr/bin/flock',mac?['-s','-t','0','3']:['-n','-E','75','3'],
   {stdio:['ignore','ignore','ignore',file.fd]});
  const [code]=await once(child,'close');
  if(code===75)throw Error('This Codex routing session is already running');
  if(code!==0)throw Error('Could not lock the native Codex routing session');
  const legacy=join(session,'.native-lock'),ownerPath=join(legacy,'owner.json'),marker='{"version":2}';
  const staging=join(session,'.native-lock-staging'),stagedOwner=join(staging,'owner.json');
  const protect=async(path,enabled)=>{
   if(!mac)return;
   const child=spawn('/usr/bin/chflags',['-h',enabled?'uchg':'nouchg',path],{stdio:'ignore'});
   const [code]=await once(child,'close');
   if(code!==0)throw Error('Could not update the Codex compatibility lock');
  };
  const clearStaging=async()=>{
   const owner=await lstat(stagedOwner).catch(error=>{if(error.code==='ENOENT')return null;throw error;});
   if(owner)await protect(stagedOwner,false);
   await rm(staging,{recursive:true,force:true});
  };
  await clearStaging();
  await mkdir(staging,{mode:0o700});
  try{
   // Protect before publishing so an older runner already reaping a stale lock cannot delete it.
   await writeFile(stagedOwner,marker,{mode:0o600,flag:'wx'});
   await protect(stagedOwner,true);
   try{renameSync(staging,legacy);}catch(error){
    if(error.code!=='ENOTEMPTY'&&error.code!=='EEXIST')throw error;
    await privateDirectory(legacy);
    const info=await lstat(ownerPath);
    if(!info.isFile()||info.size>4096)throw Error('Invalid legacy Codex routing lock');
    if(await readFile(ownerPath,'utf8')!==marker)throw Error('An older Codex routing lock exists. Close or recover that session with the original YAM version before reopening.');
    await protect(ownerPath,true);
   }
  }finally{await clearStaging();}
  return {file,async clearMarker(){await protect(ownerPath,false);await rm(ownerPath);await rmdir(legacy);}};
 }catch(error){await file.close();throw error;}
}

export function createCodexConversationControl(router,{blocked=()=>false,changed=async()=>{}}={}){
 let binding=null,active=null,liveTurn=null,configuring=false;
 const receipts=new Map(),messages=new Map(),approvals=new Map();
 function attach(id,context){
  if(!binding||binding.context.signal.aborted||binding.context.signal===context.signal){
   if(binding?.context.signal!==context.signal)approvals.clear();
   binding={id,context,thread:null};
  }
 }
 function forwardTerminalApproval(message,context){
  if(binding?.context.signal!==context.signal)return null;
  const approval=approvals.get(message.id);
  if(!approval)return null;
  if(approval.answered)return 'already';
  context.respondBackend(message);
  approval.answered=true;return 'forwarded';
 }
 function observe(message,signal){
  const thread=router.state.threadId,params=message.params;
  if(binding?.context.signal!==signal)return;
  if(binding&&binding.id===message.id&&message.result?.thread?.id===thread)binding.thread=thread;
  if(params?.threadId!==thread)return;
  if(message.method==='item/commandExecution/requestApproval'&&typeof binding?.context.respondBackend==='function'&&binding.thread===thread&&
     (typeof message.id==='number'||typeof message.id==='string'&&message.id.length<=128)&&isNativeSessionId(params.turnId)&&
     typeof params.command==='string'&&params.command.trim()&&typeof params.cwd==='string'&&params.cwd.startsWith('/')&&
     !params.networkApprovalContext&&!params.additionalPermissions&&approvals.size<2048&&!approvals.has(message.id)){
   const choices=[{value:'decline',label:'Deny'},{value:'accept',label:'Allow once'}]
    .filter(choice=>params.availableDecisions==null||Array.isArray(params.availableDecisions)&&params.availableDecisions.includes(choice.value));
   const detail=JSON.stringify({command:params.command,cwd:params.cwd});
   if(choices.length&&detail.length<=4000)approvals.set(message.id,{id:randomUUID(),rpcId:message.id,turnId:params.turnId,title:'Command execution',detail,choices,answered:false});
  }
  if(message.method==='serverRequest/resolved'){
   const item=approvals.get(params.requestId);
   if(item)item.answered=true;
  }
  if(message.method==='turn/started'&&isNativeSessionId(params.turn?.id)&&params.turn.id!==liveTurn){
   liveTurn=params.turn.id;messages.clear();
  }
  if(message.method==='item/agentMessage/delta'&&params.turnId===(liveTurn??router.state.turnId)&&
     typeof params.itemId==='string'&&typeof params.delta==='string'){
   const old=messages.get(params.itemId)??'';
   messages.set(params.itemId,(old+params.delta).slice(0,4000).toWellFormed());
   if(messages.size>16)messages.delete(messages.keys().next().value);
  }
  if(message.method==='turn/completed'){
   if(params.turn?.id===liveTurn){liveTurn=null;messages.clear();}
   for(const [id,approval] of approvals)if(approval.turnId===params.turn?.id&&!approval.answered)approvals.delete(id);
  }
 }
 function handle(action,data){
  const {threadId,status,turnId,enabled,config,connectionName,pendingPolicy}=router.state,requestId=data?.requestId??null;
  const linked=!!binding?.thread&&binding.thread===threadId&&!binding.context.signal.aborted&&data?.nativeId===threadId;
  const ready=linked&&!active&&!configuring&&!blocked()&&['idle','completed','interrupted','failed'].includes(status);
  const nativeTurn=linked&&status==='working'&&isNativeSessionId(turnId)?turnId:null;
  const deferredTurn=linked&&active?.routing?active.id:null;
  const currentTurn=nativeTurn??deferredTurn;
  const {decision,dispatched,nativeModel,pendingRoute,turnModelUnconfirmed}=router.state;
  const selected=status==='pending'?decision??pendingRoute?.nativeModel:
   !turnModelUnconfirmed&&['working','completed'].includes(status)?dispatched??nativeModel:null;
  const execution=linked&&selected?turnExecution(currentTurn??turnId,selected.model,selected.effort):undefined;
  const found=currentTurn?[...approvals.values()].find(row=>!row.answered&&row.turnId===currentTurn):null;
  const approval=found?{id:found.id,title:found.title,detail:found.detail,choices:found.choices}:null;
  const controls=[];
  if(linked&&enabled){
   const catalog=router.models.filter(model=>model.key.startsWith(connectionName+'/')).slice(0,190);
   const choice=(value,label=value)=>({value,label});
   const selected=catalog.find(model=>model.key===config.model),currentModel=config.model??'auto',currentEffort=config.effort??'auto';
   const selectable=[choice('auto','Automatic routing'),...catalog.map(model=>choice(model.key,(model.name??model.key).slice(0,256).toWellFormed()))];
   if(!selectable.some(row=>row.value===currentModel))selectable.unshift(choice(currentModel));
   if(selectable.length>1)controls.push({id:'model',category:'model',label:'Model',value:currentModel,choices:selectable});
   const levels=selected?.levels?.filter(level=>efforts.includes(level))??[];
   if(levels.length&&['auto',...levels].includes(currentEffort))
    controls.push({id:'effort',category:'effort',label:'Reasoning',value:currentEffort,choices:[choice('auto','Automatic'),...new Set(levels)].map(level=>typeof level==='string'?choice(level):level)});
  }
  const reply=receipt=>({nativeId:threadId,requestId,receipt,ready,turnId:currentTurn,
   controls,approval,execution,
   messages:linked&&['pending','working'].includes(status)?[...messages].map(([id,text])=>({id,role:'assistant',text})):[]});
  if(!linked||requestId!==null&&(typeof requestId!=='string'||!isNativeSessionId(requestId)))return reply(action==='conversation-state'?'unknown':'rejected');
  const previous=receipts.get(requestId);
  if(action==='conversation-state')return reply(previous?.status??(requestId?'unknown':'none'));
  if(action==='conversation-approval'){
   if(requestId!==null||!found||data.approvalId!==found.id||!found.choices.some(choice=>choice.value===data.value))return reply('rejected');
   try{binding.context.respondBackend({id:found.rpcId,result:{decision:data.value}});}
   catch{return reply('rejected');}
   found.answered=true;
   return {...reply('pending'),approval:null};
  }
  if(action==='conversation-config'){
   if(!ready||pendingPolicy||requestId!==null||!controls.find(option=>option.id===data.option)?.choices.some(choice=>choice.value===data.value))return reply('rejected');
   configuring=true;
   return (async()=>{
    try{await router.setDesktopOption(data.option,data.value);return reply('accepted');}
    catch{return reply('rejected');}
    finally{configuring=false;}
   })();
  }
  if(action==='conversation-interrupt'){
   if(!currentTurn||data.turnId!==currentTurn||requestId!==null)return reply('rejected');
   if(deferredTurn&&!nativeTurn){
    return router.request({id:'yam-stop-'+deferredTurn,method:'turn/interrupt',params:{threadId}},binding.context)
     .then(forward=>reply(forward===null?'accepted':'rejected'),()=>reply('unknown'));
   }
   return binding.context.requestBackend('turn/interrupt',{threadId,turnId:nativeTurn}).then(()=>reply('accepted'),()=>reply('unknown'));
  }
  const text=data?.text;
  if(action!=='conversation-send'||!requestId||typeof text!=='string'||!text.trim()||text.trimStart().startsWith('/')||
     Buffer.byteLength(text)>12*1024||/[\x00-\x08\x0b-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/u.test(text))return reply('rejected');
  if(previous)return reply(previous.text===text&&previous.threadId===threadId?previous.status:'rejected');
  if(!ready)return reply('rejected');
  const entry={id:requestId,text,threadId,status:'pending',routing:true},context=binding.context;
  receipts.set(requestId,entry);if(receipts.size>32)receipts.delete(receipts.keys().next().value);
  active=entry;liveTurn=null;messages.clear();
  void (async()=>{
   const id='yam-desktop-'+requestId;
   let sent=false;
   try{
    const message=await router.request({id,method:'turn/start',params:{threadId,input:[{type:'text',text}]}},context);
    context.signal.throwIfAborted();
    entry.routing=false;sent=true;
    const result=await context.requestBackend(message.method,message.params);
    if(!isNativeSessionId(result?.turn?.id))throw Error('Codex turn identity was not confirmed');
    await router.event({id,result});entry.status='accepted';await changed();
   }catch(error){
    if(entry.status==='accepted')return;
    entry.status='unknown';
    try{
     if(!sent||error?.code==='native-request-rejected'){
      await router.event({id,error:{code:-32000}});entry.status='rejected';
     }else await router.unknownDesktopDispatch(id);
     await changed();
    }catch{/* Keep the receipt unconfirmed when the native transition cannot be recorded. */}
   }
   finally{active=null;}
  })();
  return {...reply('pending'),ready:false};
 }
 return {attach,observe,handle,forwardTerminalApproval};
}

export async function runNativeCodex({codex,cwd,session,config,prompt}){
 config=readCodexPolicy(JSON.stringify(config),{automatic:true});codex=await realpath(codex);cwd=await realpath(cwd);
 if(!isAbsolute(session??''))throw Error('Native routing requires an absolute session directory');
 await mkdir(session,{mode:0o700}).catch(error=>{if(error.code!=='EEXIST')throw error;});session=await privateDirectory(session);
 const lock=await acquireNativeLock(session);
 let runtime,server,ui,relay,controls,serverClosed,uiClosed,router,revision=0,bridgeError=null;
 const controller=new AbortController(),stop=()=>{controller.abort();ui?.kill('SIGTERM');server?.kill('SIGTERM');};
 const ignoreInterrupt=()=>{};process.on('SIGINT',ignoreInterrupt);process.on('SIGTERM',stop);process.on('SIGHUP',stop);
 const killServer=()=>{if(server?.pid)try{process.kill(-server.pid,'SIGKILL');}catch{}};
 process.on('exit',killServer);
 try{
  const path=join(session,'state.json'),info=await lstat(path).catch(error=>{if(error.code==='ENOENT')return null;throw error;});
  if(info&&(!info.isFile()||(info.mode&0o077)||info.size>128000))throw Error('Invalid native routing state');
  const prior=info?JSON.parse(await readFile(path,'utf8')):null;
  if(prior&&![1,2].includes(prior.v))throw Error('Unsupported native routing state');
  if(prior&&((prior.threadId? !isNativeSessionId(prior.threadId):prior.status!=='idle')||!['idle','completed','interrupted','failed','pending','working','unknown','classifying'].includes(prior.status)))throw Error('Invalid native routing state identity');
  if(prior?.config)config=readCodexPolicy(JSON.stringify(prior.config),{automatic:true});
  if(prior?.pendingPolicy?.config)prior.pendingPolicy.config=JSON.stringify(readCodexPolicy(prior.pendingPolicy.config,{automatic:true}));
  const {candidate,connections,rules}=validateCodexPolicy(config);
  const key=prior?.previous?.identity??prior?.model??(config.model&&config.model!=='auto'?config.model:config.executionGroups.map(group=>group[rules.fallback.model]).find(Boolean));
  const catalog=await codexCatalog({config,codex,cwd,session,signal:controller.signal});
  if(!catalog.models.length)throw Error(catalog.warning??'No native Codex models available');
  const initial=candidate(key),alternatives=config.model&&config.model!=='auto'?[key]:config.executionGroups.map(group=>group[rules.fallback.model]).filter(Boolean);
  const initialEffort=config.effort&&config.effort!=='auto'?config.effort:rules.fallback.effort;
  const selected=prior?.threadId?initial:alternatives.map(candidate).find(entry=>entry.billing===initial.billing&&catalog.models.some(model=>model.key===entry.identity&&model.levels.includes(initialEffort)))??initial;
  const connection=nativeSessionConnection(connections,prior,selected.connection,process.env.YAM_CODEX_ROUTE_CONNECTION);
  const mixed=prior?.threadId?prior.provider===mixedCodexProvider:canShareNativeHome(connection)&&[...connections.values()].some(entry=>entry.native)&&[...connections.values()].some(entry=>entry.gateway);
  if(mixed&&!canShareNativeHome(connection))throw Error('The original Codex connection cannot be restored');
  const provider=mixed?mixedCodexProvider:connection.billing==='subscription'?'openai':'yam_api';
  const initialModel=prior?.threadId?mixed?prior.nativeModel:undefined:nativeInitialModel({connection,selected,models:catalog.models,
   effort:initialEffort,
   snapshot:process.env.YAM_CODEX_ROUTE_NATIVE_MODEL?JSON.parse(process.env.YAM_CODEX_ROUTE_NATIVE_MODEL):undefined});
  const env=await profileEnvironment(connection,connections,[cwd],session);
  const serverEnv={...env},gatewayKeys=new Map();
  if(mixed){
   delete env.YAM_PROVIDER_API_KEY;delete serverEnv.YAM_PROVIDER_API_KEY;
   for(const entry of connections.values())if(entry.gateway){
    const credential=entry.apiKeyEnv?process.env[entry.apiKeyEnv]:'yam-local-gateway';
    if(!credential)continue;
    const key=`YAM_ROUTED_GATEWAY_${gatewayKeys.size+1}_KEY`;
    gatewayKeys.set(entry.name,key);serverEnv[key]=credential;
   }
  }
  const binding=nativeConnectionBinding(codex,cwd,connection,env.CODEX_HOME);
  if(prior?.v===2&&![binding,nativeConnectionBinding(codex,cwd,connection,env.CODEX_HOME,true)].includes(prior.binding))throw Error('The Codex connection changed; its original thread is preserved');
  if(prior?.v===1){
   const legacy=createHash('sha256').update(JSON.stringify([codex,cwd,selected.identity,env.CODEX_HOME,selected.billing,connection.baseUrl,connection.apiKeyEnv])).digest('hex');
   if(prior.binding!==legacy)throw Error('The previous Codex connection changed; its original thread is preserved');
  }
  runtime=await mkdtemp('/tmp/yam-codex-');
  const socketPath=join(runtime,'server.sock');
  server=spawn(codex,['app-server','--listen','unix://'+socketPath,...codexConnectionArgs(connection,config.respectSystemProxy,initialModel,mixed?{gatewayKey:gatewayKeys.get(connection.name)}:undefined)],{cwd,env:serverEnv,detached:true,stdio:['ignore','ignore','ignore']});
  serverClosed=once(server,'close');void serverClosed.catch(()=>{});server.on('error',()=>{});
  for(let index=0;;index++){
   controller.signal.throwIfAborted();
   if(server.exitCode!==null||index>=300)throw Error('Native Codex App Server did not start');
   if(await stat(socketPath).then(value=>value.isSocket(),()=>false))break;
   await new Promise(resolve=>setTimeout(resolve,50));
  }
  let preview=null;
  const snapshot=()=>{
   const {status:phase,enabled,name,policyId,pendingPolicy,decision,dispatched,error,threadId,turnId}=router.state;
   return {generation:process.env.YAM_PI_GENERATION,revision,phase,enabled,name,policyId,
    pending:pendingPolicy==null?null:{name:pendingPolicy.name??'Routing off',id:pendingPolicy.id??null},target:decision??null,dispatched:dispatched??null,preview,error:bridgeError??error,threadId:threadId??null,turnId:turnId??null};
  };
  const save=state=>writeState(session,{...state,binding:nativeConnectionBinding(codex,cwd,connections.get(state.connectionName),env.CODEX_HOME),connectionHome:env.CODEX_HOME,provider},controller.signal);
  const priorState=prior?.v===1?{threadId:prior.threadId,status:prior.status,turnId:prior.turnId,previous:{v:rules.v,model:prior.tier,effort:prior.effort,identity:prior.model}}:prior??{};
  router=createCodexTurnRouter({config,cwd,connectionName:connection.name,models:catalog.models,
   switchConnection:mixed?change=>resumeCodexConnection({...change,gatewayKey:gatewayKeys.get(change.connection.name)}):undefined,
   initial:{...priorState,enabled:prior?.enabled??(process.env.YAM_CODEX_ROUTE_ENABLED!=='false'),name:prior?.name??process.env.YAM_CODEX_ROUTE_NAME??''},
   loadCatalog:(config,workspace)=>codexCatalog({config,codex,cwd,session,onlyConnections:new Set([...codexModelRequirements(config,workspace).keys()].map(key=>key.split('/',1)[0])),signal:AbortSignal.any([controller.signal,AbortSignal.timeout(12000)])}),
   beforeDispatch:()=>syncLifecycle(),beginDispatch:thread=>lifecycle.reserve(thread),
   cancelDispatch:async thread=>{try{await lifecycle.cancel(thread);}catch(error){bridgeError=error.message;controls?.publish();}},
   classify:request=>classifyNativeTurn(request,codex,cwd,session),save,onSaved:()=>{preview=null;revision++;controls?.publish();}});
  const settlePolicy=()=>{
   if(controller.signal.aborted)return;
   void router.settlePolicy()?.catch(error=>{
    if(controller.signal.aborted)return;
    bridgeError=error.message;
    try{controls.publish();}catch{}
   });
  };
  const permissions=new Map();
  const conversation=createCodexConversationControl(router,{blocked:()=>permissions.size>0,changed:()=>publishLifecycle()});
  controls=await serveControls(process.env.YAM_PI_CONTROL_FILE,process.env.YAM_PI_GENERATION,snapshot,async request=>{
   if(['conversation-state','conversation-send','conversation-interrupt','conversation-config','conversation-approval'].includes(request.action))return conversation.handle(request.action,request.data);
   const checkRevision=()=>{if(request.revision!==revision)throw Error('Routing changed; refresh before applying');};
   if(request.action==='preview'){
    checkRevision();
    if(!request.data||Object.keys(request.data).length!==1||typeof request.data.text!=='string')throw Error('Invalid preview input');
    const result=await router.preview(request.data.text,{signal:AbortSignal.any([controller.signal,AbortSignal.timeout(14000)])});
    checkRevision();preview=result;controls.publish();return;
   }
   if(request.action!=='mode')throw Error('Unsupported native routing control');
   if(request.data?.cancel===true){await router.queuePolicy(null,checkRevision);return;}
   const next=request.data?.policy;
   if(next!==null){
    if(!next||typeof next.config!=='string'||typeof next.name!=='string'||!next.name.trim()||next.name.length>80||typeof next.id!=='string')throw Error('Invalid routing strategy');
   }
   await router.queuePolicy(next===null?{}:{id:next.id,name:next.name,config:next.config},checkRevision);
   settlePolicy();
  },()=>router.models);
  const lifecycle=createNativeLifecycleBridge({initial:prior?.lifecycleAcknowledged,acknowledge:marker=>router.acknowledgeLifecycle(marker)});
  const syncLifecycle=async()=>{try{await lifecycle.sync(router.state);bridgeError=null;}catch(error){bridgeError=error.message;throw error;}finally{controls.publish();}};
  async function publishLifecycle(){
   await syncLifecycle();
   const state=router.state,finished=['completed','interrupted','failed'].includes(state.status);
   if(state.status==='failed'&&!state.turnId){permissions.clear();return;}
   if(!state.turnId||state.status!=='working'&&!finished)return;
   for(const [id,permission] of permissions){
    if(finished||permission.threadId!==state.threadId||permission.turnId!==state.turnId){permissions.delete(id);continue;}
    if(permission.delivery)continue;
    permission.delivery=deliverNative('PermissionRequest',permission.threadId,permission.turnId,permission.key);
    try{await permission.delivery;}catch(error){delete permission.delivery;throw error;}
   }
  }
  let starting=true;
  relay=await createNativeRelay({socketPath:join(runtime,'relay.sock'),backendPath:socketPath,
   filterEvent:message=>router.filterEvent(message),
   onRequest:async(message,context)=>{
    if(mixed&&permissions.size&&message.method==='turn/start'){
     const state=router.state;
     if(state.status==='working'&&message.params?.threadId===state.threadId
       &&[...permissions.values()].some(permission=>permission.threadId===state.threadId&&permission.turnId===state.turnId))
      throw Error('Resolve the pending Codex approval before starting another turn');
    }
    if(mixed&&starting&&['thread/start','thread/resume'].includes(message.method)&&message.params?.ephemeral!==true){
     starting=false;
     message={...message,params:{...message.params,modelProvider:provider,...initialModel?.model?{model:initialModel.model}:{}}};
    }
   const approvalStatus=!message.method&&conversation.forwardTerminalApproval(message,context);
   if(approvalStatus==='already')return null;
   if(!message.method&&permissions.has(message.id)){
     const permission=permissions.get(message.id);permissions.delete(message.id);
     if(permission.delivery)try{
      await permission.delivery;
      await deliverNative('ToolProgress',permission.threadId,permission.turnId,permission.key);
     }catch(error){bridgeError=error.message;controls.publish();}
    }
   if(approvalStatus==='forwarded')return null;
    try{
     const result=await router.request(message,context);
     if(result&&['thread/start','thread/resume'].includes(result.method)&&result.params?.ephemeral!==true)conversation.attach(result.id,context);
     return result;
    }finally{settlePolicy();}
   },
   onEvent:async(message,signal)=>{
    await router.event(message);conversation.observe(message,signal);const state=router.state,params=message.params;
    try{
     if(message.method==='serverRequest/resolved'&&params?.threadId===state.threadId){
      const permission=permissions.get(params.requestId);
      if(permission?.threadId===state.threadId){
       permissions.delete(params.requestId);
       if(permission.delivery){await permission.delivery;await deliverNative('ToolProgress',permission.threadId,permission.turnId,permission.key);}
      }
     }
     if(params&&state.threadId&&params.threadId===state.threadId){
      if(message.method==='turn/completed')for(const [id,permission] of permissions)if(permission.turnId===params.turn?.id)permissions.delete(id);
      const turnId=params.turnId??state.turnId;
      if(turnId&&message.id!==undefined&&/requestApproval$/.test(message.method??'')&&!permissions.has(message.id)){
       const key='approval-'+String(message.id).replace(/[^A-Za-z0-9_-]/g,'').slice(0,100);
       permissions.set(message.id,{key,turnId,threadId:state.threadId});
      }
     }
     await publishLifecycle();
    }catch(error){bridgeError=error.message;controls.publish();}finally{settlePolicy();}
   }});
  const args=['--remote','unix://'+relay.socketPath,'--no-alt-screen','-C',cwd];
  if(prior?.threadId)args.push('resume',prior.threadId);
  if(prompt?.trim()&&!prior?.threadId)args.push(prompt);
  ui=spawn(codex,args,{cwd,env,stdio:'inherit'});uiClosed=once(ui,'close');void uiClosed.catch(()=>{});
  const [code,signal]=await uiClosed;
  if(code!==0)throw Error('Native Codex terminal exited'+(signal?' ('+signal+')':''));
 }finally{
  try{
   controller.abort();ui?.kill('SIGTERM');
   await relay?.close();await controls?.close();
   if(server){server.kill('SIGTERM');const timer=setTimeout(killServer,1500);await serverClosed.catch(()=>{});clearTimeout(timer);killServer();}
   if(uiClosed)await Promise.race([uiClosed,new Promise(resolve=>setTimeout(()=>{ui?.kill('SIGKILL');resolve();},1500))]);
   process.off('exit',killServer);process.off('SIGINT',ignoreInterrupt);process.off('SIGTERM',stop);process.off('SIGHUP',stop);
   if(runtime)await rm(runtime,{recursive:true,force:true});
   await lock.clearMarker();
  }finally{await lock.file.close();}
 }
}

async function interactive({codex,cwd,session}){
 const config=readCodexPolicy(process.env.YAM_CODEX_ROUTE_CONFIG),prompt=process.env.YAM_CODEX_ROUTE_PROMPT;
 delete process.env.YAM_CODEX_ROUTE_CONFIG;delete process.env.YAM_CODEX_ROUTE_PROMPT;
 return runNativeCodex({codex,cwd,session,config,prompt});
}

async function main(){
 const {values}=parseArgs({options:{config:{type:'string'},cwd:{type:'string',default:process.cwd()},session:{type:'string'},codex:{type:'string'},interactive:{type:'boolean'},catalog:{type:'boolean'},'probe-model':{type:'string'},help:{type:'boolean'}}});
 if(values.help){console.log('Usage: node scripts/codex-auto-route.mjs --config <json> --session <absolute-dir> [--cwd <project>] < prompt.txt');return;}
 if(values.catalog){
  if(!isAbsolute(values.codex??''))throw Error('Invalid Codex executable');
  const config=JSON.parse(process.env.YAM_CODEX_ROUTE_CONFIG);delete process.env.YAM_CODEX_ROUTE_CONFIG;
  const controller=new AbortController();for(const name of ['SIGTERM','SIGINT','SIGHUP'])process.once(name,()=>controller.abort());
  const signal=AbortSignal.any([controller.signal,AbortSignal.timeout(values['probe-model']?70000:25000)]);
  console.log(JSON.stringify(await codexCatalog({config,codex:values.codex,cwd:values.cwd,probeModel:values['probe-model'],signal})));return;
 }
 if(values.interactive){
  if(values.config||!isAbsolute(values.codex??'')||!isAbsolute(values.session??''))throw Error('Invalid managed Codex routing launch');
  return interactive(values);
 }
 if(!values.config||!values.session||process.stdin.isTTY)throw Error('Supply --config, --session and a prompt on stdin; use --help for usage');
 const controller=new AbortController();
 for(const name of ['SIGINT','SIGTERM','SIGHUP'])process.on(name,()=>controller.abort(Error('Routing aborted')));
 let prompt='';
 process.stdin.setEncoding('utf8');
 for await(const chunk of process.stdin){
  prompt+=chunk;
  if(prompt.length>128000)throw Error('Prompt exceeds the supported length');
 }
 const config=JSON.parse(await readFile(values.config,'utf8'));
 console.log(JSON.stringify(await routeCodex({config,cwd:values.cwd,session:values.session,prompt,signal:controller.signal})));
}

if(process.argv[1]&&import.meta.url===pathToFileURL(resolve(process.argv[1])).href)
 main().catch(error=>{console.error(error instanceof SyntaxError?'Invalid routing JSON':error.message);process.exitCode=1;});
