import {useEffect,useRef,useState} from "react";
import {codexRoutingConfig,compatibleRoutingPolicies,launchRoutingPolicy,routingPolicyPayload,type RoutingPolicy} from "./routing-policies.ts";
import type {ConversationInvoke} from "./conversation-view";

type Adapter="pi"|"codex";
type PolicyMode={enabled:boolean;policyId:string|null;name:string|null;pending:string|null};
type PolicyState=PolicyMode&{revision:number};

export function conversationPolicyState(reply:unknown,generation:string,adapter:Adapter):PolicyState|null{
 const state=(reply as {state?:{generation?:string;revision:number;mode?:{enabled:boolean;policyId:string|null;policyName:string|null;pending:string|null};enabled:boolean;policyId:string|null;name:string;pending?:{name?:string}|null}}|null)?.state;
 if(!state||state.generation!==generation||!Number.isSafeInteger(state.revision)||state.revision<0)return null;
 const mode=adapter==="pi"?state.mode:state;
 if(!mode||typeof mode.enabled!=="boolean")return null;
 return {revision:state.revision,enabled:mode.enabled,policyId:typeof mode.policyId==="string"?mode.policyId:null,
  name:(adapter==="pi"?state.mode?.policyName:state.name)??null,
  pending:(adapter==="pi"?state.mode?.pending:state.pending?.name)??null};
}

export function useConversationRoutingPolicy(sessionId:string|null,adapter:Adapter|null,generation:string,owner:number,policies:RoutingPolicy[],invoke:ConversationInvoke){
 const key=sessionId&&adapter&&generation?JSON.stringify([sessionId,adapter,generation,owner]):"";
 const currentKey=useRef(key);currentKey.current=key;
 const [observed,setObserved]=useState<{key:string;state:PolicyState|null}|null>(null);
 const [error,setError]=useState<string|null>(null);
 const [queued,setQueued]=useState<{key:string;value:string;revision:number}|null>(null);
 const flight=useRef<string|null>(null);
 const [,render]=useState(0);
 const epoch=useRef(0);
 function observe(state:PolicyState|null){
  setObserved(previous=>previous?.key===key&&previous.state&&state&&previous.state.revision>=state.revision?previous:{key,state});
 }
 useEffect(()=>{
  if(!key||!sessionId||!adapter)return;
  let active=true,timer:ReturnType<typeof setTimeout>|undefined;
  async function refresh(){
   const version=epoch.current;
   if(flight.current!==key){
    const reply=await invoke("get_pi_routing",{sessionId}).catch(()=>null);
    if(active&&currentKey.current===key&&version===epoch.current)observe(conversationPolicyState(reply,generation,adapter!));
   }
   if(active)timer=setTimeout(refresh,1000);
  }
  void refresh();return()=>{active=false;clearTimeout(timer);};
 },[key,invoke]);

 if(!key||!adapter||!sessionId)return null;
 const state=observed?.key===key?observed.state:null;
 const rows=compatibleRoutingPolicies(policies,adapter);
 const current=state?.enabled?state.policyId??launchRoutingPolicy:"";
 const choices=rows.map(row=>({value:row.id,label:row.name,disabled:false}));
 if(!choices.some(row=>row.value===current))choices.unshift({value:current,label:current?state?.name??"Current launch policy":state?"Do not enable routing":"Waiting for routing state…",disabled:true});
 const busy=flight.current===key;
 async function choose(value:string){
  const row=rows.find(row=>row.id===value);
  if(!row||!state||value===current||state.pending||currentKey.current!==key||flight.current!==null)return;
  flight.current=key;epoch.current++;setError(null);setQueued(null);render(value=>value+1);
  try{
   const policy=row.adapter==="pi"?routingPolicyPayload(row):{id:row.id,name:row.name,config:JSON.stringify(codexRoutingConfig(row.setup))};
   const snapshot=conversationPolicyState(await invoke("get_pi_routing",{sessionId}),generation,adapter!);
   if(currentKey.current!==key)return;
   if(!snapshot||snapshot.pending){setError(key);return;}
   observe(snapshot);
   if(snapshot.enabled&&snapshot.policyId===value)return;
   const reply=await invoke("pi_routing_control",{sessionId,generation,request:{action:"mode",revision:snapshot.revision,data:{policy}}});
   if(currentKey.current!==key)return;
   const result=conversationPolicyState(reply,generation,adapter!);
   if(!result||result.revision<snapshot.revision){setError(key);return;}
   observe(result);
   if(result.pending)setQueued({key,value,revision:result.revision});
   else if(!result.enabled||result.policyId!==value)setError(key);
  }catch{if(currentKey.current===key)setError(key);}
  finally{flight.current=null;epoch.current++;render(value=>value+1);}
 }
 const queueFailed=queued?.key===key&&!!state&&!state.pending&&state.revision>queued.revision&&current!==queued.value;
 return {current,choices,busy,ready:!!state&&!state.pending&&flight.current===null&&rows.some(row=>row.id!==current),pending:state?.pending,
  error:error===key||queueFailed,isChanging:()=>flight.current===key,choose};
}
