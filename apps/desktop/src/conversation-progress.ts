// Author: Jeff.Liu. Progress is derived from acknowledged CLI events and local sends.
import type {AgentState} from './agent-events';

const nativeLabels={
 waiting:'Waiting for a reply…',
 thinking:'Model is reasoning…',
 tool:'Running tools…',
 reply:'Receiving a reply…',
} as const;
type NativeStage=keyof typeof nativeLabels;
export type NativeConversationProgress={stage:NativeStage;startedAt:number};
export type ConversationActivity={label:string;startedAt?:number;endedAt?:number};
export type ConversationSubmission={startedAt:number;state:string;previousTurnId?:string|null;turnId?:string};

function time(value:unknown):value is number{
 return typeof value==='number'&&Number.isSafeInteger(value)&&value>0;
}
export function isNativeConversationProgress(value:unknown):value is NativeConversationProgress{
 if(!value||typeof value!=='object')return false;
 const row=value as NativeConversationProgress;
 return Object.keys(row).length===2&&Object.prototype.hasOwnProperty.call(nativeLabels,row.stage)&&time(row.startedAt);
}
export function conversationProgress({agent:observedAgent,status,available,nativeProgress,activeTurn,approval,submission}:{
 agent?:Pick<AgentState,'integration'|'phase'|'turn_id'|'route_pending'|'last_state_at'|'turn_started_at'>;
 status:string;available:boolean;nativeProgress?:NativeConversationProgress;activeTurn?:boolean;approval?:boolean;submission?:ConversationSubmission;
}):ConversationActivity|null{
 if(status!=='running'&&status!=='starting')return null;
 const local=submission&&(!submission.turnId||!observedAgent?.turn_id||submission.turnId===observedAgent.turn_id)?submission:undefined;
 const agent=local&&observedAgent?.turn_id===local.previousTurnId?undefined:observedAgent;
 if(local&&nativeProgress&&nativeProgress.startedAt<local.startedAt)nativeProgress=undefined;
 const connected=agent?.integration==='connected';
 const awaitingApproval=approval||connected&&agent.phase==='needs_permission';
 const routing=connected&&agent.route_pending;
 const working=!!nativeProgress||activeTurn||connected&&agent.phase==='working';
 const observed=time(agent?.last_state_at)?agent.last_state_at*1000:undefined;
 const turnStartedAt=time(agent?.turn_started_at)?agent.turn_started_at*1000:undefined;
 const startedAt=local?.startedAt??turnStartedAt??nativeProgress?.startedAt??observed;
 if((working||routing||awaitingApproval||local)&&!available)
  return local?{label:'Live progress unavailable',startedAt:local.startedAt}:{label:'Live progress unavailable'};
 const outcome=agent?.phase;
 const label=outcome==='response_finished'||outcome==='needs_attention'?'Response finished':
  outcome==='interrupted'?'Round interrupted':outcome==='failed'?'Round failed':null;
 if(connected&&agent.turn_id&&label&&turnStartedAt!==undefined&&observed!==undefined&&observed>=turnStartedAt&&
   (!nativeProgress||observed+999>=nativeProgress.startedAt))
  return {label,startedAt:local?.startedAt??turnStartedAt,endedAt:observed};
 if(awaitingApproval)return {label:'Waiting for approval…',startedAt};
 if(routing)return {label:'Selecting a model…',startedAt};
 if(working)return {label:nativeProgress?nativeLabels[nativeProgress.stage]:'Waiting for a reply…',startedAt};
 return local?{label:local.state==='accepted'?'Waiting for a reply…':'Sending to the CLI…',startedAt}:null;
}
export function elapsedConversationTime(startedAt:number,now:number){
 const seconds=Math.floor(Math.max(0,now-startedAt)/1000);
 return `${Math.floor(seconds/60)}:${String(seconds%60).padStart(2,'0')}`;
}
