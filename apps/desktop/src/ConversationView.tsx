import {i18n} from "./i18n";
import {t} from "./i18n";
// Author: Jeff.Liu.
import {useEffect,useRef,useState} from "react";
import {ConversationController,type ConversationState,type ConversationInvoke} from "./conversation-view";
import {FilePreview} from "./FilePreview";
import {conversationFindLength,conversationMatches} from "./conversation-find";
import type {ManagedConversationMessage} from "./managed-conversation";
type ConversationTarget={sessionId:string;threadId:string;generation:string};
type NativeMessage=ManagedConversationMessage;
const nativeReaderLimit=500;
type LoadedMessages={items:readonly NativeMessage[];cursor?:string;limited:boolean};
type NativeWindow=LoadedMessages&{
 scope:string;latest:readonly NativeMessage[];latestCursor?:string;reconnect?:LoadedMessages;expiredCursor?:string;
};

function boundedMessages(items:readonly NativeMessage[],cursor?:string,wasLimited=false):LoadedMessages{
 const limited=wasLimited||items.length>nativeReaderLimit||items.length===nativeReaderLimit&&!!cursor;
 return {items:items.slice(-nativeReaderLimit),cursor:limited?undefined:cursor,limited};
}

function nativeWindow(scope:string,latest:readonly NativeMessage[],latestCursor:string|undefined,previous:NativeWindow|null):NativeWindow{
 const next={scope,latest,latestCursor};
 if(previous?.scope!==scope||!latest.length)return {...next,...boundedMessages(latest,latestCursor)};
 // The live page is authoritative from its first overlapping message onwards (including edits).
 const overlap=previous.items.findIndex(row=>row.id===latest[0].id);
 if(overlap>=0){
  const kept=previous.items.slice(0,overlap);
  const expiredCursor=overlap>0||previous.expiredCursor===latestCursor?previous.expiredCursor:undefined;
  const cursor=overlap?previous.cursor:latestCursor===expiredCursor?undefined:latestCursor;
  return {...next,...boundedMessages([...kept,...latest],cursor,overlap>0&&previous.limited),reconnect:previous.reconnect,expiredCursor};
 }
 // Rejoin only through native IDs. An unrelated branch must never inherit another branch's rows.
 const reconnect=latestCursor&&previous.items.length
  ?previous.reconnect??{items:previous.items,cursor:previous.cursor,limited:previous.limited}:undefined;
 return {...next,...boundedMessages(latest,latestCursor),reconnect};
}

function prependNativePage(previous:NativeWindow,messages:readonly NativeMessage[],cursor?:string):NativeWindow{
 const seen=new Set(previous.items.map(row=>row.id));
 let items=[...messages.filter(row=>!seen.has(row.id)),...previous.items];
 let reconnect=previous.reconnect;
 let limited=false;
 if(reconnect){
  const overlap=reconnect.items.findIndex(row=>row.id===items[0]?.id);
  if(overlap>0){
   items=[...reconnect.items.slice(0,overlap),...items];
   cursor=reconnect.cursor;limited=reconnect.limited;
  }
  if(overlap>=0||messages.some(row=>reconnect!.items.some(old=>old.id===row.id)))reconnect=undefined;
 }
 const page=boundedMessages(items,cursor,limited);
 return {...previous,...page,reconnect:page.cursor?reconnect:undefined};
}
export function ConversationView({scope,visible,available,target,invoke,onTerminal,roundRevision=null,awaitingCodexHooks=false,hasDraft=false,processConversation=false,recordedConversation=false,nativeMessages,liveMessages,nativeHistoryLimited=false,findRequest,onCloseFind,nativeCursor,readEarlier}:{scope:string;visible:boolean;available:boolean;target:ConversationTarget|null;invoke:ConversationInvoke;onTerminal:()=>void;roundRevision?:number|null;awaitingCodexHooks?:boolean;hasDraft?:boolean;processConversation?:boolean;recordedConversation?:boolean;nativeMessages?:readonly NativeMessage[];liveMessages?:readonly NativeMessage[];nativeHistoryLimited?:boolean;findRequest?:number;onCloseFind?:()=>void;onProgressHost?:(host:HTMLDivElement|null)=>void;nativeCursor?:string;readEarlier?:(cursor:string)=>Promise<{messages:NativeMessage[];beforeCursor?:string}|{expiredCursor:string}|null>}){
 const controller=useRef(new ConversationController()),mounted=useRef(false),current=useRef({scope,visible,available}),panel=useRef<HTMLElement|null>(null);
 current.current={scope,visible,available};
 const [snapshot,setSnapshot]=useState<{scope:string;state:ConversationState}|null>(null),[file,setFile]=useState<{id:number;target:{sessionId:string;path:string}}|undefined>(undefined);
 const anchor=useRef<{scope:string;top:number;height:number;prepend:boolean}|null>(null),focus=useRef<HTMLElement|null>(null),restoreFocus=useRef(false);
 const state=snapshot?.scope===scope?snapshot.state:null,value=state&&state.kind!=="idle"?state.value:null;
 const [window,setWindow]=useState<NativeWindow|null>(null);
 const [olderError,setOlderError]=useState<string|null>(null);
 const pendingPage=useRef<{cursor:string}|null>(null);
 let page=window?.scope===scope?window:null;
 if(nativeMessages&&(page?.latest!==nativeMessages||page?.latestCursor!==nativeCursor)){
  page=nativeWindow(scope,nativeMessages,nativeCursor,page);
  setWindow(page);
 }else if(!page&&window){
  setWindow(null);
 }
 const nativeRows=nativeMessages?page?.items:undefined;
 const unjoined=page?.expiredCursor?page.reconnect?.items:undefined;
 const olderSlots=nativeReaderLimit-(nativeRows?.length??0);
 const disconnectedRows=unjoined&&olderSlots>0?unjoined.slice(-olderSlots):[];
 const searchNativeRows=nativeRows?[...disconnectedRows,...nativeRows]:undefined;
 const cursor=page?.cursor;
 useEffect(()=>{
  setOlderError(null);
  return()=>{pendingPage.current=null;};
 },[scope,visible,available]);
 async function loadEarlier(){
  if(!visible||!available||!cursor||!readEarlier||pendingPage.current?.cursor===cursor)return;
  const ticket={cursor};
  pendingPage.current=ticket;setOlderError(null);
  try{
   const result=await readEarlier(cursor);
   if(pendingPage.current!==ticket)return;
   if(!result){setOlderError(scope);return;}
   if("expiredCursor" in result){
    if(result.expiredCursor!==cursor){setOlderError(scope);return;}
    setWindow(previous=>previous?.scope===scope&&previous.cursor===cursor?{...previous,cursor:undefined,expiredCursor:cursor}:previous);
    return;
   }
   if(panel.current)anchor.current={scope,top:panel.current.scrollTop,height:panel.current.scrollHeight,prepend:true};
   setWindow(previous=>{
    if(previous?.scope!==scope||previous.cursor!==cursor)return previous;
    return prependNativePage(previous,result.messages,result.beforeCursor);
   });
  }catch{if(pendingPage.current===ticket)setOlderError(scope);}
  finally{if(pendingPage.current===ticket)pendingPage.current=null;}
 }
 useEffect(()=>{
  if(page?.reconnect)void loadEarlier();
 },[scope,visible,available,page?.reconnect,cursor]);
 const searchInput=useRef<HTMLInputElement|null>(null);
 const [search,setSearch]=useState<{scope:string;query:string;index:number}|null>(null);
 const findOpen=visible&&findRequest!==undefined,query=search?.scope===scope?search.query:"";
 const liveRows=liveMessages?.filter(message=>!value?.items.some(item=>item.id===message.id))??[];
 const savedMessageKey=(item:{turn_id:string;id:string})=>"saved:"+JSON.stringify([item.turn_id,item.id]);
 const searchRows=findOpen?(searchNativeRows?searchNativeRows.map(m=>({id:"native:"+m.id,text:m.text})):[
  ...(value?.items??[]).filter(item=>item.kind==="user"||item.kind==="agent").map(item=>({id:savedMessageKey(item),text:item.text})),
  ...liveRows.map(m=>({id:"live:"+m.id,text:m.text})),
 ]):[];
 const {matches,limited}=findOpen?conversationMatches(searchRows,query):{matches:[],limited:false};
 const activeIndex=matches.length?Math.min(search?.scope===scope?search.index:0,matches.length-1):-1;
 const activeMatch=matches[activeIndex];
 const byMessage=new Map<string,{start:number;end:number;index:number}[]>();
 matches.forEach((match,index)=>{
  const list=byMessage.get(match.id)??[];list.push({...match,index});byMessage.set(match.id,list);
 });
 function highlighted(id:string,text:string){
  const hits=byMessage.get(id);if(!hits)return text;
  let from=0;
  return [...hits.flatMap(hit=>{
   const prefix=text.slice(from,hit.start);from=hit.end;
   return [prefix,<mark key={hit.start} data-conversation-match={hit.index} data-current={hit.index===activeIndex}>{text.slice(hit.start,hit.end)}</mark>];
  }),text.slice(from)];
 }
 function nativeArticle(message:NativeMessage){
  return <article key={message.id} className={`conversation-message conversation-${message.role}`} aria-label={message.role==="user"?t("User"):t("Agent")}><pre>{highlighted("native:"+message.id,message.text)}</pre>
    {message.stopReason==="max_tokens"&&<p role="status">{t("Needs attention · The token limit was reached (max_tokens).")}</p>}
    {message.stopReason==="max_turn_requests"&&<p role="status">{t("Needs attention · The request limit for this turn was reached (max_turn_requests).")}</p>}
    {message.stopReason==="refusal"&&<p role="status">{t("The agent declined this request (refusal).")}</p>}
    {message.truncated&&<p>{t("Message preview truncated.")}</p>}
   </article>;
 }
 function navigate(step:number){
  if(matches.length)setSearch({scope,query,index:(activeIndex+step+matches.length)%matches.length});
 }
 function closeFind(){
  setSearch(null);onCloseFind?.();panel.current?.focus({preventScroll:true});
 }
 useEffect(()=>{if(findOpen){searchInput.current?.focus();searchInput.current?.select();}else setSearch(null);},[findOpen,findRequest,scope]);
 useEffect(()=>{if(activeMatch)panel.current?.querySelector('[data-conversation-match="'+activeIndex+'"]')?.scrollIntoView({block:"center"});},[activeMatch?.id,activeMatch?.start,activeIndex,query]);
 function changed(more=false){if(mounted.current&&current.current.scope===scope&&current.current.visible){const next=controller.current.snapshot;if(next.kind==="ready"&&value&&panel.current)anchor.current={scope,top:panel.current.scrollTop,height:panel.current.scrollHeight,prepend:more};setSnapshot({scope,state:next});}}
 function load(more=false){
  if(!mounted.current||!current.current.visible||!current.current.available||current.current.scope!==scope||!target)return;
  void controller.current.load(invoke,()=>changed(more),more,roundRevision??0);
 }
 useEffect(()=>{
  mounted.current=true;controller.current.select(scope,target?.sessionId??"",target?.threadId??"",target?.generation??"",roundRevision??0);setSnapshot(null);setFile(undefined);anchor.current=null;focus.current=null;
  return()=>{mounted.current=false;controller.current.cancel();};
 },[scope,target?.sessionId,target?.threadId,target?.generation]);
 useEffect(()=>{
  if(visible){restoreFocus.current=true;if(available&&(controller.current.snapshot.kind==="idle"||controller.current.snapshot.kind==="loading"))load();else setSnapshot({scope,state:controller.current.snapshot});}
  return()=>{controller.current.cancel();anchor.current=null;setFile(undefined);};
 },[visible,available,scope,target?.sessionId,target?.threadId,target?.generation]);
 useEffect(()=>{if(visible&&available&&target&&roundRevision!==null)void controller.current.observe(invoke,()=>changed(),roundRevision);},[visible,available,scope,roundRevision]);
 useEffect(()=>{if(!visible||!restoreFocus.current||state?.kind==="loading")return;restoreFocus.current=false;const last=focus.current;if(last&&panel.current?.contains(last))last.focus({preventScroll:true});else panel.current?.focus({preventScroll:true});},[visible,state]);
 useEffect(()=>{const saved=anchor.current;anchor.current=null;if(saved?.scope===scope&&panel.current)panel.current.scrollTop=saved.top+(saved.prepend?panel.current.scrollHeight-saved.height:0);},[value,page]);
 function preview(path:string){if(current.current.scope===scope&&current.current.visible&&target)setFile({id:Date.now(),target:{sessionId:target.sessionId,path}});}
 return <section className="conversation-view" aria-label={t("Conversation")} tabIndex={-1} ref={panel} hidden={!visible} onFocusCapture={event=>{if(event.target!==event.currentTarget)focus.current=event.target as HTMLElement;}}>
  {findOpen&&<div className="conversation-find" role="search" aria-label={t("Find in conversation")}>
   <input ref={searchInput} type="search" autoComplete="off" spellCheck={false} maxLength={conversationFindLength} value={query} aria-label={t("Find in conversation")} placeholder={t("Find in conversation")}
    onChange={event=>setSearch({scope,query:event.currentTarget.value,index:0})}
    onKeyDown={event=>{if(event.nativeEvent.isComposing||event.nativeEvent.keyCode===229)return;if(event.key==="Enter"){event.preventDefault();navigate(event.shiftKey?-1:1);}else if(event.key==="Escape"){event.preventDefault();event.stopPropagation();closeFind();}}}/>
   <span role="status">{query.trim()?t("{{current}} of {{total}} matches",{current:activeIndex+1,total:matches.length})+(limited?"+":""):""}</span>
   <button type="button" disabled={!matches.length} onClick={()=>navigate(-1)} aria-label={t("Previous match")} title={t("Previous match")}>↑</button>
   <button type="button" disabled={!matches.length} onClick={()=>navigate(1)} aria-label={t("Next match")} title={t("Next match")}>↓</button>
   <button type="button" onClick={closeFind} aria-label={t("Close search")} title={t("Close search")}>×</button>
   <small>{t("Search covers loaded messages")}</small>
   {value?.next_cursor&&value.items.length<500&&<button type="button" disabled={state?.kind==="loading"} onClick={()=>load(true)}>{t("Load earlier messages")}</button>}
  </div>}
  <div className="conversation-content">
  {!nativeMessages&&!recordedConversation&&<><h2>{t("Conversation")}</h2><button type="button" onClick={onTerminal}>{t(processConversation?"Open process log":"Open Terminal")}</button><p>{processConversation?t("Messages and tool requests from the native CLI."):t("Read-only history. Use Terminal for input, approvals and stopping tasks. Saved messages are not a live token stream.")}</p></>}
  {!available?<p role="alert">{t("Background connection unavailable. Reconnect using the existing recovery controls.")}</p>:recordedConversation?<>
   <p role="status">{t("This session has ended. Its recorded output is available in Terminal mode.")}</p>
   <button type="button" onClick={onTerminal}>{t("Switch to Terminal mode")}</button>
  </>:nativeMessages?<div className="conversation-messages">
   {cursor&&readEarlier&&<button type="button" onClick={()=>void loadEarlier()}>{t("Load earlier messages")}</button>}
   {olderError===scope&&<span role="status">{t("Could not load earlier messages")}</span>}
   {nativeHistoryLimited&&<p role="status">{t("Earlier messages exceed the retained history limit.")}</p>}
   {(page?.limited||(unjoined?.length??0)>olderSlots)&&<p role="status">{t("Only the most recent 500 loaded messages are shown.")}</p>}
   {!nativeMessages.length&&<p>{t("No saved messages.")}</p>}
   {disconnectedRows.length>0&&<section>
    <h3>{t("Previously loaded messages · continuity unverified")}</h3>
    {disconnectedRows.map(nativeArticle)}
   </section>}
   {page?.expiredCursor&&<p role="status">{t("Earlier messages are no longer available from this session.")}</p>}
   {nativeRows?.map(nativeArticle)}
  </div>:!target?<p role="status">{awaitingCodexHooks?t("In the terminal, run /hooks to review and trust the YAM hooks, then restart Codex to connect conversation history."):processConversation?t("Waiting for the native CLI to connect."):hasDraft?t("Saved messages are available in the original terminal."):t("History requires a verified local Codex conversation. Continue using Terminal.")}</p>:<>
   <button type="button" disabled={state?.kind==="loading"||!!value&&value.items.length>=500} onClick={()=>load()}>{t("Refresh conversation")}</button>
   <p role="status" style={{visibility:!state||state.kind==="loading"?"visible":"hidden"}}>{t("Loading conversation…")}</p>
   {state?.kind==="unavailable"&&<div role="alert"><p>{t("Conversation unavailable (")}{state.code}{t("). Continue using Terminal.")}</p>{state.code==="conversation_view_limit"?<p>{t("500 record limit reached. Loaded history is preserved.")}</p>:state.code==="conversation_history_gap"?<p>{t("The latest page no longer overlaps this view. Select another session and return to read a fresh page.")}</p>:<button type="button" onClick={()=>load()}>{t("Retry conversation")}</button>}</div>}
   {value&&<>
    <p className="conversation-source">{t("Source: Codex")+" "}{value.thread_id} {t("· Read at")+" "}{new Date(value.read_at).toLocaleString(i18n.language)} · {value.items.length}{t("/500 records")}</p>
    {!value.items.length&&<p>{t("No saved messages.")}</p>}
    {value.items.length>=500?<p role="status">{t("500 record limit reached. Loaded history is preserved.")}</p>:value.next_cursor&&<button type="button" disabled={state?.kind==="loading"} onClick={()=>load(true)}>{t("Load older messages")}</button>}
    <div className="conversation-messages">{value.items.map(item=><article key={JSON.stringify([item.turn_id,item.id])} data-item-id={item.id} className={`conversation-message conversation-${item.kind}`}>
     <h3>{item.kind==="user"?t("User"):item.kind==="agent"?t("Agent"):item.kind==="tool"?t("Tool"):item.kind==="file"?t("File changes"):t("Unsupported record")}</h3>
     {item.kind==="unknown"?<p>{t("Unsupported record. Read its original output in Terminal.")}</p>:item.kind==="tool"?<details><summary>{t("Tool details")}</summary><pre>{item.text}</pre></details>:<pre>{highlighted(savedMessageKey(item),item.text)}</pre>}
     {item.truncated&&<p>{t("Display truncated at 64 KiB. Full output remains in Terminal.")}</p>}
     {item.paths.map(path=><button type="button" key={path} onClick={()=>preview(path)}>{t("Preview")+" "}{path}</button>)}
    </article>)}</div>
   </>}
  </>}
  {!!liveRows.length&&<div className="conversation-messages" aria-label={t("Live response")}>
   {liveRows.map(message=><article key={message.id} className="conversation-message"><h3>{t("Agent")}</h3><pre>{highlighted("live:"+message.id,message.text)}</pre></article>)}
  </div>}
  {target&&<FilePreview scope={`${scope}:${visible&&available?"open":"closed"}`} invoke={invoke} request={visible&&available&&snapshot?.scope===scope?file:undefined}/>}
  </div>
 </section>;
}
