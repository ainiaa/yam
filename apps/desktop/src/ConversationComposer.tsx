// Author: Jeff.Liu.
import {useEffect,useId,useRef,useState} from "react";
import {ArrowUpRight,Copy,Square} from "lucide-react";
import {Select} from "./Select";
import {t} from "./i18n";
import {composerSendKey,managedConversationText,type ConversationTurnRoute,type useManagedConversation} from "./managed-conversation";
import {conversationProgress,elapsedConversationTime,type ConversationActivity,type ConversationSubmission} from "./conversation-progress";
import type {AgentState} from "./agent-events";
import {routingModelOptions,routingModelPresentation,type PiConversationCatalog} from "./PiRouting";
import type {useConversationRoutingPolicy} from "./conversation-routing-policy";

const adapters = new Set(["pi","omp","codex","claude","gemini","opencode","dsh","agy"]);
const draftLimit = 16;
const showApprovalText=(value:string)=>value.replace(/[\p{Cf}\x00-\x08\x0b-\x1f\x7f-\x9f]/gu,
 char=>"\\u{"+char.codePointAt(0)!.toString(16)+"}");

export function conversationComposerSession(session:{session_id:string;ssh?:unknown;launch?:{adapter:string;mode:string}|null}|null,status:string){
 return status==="running"&&session&&!session.ssh&&session.launch?.mode==="interactive"&&adapters.has(session.launch.adapter)
  ? session.session_id : null;
}

function ConversationProgress({activity}:{activity:ConversationActivity}){
 const {label,startedAt,endedAt}=activity;
 const running=endedAt===undefined&&label!=="Live progress unavailable";
 const ticking=endedAt===undefined&&(running||startedAt!==undefined);
 const [now,setNow]=useState(Date.now);
 const [observedSince,setObservedSince]=useState(Date.now);
 useEffect(()=>{
  if(!ticking)return;
  if(startedAt===undefined)setObservedSince(Date.now());
  setNow(Date.now());
  const timer=setInterval(()=>setNow(Date.now()),1000);
  return()=>clearInterval(timer);
 },[startedAt,ticking]);
 const start=startedAt??(running?observedSince:undefined);
 return <div className="conversation-progress" data-running={running} data-animate={running&&label!=="Waiting for approval…"}>
  <span className="conversation-progress-indicator" aria-hidden="true">
   <i className="conversation-progress-dot" aria-hidden="true"/>
   {running&&<><i className="conversation-progress-dot" aria-hidden="true"/><i className="conversation-progress-dot" aria-hidden="true"/></>}
  </span>
  <span role="status">{t(label)}</span>
  {start!==undefined&&<span className="conversation-progress-clock">{t(endedAt===undefined?"Elapsed time":"Took")} <time className="conversation-progress-time" dateTime={`PT${Math.max(0,Math.floor(((endedAt??now)-start)/1000))}S`} title={t("Elapsed time")}>{elapsedConversationTime(start,endedAt??now)}</time></span>}
 </div>;
}

export function ConversationComposer({sessionId,visible,native=null,managed=false,modifier=false,mac=true,agent,sessionStatus="running",available=true,turnRoute,routingPolicy,piModels,onRoutingDetails,onStopSession,onAcceptedPrompt}:{sessionId:string|null;visible:boolean;managed?:boolean;modifier?:boolean;mac?:boolean;native?:ReturnType<typeof useManagedConversation>;agent?:AgentState;sessionStatus?:string;available?:boolean;turnRoute?:ConversationTurnRoute|null;routingPolicy?:ReturnType<typeof useConversationRoutingPolicy>;piModels?:PiConversationCatalog['models'];onRoutingDetails?:()=>void;onStopSession?:()=>void;onAcceptedPrompt?:(id:string,text:string)=>void}){
 const id=useId();
 const [drafts,setDrafts]=useState(()=>new Map<string,string>());
 const [result,setResult]=useState<{sessionId:string;text:string;copied:boolean}|null>(null);
 const [stopStatus,setStopStatus]=useState<{key:string;result:string}|null>(null);
 const stopping=useRef<string|null>(null);
 const changing=useRef(new Set<string>());
 const [optionStatus,setOptionStatus]=useState<{key:string;result:string;selection?:{id:string;value:string}}|null>(null);
 const [,render]=useState(0);
 const sending=useRef(new Map<string,ConversationSubmission&{scope:string;requestId:string;text:string}>());
 const revision=useRef(0);
 const turnId=agent?.turn_id;
 useEffect(()=>{
  if(!sessionId||!turnId)return;
  const request=sending.current.get(sessionId);
  if(request&&(!native||request.scope===native.key)&&!request.turnId&&request.previousTurnId!==turnId)request.turnId=turnId;
 },[sessionId,native?.key,turnId]);
 if(!sessionId||!visible)return null;
 const target=sessionId,draft=drafts.get(target)??"";
 const delivery=sending.current.get(target);
 const stopKey=native?.state.turnId?JSON.stringify([native.key,native.state.turnId]):null;
 const locked=!!delivery&&["sending","pending","unknown"].includes(delivery.state);
 const submission=delivery&&(!native||delivery.scope===native.key)&&["sending","pending","accepted"].includes(delivery.state)?delivery:undefined;
 const activity=conversationProgress({agent,status:sessionStatus,available,nativeProgress:native?.state.progress,
  activeTurn:!!stopKey,approval:!!native?.state.approval,
  submission});
 const messages=native?.state.messages;
 const latestMessage=messages?.[messages.length-1];
 const running=!!activity&&activity.endedAt===undefined;
 const finished=activity?.label==="Response finished";
 const reported=native?.state.execution;
 const selected=!onRoutingDetails&&reported&&(running
  ?reported.turnId===(native?.state.turnId??turnId)&&(!submission||reported.turnId===submission.requestId||reported.turnId!==submission.previousTurnId)
  :finished&&reported.turnId===turnId&&!native?.state.turnId)?reported:null;
 const awaitingNewTurn=running&&submission&&turnId===submission.previousTurnId&&!agent?.route_pending;
 const modelOption=native?.state.controls?.find(control=>control.category==="model");
 const effortOption=native?.state.controls?.find(control=>control.category==="effort");
 // Old bridges expose only native config. Their concrete choices remain valid for direct turns.
 const legacySelection=running&&!awaitingNewTurn&&!onRoutingDetails&&!reported&&modelOption&&
  !["auto","automatic","default","unknown"].includes(modelOption.value.toLowerCase())
  ?{model:modelOption.choices.find(choice=>choice.value===modelOption.value)?.label??modelOption.value,provider:undefined,
    effort:effortOption?.value==="auto"?undefined:effortOption?.value}:null;
 const restoredReply=!activity&&!submission&&agent?.integration==="connected"&&agent.phase==="idle"&&!turnId;
 const usedExecution=(finished&&!onRoutingDetails||restoredReply)&&latestMessage?.role==="assistant"&&latestMessage.model?latestMessage:null;
 const execution=available?(selected??(!awaitingNewTurn?turnRoute??legacySelection??usedExecution:null)):null;
 const executionLabel=!running&&(execution===usedExecution||execution===selected||turnRoute?.confirmed)
  ?"Latest reply used: {{value0}} · {{value1}}":"Selected for this turn: {{value0}} · {{value1}}";
 const progress=activity?<ConversationProgress key={target} activity={activity}/>:null;
 const canSend=!!native?.state.ready&&!running&&!locked&&!routingPolicy?.busy&&!routingPolicy?.pending&&!changing.current.has(native.key)&&managedConversationText(draft)&&!(native.adapter==="gemini"&&draft.trimStart().startsWith("$"));
 const confirmedOption=optionStatus?.result==="unknown"&&native?.state.ready&&native.state.controls?.some(control=>
  control.id===optionStatus.selection?.id&&control.value===optionStatus.selection?.value);
 const piCatalog=piModels?new Map(piModels.map(model=>[model.key,model])):null;
 const allowedModel=(value:string)=>native?.adapter!=="pi"||!piCatalog||value==="auto"||piCatalog.has(value);
 function edit(text:string){
  setDrafts(previous=>{
   const next=new Map(previous);
   next.delete(target);
   if(text)next.set(target,text);
   if(next.size>draftLimit)next.delete(next.keys().next().value!);
   return next;
  });
 }
 async function copy(){
  if(!draft.trim())return;
  const request=++revision.current;
  let copied=false;
  try{await navigator.clipboard.writeText(draft);copied=true;}catch{/* Keep the draft available for manual selection. */}
  if(request===revision.current)setResult({sessionId:target,text:draft,copied});
 }
 async function send(){
  if(!native||!canSend||routingPolicy?.isChanging()||changing.current.has(native.key)||["sending","pending","unknown"].includes(sending.current.get(target)?.state??""))return;
  const request={scope:native.key,requestId:crypto.randomUUID(),text:draft,state:"sending",startedAt:Date.now(),previousTurnId:turnId};
  sending.current.set(target,request);render(value=>value+1);
  let receipt=await native.send(request.requestId,request.text);
  for(let attempt=0;receipt==="pending"&&attempt<5;attempt++){
   if(attempt)await new Promise(resolve=>setTimeout(resolve,300));
   receipt=await native.check(request.requestId);
  }
  request.state=receipt;
  if(request.state==="accepted")clearSent(request.text);
  render(value=>value+1);
 }
 function clearSent(text:string){
  onAcceptedPrompt?.(target,text);
  setDrafts(previous=>{
   if(previous.get(target)!==text)return previous;
   const next=new Map(previous);next.delete(target);return next;
  });
 }
 async function check(){
  if(!native||!delivery||delivery.scope!==native.key||delivery.state==="sending")return;
  delivery.state="sending";render(value=>value+1);
  delivery.state=await native.check(delivery.requestId);
  if(delivery.state==="accepted")clearSent(delivery.text);
  render(value=>value+1);
 }
 async function stop(){
  if(!native||!stopKey||stopping.current===stopKey)return;
  stopping.current=stopKey;setStopStatus({key:stopKey,result:"pending"});
  const result=await native.interrupt();
  if(stopping.current===stopKey){if(result==="rejected")stopping.current=null;setStopStatus({key:stopKey,result});}
 }
 async function change(kind:"configure"|"approve",id:string,value:string){
  if(!native||kind==="configure"&&(routingPolicy?.isChanging()||routingPolicy?.pending))return;
  if(kind==="configure"&&id==="model"&&!allowedModel(value))return;
  const key=kind==="approve"?JSON.stringify([native.key,id]):native.key;
  if(changing.current.has(key))return;
  changing.current.add(key);
  if(changing.current.size>32)changing.current.delete(changing.current.values().next().value!);
  setOptionStatus({key:native.key,result:"pending"});
  const result=await native[kind](id,value);
  if(kind==="configure"||result==="rejected")changing.current.delete(key);
  setOptionStatus(previous=>previous?.key!==native.key?previous:result==="pending"?null:{key:native.key,result,selection:kind==="configure"?{id,value}:undefined});
 }
 const status=stopStatus?.key===stopKey&&["pending","accepted"].includes(stopStatus.result)?t("Stopping the current response…")
  :stopStatus?.key===stopKey&&stopStatus?.result==="unknown"?t("Stop result is unconfirmed. Check the original terminal.")
  :stopStatus?.key===stopKey&&stopStatus?.result==="rejected"?t("The CLI did not accept the stop request.")
  :delivery?.state==="sending"?null
  :delivery?.state==="pending"||delivery?.state==="unknown"?t("Delivery is unconfirmed. Check the original session before sending again.")
  :delivery?.state==="rejected"?t("The CLI did not accept the message. Your draft is still here.")
  :result?.sessionId===target&&result.text===draft
   ?result.copied?t(managed?"Draft copied.":"Draft copied. Paste it in the original terminal."):t("Could not copy the draft. You can still select the text.")
   :native?.state.ready||running?null:native?t("The original editor must be empty and idle to send."):managed?t("Waiting for the native CLI to connect."):t("Use the original terminal to submit this draft.");
 const controls=native?.state.controls??[];
 const automaticReasoning=native?.adapter==="pi"&&controls.some(control=>control.category==="model"&&control.value==="auto")&&!controls.some(control=>control.category==="effort");
 const sendLabel=native?.adapter==="omp"?t("Send to OMP"):native?.adapter==="codex"?t("Send to Codex"):native?.adapter==="claude"?t("Send to Claude"):native?.adapter==="gemini"?t("Send to Gemini"):native?.adapter==="opencode"?t("Send to OpenCode"):native?.adapter==="agy"?t("Send to Antigravity"):native?.adapter==="dsh"?t("Send to DeepSeek Harness"):t("Send to Pi");
 function renderControl(control:typeof controls[number]){
  const label=t(control.label),piModel=control.category==="model"&&native?.adapter==="pi";
  const selectedChoice=control.choices.find(choice=>choice.value===control.value);
  const selected=piModel&&control.value!=="auto"
   ?routingModelPresentation(control.value,piCatalog?.get(control.value)).label:t(selectedChoice?.label??control.value);
  const models=piModel?control.choices.filter(({value})=>value!=="auto"&&(allowedModel(value)||value===control.value)).map(choice=>({
   ...piCatalog?.get(choice.value),key:choice.value,name:choice.label,disabled:allowedModel(choice.value)?undefined:true,
  })):[];
  const choices=piModel?control.choices.filter(choice=>choice.value==="auto"):control.choices;
  return <Select key={control.id} className={`composer-picker composer-picker-${control.category}`} aria-label={label} title={`${label} · ${selected}`}
   searchLabel={control.category==="model"&&(piModel||choices.length>8)?t("Search models"):undefined}
   value={control.value} disabled={(!native?.state.ready&&native?.state.unconfirmedOption!==control.id)||locked||routingPolicy?.busy||!!routingPolicy?.pending||!!native&&changing.current.has(native.key)}
   onChange={event=>void change("configure",control.id,event.currentTarget.value)}>
   {choices.map(choice=><option key={choice.value} value={choice.value}>{t(choice.label)}</option>)}
   {routingModelOptions(models)}
  </Select>;
 }
 return <>
 {progress}
 {execution?.model&&<div className="conversation-turn-route" role="status">
  {execution.provider==="yam-local"?t("Local reply"):t(executionLabel,{
   value0:execution.model,value1:execution.effort==="default"?t("CLI default"):execution.effort&&execution.effort!=="unknown"?t(execution.effort):t("Reasoning not confirmed"),
  })}
 </div>}
 {(routingPolicy||controls.some(control=>control.category!=="permission")||onRoutingDetails)&&<div className="conversation-next">
  <span>{t("Next message")}</span>
  {controls.filter(control=>control.category!=="permission").map(renderControl)}
  {routingPolicy&&<div className="composer-strategy"><span aria-hidden="true">{t("Routing strategy")}</span><Select className="composer-picker composer-picker-strategy" aria-label={t("Automatic routing strategy")} title={t("Automatic routing strategy")}
   value={routingPolicy.current} disabled={!routingPolicy.ready||running||locked||!!native&&changing.current.has(native.key)}
   onChange={event=>{if(!running&&!changing.current.has(native?.key??"")&&!['sending','pending','unknown'].includes(sending.current.get(target)?.state??""))return routingPolicy.choose(event.currentTarget.value);}}>
   {routingPolicy.choices.map(choice=><option key={choice.value} value={choice.value} disabled={choice.disabled}>{t(choice.label)}</option>)}
  </Select></div>}
  {automaticReasoning&&<span className="composer-auto-effort" title={t("Reasoning follows execution rules")}>{t("Automatic reasoning")}</span>}
  {onRoutingDetails&&<button type="button" onClick={onRoutingDetails}>{t("Routing details")}</button>}
 </div>}
 {routingPolicy&&(routingPolicy.busy||routingPolicy.pending||routingPolicy.error)&&<small className="conversation-turn-route" role="status">{
  routingPolicy.busy?t("Applying routing strategy…"):routingPolicy.pending?t("Routing change queued: {{value0}}",{value0:t(routingPolicy.pending)}):t("Routing change could not be confirmed. Check the active strategy.")
 }</small>}
 <div className="conversation-composer">
  <label className="sr-only" htmlFor={id}>{t("Message draft")}</label>
  <textarea id={id} key={sessionId} rows={Math.min(7,draft.split("\n").length)} value={draft} spellCheck={false}
   placeholder={t("Write a message for this session…")} onChange={event=>edit(event.currentTarget.value)}
   onKeyDown={native?event=>{if(composerSendKey(event,modifier,mac)&&canSend){event.preventDefault();void send();}}:undefined}/>
  {native?.state.approvalTooLarge&&<small role="status">{t("A tool request was cancelled because its full details were too long to review.")}</small>}
  {native?.state.approval&&<div className="conversation-tool-approval">
   <strong>{t("Tool approval requested")} · {showApprovalText(native.state.approval.title)}</strong>
   <pre>{showApprovalText(native.state.approval.detail)}</pre>
   {native.state.approval.choices.map(choice=><button type="button" key={choice.value}
    disabled={changing.current.has(JSON.stringify([native.key,native.state.approval?.id]))}
    onClick={()=>void change("approve",native.state.approval!.id,choice.value)}>{t(choice.label)}</button>)}
  </div>}
  {native&&optionStatus?.key===native.key&&optionStatus.result!=="accepted"&&!confirmedOption&&<small role="status">{
   optionStatus.result==="pending"?t("Waiting for the CLI to confirm…"):optionStatus.result==="rejected"?t("The CLI rejected the change."):t("The CLI could not confirm the change.")
  }</small>}
  {status&&<div className="conversation-composer-feedback">
   <span role="status">{status}</span>
   {locked&&delivery?.state!=="sending"&&<>
    {native?.key===delivery?.scope&&<button type="button" onClick={check}>{t("Check delivery")}</button>}
    <button type="button" onClick={()=>{sending.current.delete(target);render(value=>value+1);}}>{t("I checked the original session")}</button>
   </>}
  </div>}
  <div className="conversation-composer-toolbar">
   <div className="composer-permission">
    {controls.filter(control=>control.category==="permission").map(renderControl)}
    <button type="button" className="composer-copy" aria-label={t("Copy draft")} title={t("Copy draft")} onClick={copy} disabled={!draft.trim()}><Copy aria-hidden="true"/></button>
   </div>
   <div className="composer-options">
    {stopKey?<button type="button" className="composer-submit composer-stop" aria-label={t("Stop current response")} title={t("Stop current response")} onClick={stop} disabled={!available||stopping.current===stopKey}><Square aria-hidden="true"/><span>{t("Stop response")}</span></button>:
     running&&onStopSession?<button type="button" className="composer-submit composer-stop" disabled={!available} onClick={onStopSession}><Square aria-hidden="true"/><span>{t("Stop session")}</span></button>:
     native&&<button type="button" className="composer-submit" aria-label={sendLabel} title={sendLabel} aria-keyshortcuts={modifier?(mac?"Meta+Enter":"Control+Enter"):"Enter"} onClick={send} disabled={!canSend}><ArrowUpRight aria-hidden="true"/></button>}
   </div>
  </div>
 </div></>;
}
