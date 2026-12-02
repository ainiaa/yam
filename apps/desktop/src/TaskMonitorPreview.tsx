// Author: Jeff.Liu. Read-only native conversation preview for one visible terminal pane.
import {useEffect,useRef,useState} from 'react';
import {readTaskMonitorConversation} from './managed-conversation';
import type {ConversationInvoke} from './conversation-view';
import {t} from './i18n';

type Snapshot={text:string|null;approval:boolean};

export function TaskMonitorPreview({sessionId,desktopGeneration,index,enabled,running,invoke,current}:{
 sessionId:string;desktopGeneration:number;index:number;enabled:boolean;running:boolean;
 invoke:ConversationInvoke;current:()=>boolean;
}) {
 const [snapshot,setSnapshot]=useState<Snapshot|null>(null);
 const check=useRef(current);
 check.current=current;
 useEffect(()=>{
  if(!enabled)return;
  let active=true,timer:ReturnType<typeof setTimeout>;
  const valid=()=>active&&check.current();
  async function read(){
   if(!valid())return;
   if(document.visibilityState!=="hidden"){
    let result:Snapshot|null=null;
    try{result=await readTaskMonitorConversation({sessionId,desktopGeneration},invoke,valid);}catch{ /* Keep the last readable reply on a transient error. */ }
    if(!valid())return;
    setSnapshot(previous=>result
     ? previous?.text===result.text&&previous.approval===result.approval?previous:result
     :previous?.approval?{...previous,approval:false}:previous);
   }
   timer=setTimeout(read,2500);
  }
  timer=setTimeout(read,index*120);
  return()=>{active=false;clearTimeout(timer);};
 },[sessionId,desktopGeneration,index,enabled]);
 return <div className="task-monitor-preview">
  {running&&enabled&&snapshot?.approval&&<div className="task-monitor-preview-bar"><span role="status">{t('Permission required')}</span></div>}
  {snapshot?.text?<pre aria-label={t('Latest reply')}>{snapshot.text}</pre>:<p>{t(running?'Waiting for a conversation reply.':'Conversation preview unavailable.')}</p>}
 </div>;
}
