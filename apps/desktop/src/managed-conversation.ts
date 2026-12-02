// Author: Jeff.Liu.
import {useEffect,useRef,useState} from "react";
import {isNativeConversationProgress,type NativeConversationProgress} from "./conversation-progress.ts";
import type {AgentState} from "./agent-events";
import type {ConversationInvoke} from "./conversation-view";

export type ManagedConversationTarget={adapter:"pi"|"omp"|"codex"|"claude"|"gemini"|"opencode"|"dsh"|"agy";sessionId:string;nativeId:string;generation:string;desktopGeneration:number;owner:number};
type Receipt="none"|"pending"|"accepted"|"rejected"|"unknown";
export type ManagedConversationMessage={id:string;role:"user"|"assistant";text:string;model?:string;provider?:string;effort?:string;durationMs?:number;truncated?:boolean;stopReason?:"max_tokens"|"max_turn_requests"|"refusal"};
type Choice={value:string;label:string};
type Control={id:string;category:"model"|"effort"|"permission";label:string;value:string;choices:Choice[]};
type Approval={id:string;title:string;detail:string;choices:Choice[]};
type NativeTurnExecution={turnId:string;model:string;provider?:string;effort?:string};
type Reply={nativeId:string;requestId:string|null;receipt:Receipt;ready:boolean;messages:ManagedConversationMessage[];beforeCursor?:string;expiredCursor?:string;historyLimited?:boolean;turnId?:string|null;controls?:Control[];approval?:Approval|null;approvalTooLarge?:boolean;unconfirmedOption?:string;progress?:NativeConversationProgress;execution?:NativeTurnExecution};
type Key={key:string;shiftKey:boolean;metaKey:boolean;ctrlKey:boolean;altKey:boolean;repeat:boolean;nativeEvent:{isComposing:boolean;keyCode:number}};
const cliSpace=/\p{White_Space}/u;
function conversationFlags(args:string){
 const flags:[number,number][]=[];
 let quote:string|null=null,word="",start=-1;
 const finish=(end:number)=>{if(word==="--yam-chat")flags.push([start,end]);word="";start=-1;};
 for(let index=0;index<args.length;index++){
  const character=args[index],next=args[index+1];
  if(quote===null&&cliSpace.test(character)){finish(index);continue;}
  if(start<0)start=index;
  if(character===quote)quote=null;
  else if(quote===null&&(character==="'"||character==='"'))quote=character;
  else if(character==="\\"&&quote!=="'"&&next!==undefined&&
   (next==='"'||next==="\\"||quote===null&&(next==="'"||cliSpace.test(next)))){word+=next;index++;}
  else word+=character;
 }
 if(quote!==null)return [];
 finish(args.length);
 return flags;
}
export const usesNativeConversation=(args:string|undefined)=>!!args&&conversationFlags(args).length>0;
export function nativeConversationArgs(args:string,enabled:boolean){
 const flags=conversationFlags(args);
 if(enabled)return flags.length?args:`${args.trim()} --yam-chat`.trim();
 for(const [start,end] of flags.reverse())args=args.slice(0,start)+args.slice(end);
 return args.trim();
}

export const supportsProcessConversation=(adapter:string)=>["claude","gemini","opencode","dsh","agy"].includes(adapter);
export function supportsLaunchConversation(adapter:string,routedCodex:boolean,args=""){
 if(adapter==="agy"){
  const native=nativeConversationArgs(args,false);
  return !native||/^--model [A-Za-z0-9][A-Za-z0-9._-]{0,199} --settings '\{"modelProvider":""\}'$/.test(native);
 }
 return supportsProcessConversation(adapter)||adapter==="pi"||adapter==="omp"||adapter==="codex"&&routedCodex;
}
export type SessionOpening="yam"|"conversation"|"terminal"|"iterm2";

export function launchOpening(adapter:string,args:string,requested:SessionOpening|null,routedCodex:boolean):SessionOpening{
 if(supportsProcessConversation(adapter)&&usesNativeConversation(args))return "conversation";
 requested??=adapter==="agy"&&nativeConversationArgs(args,false)?"yam":
  supportsLaunchConversation(adapter,routedCodex,args)?"conversation":"yam";
 if(requested==="conversation")return supportsLaunchConversation(adapter,routedCodex,args)?"conversation":"yam";
 return routedCodex?"yam":requested;
}

export function hasProcessConversation(launch:{adapter:string;mode:string;extra_args:string}|null|undefined){
 return !!launch&&launch.mode==="interactive"&&supportsProcessConversation(launch.adapter)&&usesNativeConversation(launch.extra_args);
}

export function canShowSessionConversation(session:{ssh?:unknown;launch?:Parameters<typeof hasProcessConversation>[0]}|null){
 const launch=session?.launch;
 if(!launch||session?.ssh)return false;
 if(launch.adapter==="codex")return true;
 return launch.mode==="interactive"&&(launch.adapter==="pi"||launch.adapter==="omp"||hasProcessConversation(launch));
}

export function composerSendKey(event:Key,modifier:boolean,mac=true){
 return event.key==="Enter"&&!event.shiftKey&&!event.altKey&&!event.repeat&&
  event.metaKey===(modifier&&mac)&&event.ctrlKey===(modifier&&!mac)&&!event.nativeEvent.isComposing&&event.nativeEvent.keyCode!==229;
}

export function managedConversationReply(value:unknown,nativeId:string,requestId:string|null):Reply|null{
 if(!value||typeof value!=="object")return null;
 const result=value as Reply;
 if(result.nativeId!==nativeId||result.requestId!==requestId||typeof result.ready!=="boolean"||
  !(result.turnId==null||typeof result.turnId==="string"&&result.turnId.length>0&&result.turnId.length<=128)||
  !["none","pending","accepted","rejected","unknown"].includes(result.receipt)||
  !Array.isArray(result.messages)||result.messages.length>16||!result.messages.every(message=>
   message&&typeof message.id==="string"&&["user","assistant"].includes(message.role)&&typeof message.text==="string"&&message.text.length<=4000&&
   (message.truncated===undefined||typeof message.truncated==="boolean")&&
   (message.stopReason===undefined||message.role==="user"&&["max_tokens","max_turn_requests","refusal"].includes(message.stopReason))&&
   [message.model,message.provider,message.effort].every(value=>value===undefined||typeof value==="string"&&value.length<=256&&!/[\p{Cc}\p{Cf}]/u.test(value))&&
   (message.durationMs===undefined||Number.isSafeInteger(message.durationMs)&&message.durationMs>=0)))return null;
 const string=(v:unknown,length:number)=>typeof v==="string"&&v.length>0&&v.length<=length;
 const execution=result.execution;
 if(execution!==undefined&&(!execution||!string(execution.turnId,128)||!goodExecutionText(execution.model)||
  [execution.provider,execution.effort].some(entry=>entry!==undefined&&!goodExecutionText(entry))))return null;
 if(result.expiredCursor!==undefined&&(result.receipt!=="rejected"||typeof result.expiredCursor!=="string"||
  !result.expiredCursor.length||result.expiredCursor.length>160||/[\p{Cc}\p{Cf}]/u.test(result.expiredCursor)))return null;
 if(result.historyLimited!==undefined&&typeof result.historyLimited!=="boolean")return null;
 if(result.beforeCursor!==undefined&&(typeof result.beforeCursor!=="string"||!result.beforeCursor.length||result.beforeCursor.length>160||
  /[\p{Cc}\p{Cf}]/u.test(result.beforeCursor)||result.beforeCursor!==result.messages[0]?.id))return null;
 if(result.approvalTooLarge!==undefined&&typeof result.approvalTooLarge!=="boolean"||
  result.progress!==undefined&&!isNativeConversationProgress(result.progress)||
  result.unconfirmedOption!==undefined&&!string(result.unconfirmedOption,128))return null;
 const choices=(list:Choice[])=>Array.isArray(list)&&list.length>0&&list.length<=200&&
  list.every(choice=>choice&&string(choice.value,256)&&string(choice.label,256))&&new Set(list.map(choice=>choice.value)).size===list.length;
 if(result.controls!==undefined&&(!Array.isArray(result.controls)||result.controls.length>3||
  !result.controls.every(control=>control&&string(control.id,128)&&["model","effort","permission"].includes(control.category)&&
   string(control.label,256)&&choices(control.choices)&&control.choices.some(choice=>choice.value===control.value))||
  new Set(result.controls.map(control=>control.id)).size!==result.controls.length))return null;
 if(result.approval!=null&&(!string(result.approval.id,128)||!string(result.approval.title,256)||!string(result.approval.detail,4000)||
  !choices(result.approval.choices)))return null;
 return result;
}

export function managedConversationText(text:string){
 return !!text.trim()&&!text.trimStart().startsWith("/")&&new TextEncoder().encode(text).length<=12*1024&&
  !/[\x00-\x08\x0b-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/u.test(text);
}

export async function readTaskMonitorConversation(
 target:Pick<ManagedConversationTarget,"sessionId"|"desktopGeneration">,invoke:ConversationInvoke,current:()=>boolean,
):Promise<{text:string|null;approval:boolean}|null>{
 const {sessionId,desktopGeneration}=target;
 if(!current()||!Number.isSafeInteger(desktopGeneration)||desktopGeneration<1)return null;
 const record=await invoke("get_session",{sessionId}) as {
  summary?:{session_id:string;ssh?:unknown;launch?:Parameters<typeof hasProcessConversation>[0]};status?:string;
  agent?:{generation?:string;agent_session_id?:string|null;integration?:string;phase?:string};
 }|null;
 if(!current()||record?.summary?.session_id!==sessionId||record.summary.ssh||!hasProcessConversation(record.summary.launch)||
  (record.status!=="running"&&record.status!=="starting"))return null;
 const agent=record.agent;
 if(agent?.integration!=="connected"||agent.phase==="shell"||typeof agent.generation!=="string"||!agent.generation||
  typeof agent.agent_session_id!=="string"||!agent.agent_session_id)return null;
 const nativeId=agent.agent_session_id;
 const value=await invoke("managed_conversation_control",{sessionId,generation:agent.generation,desktopGeneration,
  request:{action:"conversation-state",data:{nativeId,requestId:null}}});
 const state=current()?managedConversationReply(value,nativeId,null):null;
 if(!state||state.receipt!=="none")return null;
 const last=[...state.messages].reverse().find(message=>message.role==="assistant");
 return {text:last?.text??null,approval:!!state.approval};
}

type ConversationExecution=Pick<ManagedConversationMessage,"model"|"provider"|"effort">;
export type ConversationTurnRoute=ConversationExecution&{confirmed:boolean};
type CompletedPiTurn={generation:string;turnId?:string;start:number;end:number};
const goodExecutionText=(value:unknown):value is string=>
 typeof value==="string"&&value.length>0&&value.length<=256&&!/[\p{Cc}\p{Cf}]/u.test(value);

type RouteModel={model?:unknown;effort?:unknown};
type RouteSnapshot={state?:{generation?:unknown;phase?:unknown;turnId?:unknown;
 target?:RouteModel|null;dispatched?:RouteModel|null;actual?:(RouteModel&{at?:unknown;turnId?:unknown})|null}};
type RouteTurn={generation:string;turnId:string;start:number;pending?:boolean};
const routeState=(snapshot:unknown)=>(snapshot as RouteSnapshot|null)?.state;
function routedModel(route:RouteModel|null|undefined):ConversationExecution|null{
 if(!goodExecutionText(route?.model))return null;
 const separator=route.model.indexOf("/");
 if(separator<1||separator===route.model.length-1)return null;
 return {provider:route.model.slice(0,separator),model:route.model.slice(separator+1),
  ...(goodExecutionText(route.effort)&&route.effort!=="unknown"?{effort:route.effort}:{})};
}

export function piReplyExecution(snapshot:unknown,{generation,turnId,start,end}:CompletedPiTurn):ConversationExecution|null{
 const state=routeState(snapshot),actual=state?.actual;
 if(state?.generation!==generation||state?.phase!=="idle"||!actual)return null;
 if(actual.turnId!=null)return actual.turnId===turnId?routedModel(actual):null;
 // Legacy lifecycle timestamps have second precision. The starting second may include the previous reply.
 return typeof actual.at==="number"&&Number.isSafeInteger(actual.at)&&actual.at>=(start+1)*1000&&actual.at<(end+1)*1000
  ?routedModel(actual):null;
}

export function liveConversationRoute(snapshot:unknown,adapter:"pi"|"codex",turn:RouteTurn):ConversationExecution|null{
 const state=routeState(snapshot);
 if(state?.generation!==turn.generation)return null;
 if(adapter==="codex"){
  if(turn.pending)return state.phase==="pending"?routedModel(state.target):null;
  if(state.turnId!==turn.turnId)return null;
  return (state.phase==="working"||state.phase==="completed")?routedModel(state.dispatched):null;
 }
 if(state.turnId!==undefined&&state.turnId!==turn.turnId)return null;
 if(state.phase==="selected")return state.turnId===turn.turnId?routedModel(state.target):null;
 if(state.phase!=="working")return null;
 const actual=state.actual;
 if(actual?.turnId===turn.turnId||actual?.turnId===undefined&&typeof actual?.at==="number"&&turn.start>0&&actual.at>=(turn.start+1)*1000){
  return routedModel(actual)??routedModel(state.target);
 }
 return state.turnId===turn.turnId?routedModel(state.target):null;
}

export function useConversationTurnRoute(sessionId:string|null,adapter:"pi"|"codex"|null,agent:AgentState|undefined,invoke:ConversationInvoke){
 const generation=agent?.generation??"",turnId=agent?.turn_id??"",start=agent?.turn_started_at??0;
 const pending=adapter==="codex"&&!!agent?.route_pending;
 const working=pending||agent?.phase==="working"||agent?.phase==="needs_permission";
 const ended=agent?.phase==="response_finished"||agent?.phase==="needs_attention";
 const end=ended?agent?.last_state_at??0:0;
 const key=adapter&&sessionId&&generation&&agent?.integration==="connected"&&(working||ended)&&(turnId||pending)?
  JSON.stringify([sessionId,adapter,generation,pending?["pending",turnId]:turnId]):"";
 const [selection,setSelection]=useState<{key:string;route:ConversationTurnRoute}|null>(null);
 useEffect(()=>{
  if(!key||!adapter||!sessionId)return;
  const routeAdapter=adapter;
  let active=true,timer:ReturnType<typeof setTimeout>|undefined,settledReads=0;
  async function refresh(){
   const snapshot=await invoke("get_pi_routing",{sessionId}).catch(()=>null);
   if(!active)return;
   const execution=working
    ?liveConversationRoute(snapshot,routeAdapter,{generation,turnId,start,pending})
    :routeAdapter==="codex"?routeState(snapshot)?.phase==="completed"?liveConversationRoute(snapshot,routeAdapter,{generation,turnId,start}):null
    :start>0&&end>=start?piReplyExecution(snapshot,{generation,turnId,start,end}):null;
   if(execution)setSelection(previous=>previous?.key===key&&previous.route.model===execution.model&&
    previous.route.effort===execution.effort&&previous.route.provider===execution.provider&&previous.route.confirmed===!working
    ?previous:{key,route:{...execution,confirmed:!working}});
   else setSelection(previous=>previous?.key===key?null:previous);
   if(working||!execution&&++settledReads<3)timer=setTimeout(refresh,350);
  }
  void refresh();
  return()=>{active=false;clearTimeout(timer);};
 },[key,working,start,end,invoke]);
 return selection?.key===key&&selection.route.confirmed===!working?selection.route:null;
}

export function useManagedConversation(target:ManagedConversationTarget|null,invoke:ConversationInvoke){
 const key=target?JSON.stringify(target):"";
 const [,render]=useState(0);
 const latest=useRef<{key:string;state:Reply|null}>({key:"",state:null});
 const configurationRevision=useRef(0);
 const visible=useRef(key);visible.current=key;
 async function request(action:"conversation-state"|"conversation-send"|"conversation-interrupt"|"conversation-config"|"conversation-approval",requestId:string|null,data:Record<string,string>={}):Promise<Reply|null>{
  if(!target||visible.current!==key)return null;
  try{
   const {sessionId,generation,desktopGeneration,nativeId}=target;
   const value=await invoke("managed_conversation_control",{sessionId,generation,desktopGeneration,request:{action,data:{nativeId,requestId,...data}}});
   if(visible.current!==key)return null;
   if(value&&typeof value==="object"&&"rejected" in value&&value.rejected===true)return action==="conversation-state"?null:{nativeId,requestId,receipt:"rejected",ready:false,messages:[]} as const satisfies Reply;
   return managedConversationReply(value,nativeId,requestId);
  }catch{return null;}
 }
 useEffect(()=>{
  if(!key)return;
  let active=true,timer:ReturnType<typeof setTimeout>|undefined;
  async function refresh(){
   const revision=configurationRevision.current;
   const value=await request("conversation-state",null);
   if(!active)return;
   const state=value?.receipt==="none"?value:null;
   if(revision===configurationRevision.current&&(latest.current.key!==key||JSON.stringify(state)!==JSON.stringify(latest.current.state))){
    latest.current={key,state};render(value=>value+1);
   }
   timer=setTimeout(refresh,state?.turnId||state?.progress?350:900);
  }
  void refresh();
  return()=>{active=false;clearTimeout(timer);};
 },[key]);
 const state=latest.current.key===key?latest.current.state:null;
 if(!target||!state)return null;
 async function change(action:"conversation-config"|"conversation-approval",data:Record<string,string>){
  const reply=await request(action,null,data);
  if(action==="conversation-config"&&reply&&(reply.receipt==="accepted"||reply.receipt==="unknown")){
   configurationRevision.current++;
   latest.current={key,state:{...reply,receipt:"none"}};
   render(value=>value+1);
  }
  return reply?.receipt??"unknown";
 }
 return {key,state,adapter:target.adapter,
  async readEarlier(beforeMessageId:string){
   if(target.adapter==="codex")return null;
   const page=await request("conversation-state",null,{beforeMessageId});
   if(page?.receipt==="rejected"&&page.expiredCursor===beforeMessageId)return {expiredCursor:beforeMessageId};
   return page?.receipt==="none"?page:null;
  },
  async send(requestId:string,text:string){
   const reply=await request("conversation-send",requestId,{text});
   if(reply?.turnId&&(reply.receipt==="pending"||reply.receipt==="accepted")){
    configurationRevision.current++;
    latest.current={key,state:{...reply,receipt:"none"}};
    render(value=>value+1);
   }
   return reply?.receipt??"unknown";
  },
  async check(requestId:string){
   const receipt=(await request("conversation-state",requestId))?.receipt;
   return receipt==="accepted"||receipt==="pending"||["codex","gemini","opencode","dsh","agy"].includes(target.adapter)&&receipt==="rejected"?receipt:"unknown";
  },
  async interrupt(){return state.turnId?(await request("conversation-interrupt",null,{turnId:state.turnId}))?.receipt??"unknown":"rejected";},
  configure:(option:string,value:string)=>change("conversation-config",{option,value}),
  approve:(approvalId:string,value:string)=>change("conversation-approval",{approvalId,value}),
 };
}
