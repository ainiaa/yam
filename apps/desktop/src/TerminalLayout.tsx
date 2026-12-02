import {createPortal} from "react-dom";
import {ArrowUpRight} from "lucide-react";
import {t} from "./i18n";
// Author: Jeff.Liu. Stable pane hosts and node-local accessible split controls.
import {useEffect,useRef,useState} from "react";
import type {CSSProperties} from "react";
import type {TerminalLayoutMode,TerminalLayoutState,TerminalLayoutNode,TerminalSplit,TerminalPaneDirection,TerminalPaneEdge} from "./terminal-layout";
import {terminalLayoutRoot,terminalLeaves,terminalTabs,terminalNodeMinimum,terminalResizeBounds} from "./terminal-layout";
import {SessionCliIcon} from "./SessionCliIcon";
import {elapsedConversationTime} from "./conversation-progress";

type Monitor={total:number;compact:boolean;zoom:(pane:number)=>void;open:(id:string)=>void;session:(id:string)=>{adapter?:string|null;status:string;viewReady:boolean;startedAt?:number};preview:(id:string,pane:number,visible:boolean)=>React.ReactNode};
function TaskMonitorElapsed({startedAt}:{startedAt:number}){
 const [now,setNow]=useState(Date.now);
 useEffect(()=>{const timer=setInterval(()=>setNow(Date.now()),1000);return()=>clearInterval(timer);},[]);
 return <span className="task-monitor-elapsed" title={t("Elapsed time")}>{elapsedConversationTime(startedAt,now)}</span>;
}
type Props={monitor?:Monitor;monitorPending?:boolean;toolbarHost?:HTMLElement|null;tabAttention?:(id:string)=>boolean;onRenameTab?:(id:string,title:string)=>Promise<void>;onDuplicateTab?:(id:string)=>void;canReopen?:boolean;onReopen?:()=>void;ownerVersion?:number;onTabDragStart?:(id:string,paneId:string)=>object|null;onTabDragCancel?:(token:object)=>void;onTabDrop?:(token:object,paneId:string,before:string|null,edge?:TerminalPaneEdge)=>void;onReorderTab?:(id:string,direction:"left"|"right")=>void;zoomedPaneId?:string|null;zoomRevision?:number;onDirection?:(direction:TerminalPaneDirection)=>void;onZoom?:()=>void;layout:TerminalLayoutState;labels:(string|null)[];splitPercent:number;swapDisabled:boolean|((target:number)=>boolean);tabLabel?:(id:string)=>string;onTab?:(pane:number,id:string)=>void;onHideTab?:(pane:number,id:string)=>void;onMoveTab?:(id:string,target:number)=>void;onMode:(mode:TerminalLayoutMode)=>void;onFocus:(pane:number,focusInput?:boolean)=>void;onClose:(pane:number)=>void;onHost:(pane:string,host:HTMLDivElement|null)=>void;onSplit?:(axis:"horizontal"|"vertical")=>void;onSplitChange:(percent:number)=>void;onSplitPreview:(percent:number)=>void;onSwap:(target?:number)=>void;onCancelFit:()=>void;onNodeSplitChange?:(nodeId:string,percent:number)=>void};
type Drag={pointerId:number;nodeId:string;node:TerminalSplit;token:string;start:number;axis:"x"|"y";left:number;top:number;size:number;separator:number;target:HTMLDivElement};

export function TerminalLayout({monitor,monitorPending,toolbarHost=null,tabAttention,canReopen=false,onReopen,zoomedPaneId=null,zoomRevision=0,onDirection,onZoom,layout,labels,tabLabel,splitPercent,swapDisabled,onMode,onFocus,onClose,onHost,onSplit,onSplitChange,onSplitPreview,onSwap,onCancelFit,onNodeSplitChange}:Props){
 // React calls changed callback refs with null and then the same host on every commit.
 // Keep pane refs stable so Find state updates cannot schedule another terminal fit.
 const onHostRef=useRef(onHost),hostRefs=useRef(new Map<string,(host:HTMLDivElement|null)=>void>());
 onHostRef.current=onHost;
 function paneHostRef(paneId:string){let ref=hostRefs.current.get(paneId);if(!ref){ref=host=>onHostRef.current(paneId,host);hostRefs.current.set(paneId,ref);}return ref;}
 const [preview,setPreviewState]=useState<{nodeId:string;ratio:number}|null>(null);
 const previewRef=useRef<{nodeId:string;ratio:number}|null>(null),drag=useRef<Drag|null>(null);
 const cancelFitRef=useRef(onCancelFit),previewCallbackRef=useRef(onSplitPreview);
 cancelFitRef.current=onCancelFit;previewCallbackRef.current=onSplitPreview;
 const [,setGeometryVersion]=useState(0);
 const nodeHosts=useRef(new Map<string,HTMLDivElement>());
 const root=terminalLayoutRoot(layout,splitPercent),leaves=terminalLeaves(root);
 const isSplit=(layout.mode==="horizontal"||layout.mode==="vertical")&&layout.panes.length===2;
 function structure(node:TerminalLayoutNode):string{return node.kind==="pane"?`${node.paneId}:${terminalTabs(node).join(",")}:${node.sessionId}`:`${node.nodeId}:${node.axis}:${node.ratio}(${structure(node.first)})(${structure(node.second)})`;}
 const geometryKey=`${zoomRevision}:${zoomedPaneId??""}:${structure(root)}`,geometryRef=useRef(geometryKey);geometryRef.current=geometryKey;
 const previousGeometry=useRef(geometryKey);
 const escapeCleanup=useRef<(()=>void)|null>(null);
 function removeDragEscape(){escapeCleanup.current?.();escapeCleanup.current=null;}
 function captureDragEscape(target:HTMLDivElement){
  const owner=target.ownerDocument??(typeof document!=="undefined"?document:null);if(!owner)return;
  const listener=(event:KeyboardEvent)=>{
   if(event.key!=="Escape"||!drag.current)return;
   event.preventDefault();event.stopPropagation();cancelActiveDrag();
  };
  owner.addEventListener("keydown",listener,true);
  escapeCleanup.current=()=>owner.removeEventListener("keydown",listener,true);
 }
 function cancelActiveDrag(){
  const current=drag.current;if(!current||geometryKey!==geometryRef.current)return;
  removeDragEscape();drag.current=null;previewRef.current=null;setPreviewState(null);onCancelFit?.();onSplitPreview(current.start);
  try{current.target.releasePointerCapture?.(current.pointerId);}catch{/* Capture can already have ended. */}
 }
 useEffect(()=>{
  const current=drag.current;
  function find(node:TerminalLayoutNode):TerminalSplit|null{return node.kind==="pane"?null:node.nodeId===current?.nodeId?node:find(node.first)??find(node.second);}
  const target=current?find(root):null;
  if(current&&(previousGeometry.current!==geometryKey||!target||target.ratio!==current.start))cancelActiveDrag();
  previousGeometry.current=geometryKey;
 },[geometryKey,layout.revision,splitPercent]);
 useEffect(()=>{
  if(!nodeHosts.current.size)return;
  setGeometryVersion(version=>version+1);
  if(typeof ResizeObserver==="undefined")return;
  const observer=new ResizeObserver(()=>setGeometryVersion(version=>version+1));
  nodeHosts.current.forEach(host=>observer.observe(host));return ()=>observer.disconnect();
 },[geometryKey]);
 useEffect(()=>()=>{
  const current=drag.current;removeDragEscape();drag.current=null;previewRef.current=null;cancelFitRef.current?.();
  if(current){previewCallbackRef.current(current.start);try{current.target.releasePointerCapture?.(current.pointerId);}catch{/* Detached capture. */}}
 },[]);
 function ratio(node:TerminalSplit){return preview?.nodeId===node.nodeId?preview.ratio:(!layout.root&&isSplit?splitPercent:node.ratio);}
 function bounds(node:TerminalSplit,target?:HTMLDivElement){
  const host=nodeHosts.current.get(node.nodeId)??target?.parentElement;
  if(!host)return {lower:20,upper:80,disabled:false};
  const rect=host.getBoundingClientRect(),bar=target?.getBoundingClientRect(),size=node.axis==="horizontal"?rect.width:rect.height;
  const separator=bar?(node.axis==="horizontal"?bar.width:bar.height):6;
  return terminalResizeBounds(node,size,separator>0&&separator<size?separator:6);
 }
 function commit(node:TerminalSplit,value:number){
  if(onNodeSplitChange)onNodeSplitChange(node.nodeId,value);else if(root.kind==="split"&&root.nodeId===node.nodeId)onSplitChange(value);
 }
 function resetNode(node:TerminalSplit,target?:HTMLDivElement){cancelActiveDrag();const limit=bounds(node,target);if(!limit.disabled)commit(node,Math.max(limit.lower,Math.min(limit.upper,50)));}
 function isSwapDisabled(target:number){return typeof swapDisabled==="function"?swapDisabled(target):swapDisabled;}
 function pointerValue(event:React.PointerEvent<HTMLDivElement>,current:Drag){
  if(current.token!==geometryRef.current)return null;
  const offset=(current.axis==="x"?event.clientX-current.left:event.clientY-current.top)-current.separator/2;
  const limit=terminalResizeBounds(current.node,current.size+current.separator,current.separator);
  if(!Number.isFinite(offset)||current.size<=0||limit.disabled)return null;
  return Math.max(limit.lower,Math.min(limit.upper,Math.round(offset/current.size*100)));
 }
 function setPreview(node:TerminalSplit,value:number){
  if(previewRef.current?.nodeId===node.nodeId&&previewRef.current.ratio===value)return;
  previewRef.current={nodeId:node.nodeId,ratio:value};setPreviewState(previewRef.current);onSplitPreview(value);
 }
 function separator(node:TerminalSplit){const value=ratio(node),limit=bounds(node);return <div key={`separator-${node.nodeId}`} data-node-id={node.nodeId} role="separator" hidden={!!zoomedPaneId} tabIndex={0} aria-label={t("Resize terminal split {{value0}}", {value0:node.nodeId})} aria-orientation={node.axis==="horizontal"?"vertical":"horizontal"} aria-valuemin={limit.disabled?value:limit.lower} aria-valuemax={limit.disabled?value:limit.upper} aria-valuenow={value} aria-disabled={limit.disabled} className={`terminal-layout-splitter ${node.axis==="horizontal"?"splitter-x":"splitter-y"}`}
  onDoubleClick={event=>resetNode(node,event.currentTarget)} onKeyDown={event=>{
   if(event.key==="Escape"){if(drag.current){event.preventDefault();event.stopPropagation?.();cancelActiveDrag();}return;}
   let next:number|undefined;
   const currentBounds=bounds(node,event.currentTarget);
   if(event.key==="Home")next=currentBounds.lower;else if(event.key==="End")next=currentBounds.upper;
   else if(event.key===(node.axis==="horizontal"?"ArrowLeft":"ArrowUp"))next=value-5;
   else if(event.key===(node.axis==="horizontal"?"ArrowRight":"ArrowDown"))next=value+5;
   if(next===undefined)return;event.preventDefault();cancelActiveDrag();if(!currentBounds.disabled)commit(node,Math.max(currentBounds.lower,Math.min(currentBounds.upper,next)));
  }} onPointerDown={event=>{
   if(geometryKey!==geometryRef.current||drag.current||(event.button!==undefined&&event.button!==0))return;
   const host=nodeHosts.current.get(node.nodeId)??event.currentTarget.parentElement,rect=host?.getBoundingClientRect()??event.currentTarget.getBoundingClientRect();
   const bar=event.currentTarget.getBoundingClientRect(),axis=node.axis==="horizontal"?"x":"y",size=axis==="x"?rect.width:rect.height;
   const raw=axis==="x"?bar.width:bar.height,separatorSize=raw>0&&raw<size?raw:6;
   if(terminalResizeBounds(node,size,separatorSize).disabled)return;
   cancelActiveDrag();event.preventDefault();drag.current={pointerId:event.pointerId,nodeId:node.nodeId,node,token:geometryKey,start:value,axis,left:rect.left,top:rect.top,size:size-separatorSize,separator:separatorSize,target:event.currentTarget};
   captureDragEscape(event.currentTarget);
   try{event.currentTarget.setPointerCapture?.(event.pointerId);}catch{/* Continue with normal pointer events. */}
  }} onPointerMove={event=>{if(geometryKey!==geometryRef.current)return;const current=drag.current;if(!current||current.nodeId!==node.nodeId||event.pointerId!==current.pointerId)return;if(current.token!==geometryRef.current){cancelActiveDrag();return;}const next=pointerValue(event,current);if(next!==null)setPreview(node,next);}}
  onPointerUp={event=>{if(geometryKey!==geometryRef.current)return;const current=drag.current;if(!current||current.nodeId!==node.nodeId||event.pointerId!==current.pointerId)return;if(current.token!==geometryRef.current){cancelActiveDrag();return;}const next=pointerValue(event,current)??previewRef.current?.ratio??current.start;removeDragEscape();drag.current=null;previewRef.current=null;setPreviewState(null);commit(node,next);try{current.target.releasePointerCapture?.(current.pointerId);}catch{/* Capture may end before up. */}}}
  onPointerCancel={event=>{if(drag.current?.nodeId===node.nodeId&&drag.current.pointerId===event.pointerId)cancelActiveDrag();}} onLostPointerCapture={event=>{if(drag.current?.nodeId===node.nodeId&&drag.current.pointerId===event.pointerId)cancelActiveDrag();}} />;}
 function nearestSplit(node:TerminalLayoutNode,paneId:string):TerminalSplit|null {
  if(node.kind==="pane")return null;
  const child=terminalLeaves(node.first).some(leaf=>leaf.paneId===paneId)?node.first:node.second;
  return nearestSplit(child,paneId)??node;
 }
 const resetTarget=root.kind==="split"?nearestSplit(root,leaves[layout.focused]?.paneId??""):null;
 const style={"--split-first":`${root.kind==="split"?ratio(root):50}fr`,"--split-second":`${root.kind==="split"?100-ratio(root):50}fr`} as CSSProperties;
  function renderPane(index:number){const id=layout.panes[index],paneId=leaves[index].paneId,watched=id?monitor?.session(id):undefined;
   const hidden=!!zoomedPaneId&&zoomedPaneId!==paneId,preview=id?monitor?.preview(id,index,!hidden):null;
   return <section key={paneId} hidden={hidden} data-pane-id={paneId} className={`terminal-pane ${layout.focused===index?"pane-focused":""}`} aria-label={t("Terminal pane {{value0}}", {value0:index+1})} onPointerDown={()=>onFocus(index)} onFocusCapture={()=>onFocus(index)}>
    {leaves.length>1&&<div className="terminal-pane-header">
      <button type="button" className="terminal-pane-session" data-pane-session-id={id??undefined} aria-label={t("Focus pane {{value0}}",{value0:index+1})} onClick={event=>{event?.stopPropagation();onFocus(index,!preview);}} onDoubleClick={monitor?()=>monitor.zoom(index):undefined}>
        {watched&&<SessionCliIcon adapter={watched.adapter}/>}
        {id&&tabAttention?.(id)&&<span className="tab-attention-dot" aria-label={t("Unread activity")}>●</span>}
        <span>{id?(tabLabel?.(id)??labels[index]??id):t("Pane {{value0}}: select a session",{value0:index+1})}</span>
      </button>
      {watched&&<span className="task-monitor-status" title={watched.status}>{watched.status}</span>}
      {watched?.startedAt!==undefined&&<TaskMonitorElapsed startedAt={watched.startedAt}/>}
      {id&&watched&&<button type="button" className="icon-button small pane-hide monitor-open-session" aria-label={t("Open session")} title={t("Open session")} onClick={event=>{event.stopPropagation();monitor?.open(id);}}><ArrowUpRight aria-hidden="true" size={14}/></button>}
      {id&&<button type="button" className="icon-button small pane-hide" aria-label={t("Hide pane {{value0}} session",{value0:index+1})} title={t("Hide this view; keep the session running")} onClick={event=>{event?.stopPropagation();onClose(index);}}>×</button>}
    </div>}
    <div className="terminal-pane-host" hidden={!!preview} ref={paneHostRef(paneId)} />
    {preview}
    {watched&&!preview&&!watched.viewReady&&<div className="terminal-pane-empty">{t(monitorPending?"Opening terminal views…":"Terminal view unavailable.")}</div>}
    {!id&&<div className="terminal-pane-empty">{t("Focus this pane, then choose a session from the sidebar.")}</div>}
   </section>;}

 function renderNode(node:TerminalLayoutNode):React.ReactNode {
  if(node.kind==="pane")return renderPane(leaves.findIndex(leaf=>leaf.paneId===node.paneId));
  const value=ratio(node),minimum=terminalNodeMinimum({...node,ratio:value});
  return <div key={node.nodeId} ref={host=>{if(host)nodeHosts.current.set(node.nodeId,host);else nodeHosts.current.delete(node.nodeId);}} className={`terminal-layout-node node-${node.axis}`} style={{minWidth:`min(100%, ${minimum.width}px)`,minHeight:`min(100%, ${minimum.height}px)`,gridTemplateColumns:node.axis==="horizontal"?`${value}fr 6px ${100-value}fr`:undefined,gridTemplateRows:node.axis==="vertical"?`${value}fr 6px ${100-value}fr`:undefined}}>{renderNode(node.first)}{separator(node)}{renderNode(node.second)}</div>;
 }
 const toolbar=(  <div className="terminal-layout-toolbar" aria-label={t("Terminal layout")}>
   {monitor&&<span className="task-monitor-count" role="status" title={monitor.compact?t("Enlarge the window for nine panes."):undefined}>{t("Watching {{value0}} / {{value1}}",{value0:layout.panes.filter(Boolean).length,value1:monitor.total})}</span>}
   <details className="toolbar-more layout-more" onKeyDown={event=>{if(event.key==="Escape"&&!event.nativeEvent?.isComposing&&event.keyCode!==229){event.preventDefault();event.stopPropagation();event.currentTarget.open=false;event.currentTarget.querySelector("summary")?.focus();}}}><summary aria-label={t("Terminal layout")} title={t("Layout and split controls")}><svg viewBox="0 0 24 24" aria-hidden="true"><rect x="3" y="4" width="18" height="16" rx="2" fill="none" stroke="currentColor"/><path d="M12 4v16" stroke="currentColor"/></svg></summary><div className="toolbar-more-actions">
   <strong>{t("Pane actions")}</strong>
   {monitor?.compact&&<small>{t("Enlarge the window for nine panes.")}</small>}
   <button type="button" aria-label={t("Reopen last hidden session")} disabled={!canReopen} onClick={()=>{if(canReopen)onReopen?.();}}>{t("Reopen last hidden session")}</button>
   {(["left","right","up","down"] as const).map(direction=><button key={direction} type="button" aria-label={t("Focus pane {{value0}}", {value0:t(direction)})} title={t("Focus pane {{value0}} (⌘⌥ + Arrow)", {value0:t(direction)})} onClick={()=>onDirection?.(direction)}>{t("Focus {{value0}}", {value0:t(direction)})}</button>)}
   <button type="button" aria-label={zoomedPaneId?t("Restore terminal panes"):t("Maximize terminal pane")} aria-pressed={!!zoomedPaneId} title={t("Maximize / restore pane (⌘⇧↩)")} onClick={()=>onZoom?.()}>{zoomedPaneId?t("Restore panes"):t("Maximize pane")}</button>
   <button type="button" title={t("Split right (⌘D)")} onClick={()=>onSplit?.("horizontal")} disabled={!!monitor||layout.panes.length>=16}>{t("Split right")}</button>
   <button type="button" title={t("Split down (⌘⇧D)")} onClick={()=>onSplit?.("vertical")} disabled={!!monitor||layout.panes.length>=16}>{t("Split down")}</button>
   <strong>{t("Arrangement")}</strong>
   {([ ["single","Single"],["horizontal","Side by side"],["vertical","Stacked"],["grid","Four panes"] ] as const).map(([mode,label])=>
    <button key={mode} type="button" aria-pressed={layout.mode===mode} disabled={!!monitor} onClick={()=>onMode(mode)}>{t(label)}</button>)}
   {isSplit&&<>
    <button type="button" aria-label={t("Swap panes")} disabled={isSwapDisabled(layout.focused===0?1:0)} onClick={()=>onSwap(layout.focused===0?1:0)}>{t("Swap panes")}</button>

   </>}
   {layout.mode==="grid"&&layout.panes.length===4&&layout.panes.map((_,index)=>index!==layout.focused&&<button key={`swap-${index}`} type="button" aria-label={t("Swap focused pane with pane {{value0}}", {value0:index+1})} disabled={isSwapDisabled(index)} onClick={()=>onSwap(index)}>{t("Swap with pane")+" "}{index+1}</button>)}
   {resetTarget&&<button type="button" aria-label={t("Reset split to 50 percent")} title={t("Reset split {{value0}} nearest the focused pane", {value0:resetTarget.nodeId})} onClick={()=>resetNode(resetTarget)}>{t("Reset split")}</button>}
   </div></details>
  </div>);
 return <div className="terminal-layout-shell">
  {toolbarHost?createPortal(toolbar,toolbarHost):toolbar}
  <div className={`terminal-layout${zoomedPaneId?" layout-zoomed":""} layout-${layout.mode}${root.kind==="split"?" layout-tree":""}`} style={style}>
   {root.kind==="split"?renderNode(root):renderPane(0)}
  </div>
 </div>;
}
