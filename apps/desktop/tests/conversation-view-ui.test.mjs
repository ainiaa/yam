import {englishUiRead} from './fixtures/english-ui-source.mjs';
const readFileSync=(...args)=>englishUiRead(rawReadFileSync,...args);
import './fixtures/i18n-test-init.mjs';
// Author: Jeff.Liu. Executes the actual reader component with bounded React hook seams.
import test from 'node:test';import assert from 'node:assert/strict';import {readFileSync as rawReadFileSync} from 'node:fs';import ts from 'typescript';
import {ConversationController} from '../src/conversation-view.ts';
import {elapsedConversationTime} from '../src/conversation-progress.ts';
import {conversationMatches,conversationFindLength} from '../src/conversation-find.ts';
const tick=()=>new Promise(r=>setImmediate(r));
const item=(id,kind='agent',extra={})=>({id,turn_id:'turn',kind,text:`text-${id}`,paths:[],truncated:false,...extra});
function fixture(measureLayout=false){
 const raw=readFileSync(new URL('../src/ConversationView.tsx',import.meta.url),'utf8'),source=ts.createSourceFile('ConversationView.tsx',raw,ts.ScriptTarget.Latest,true,ts.ScriptKind.TSX),body=source.statements.filter(n=>!ts.isImportDeclaration(n)).map(n=>n.getText(source).replace(/^export /,'')).join('\n');
 const slots=[],effects=[],calls=[],pending=[];let at=0,queue=new Map(),tree,updates=0,focused=0;
 const panel={scrollTop:120,scrollHeight:500,clientHeight:200,querySelector(){return null;},select(){},focus(){focused++;},contains(node){return node?.inPanel===true;}};
 const React={createElement:(type,props,...children)=>({type,props:{...props,children:children.flat(Infinity)}})};
 const useRef=initial=>{const i=at++;return slots[i]??(slots[i]={current:initial});};const useState=initial=>{const i=at++;if(!(i in slots))slots[i]=initial;return [slots[i],v=>{updates++;slots[i]=typeof v==='function'?v(slots[i]):v;}];};
 const useEffect=(fn,deps)=>{const i=at++;if(!effects[i]||deps.some((v,k)=>v!==effects[i].deps[k]))queue.set(i,()=>{effects[i]?.cleanup?.();effects[i]={deps,cleanup:fn()};});};
 function FilePreview(){}
 const component=new Function('React','useRef','useState','useEffect','ConversationController','FilePreview','document','elapsedConversationTime','conversationMatches','conversationFindLength',ts.transpileModule(body,{compilerOptions:{target:ts.ScriptTarget.ESNext,jsx:ts.JsxEmit.React}}).outputText+';return ConversationView;')(React,useRef,useState,useEffect,ConversationController,FilePreview,{activeElement:null},elapsedConversationTime,conversationMatches,conversationFindLength);
 const props={scope:'A',visible:false,available:true,target:{sessionId:'s-one',threadId:'native-one',generation:'g'},invoke:(name,args)=>{calls.push([name,args]);return name==='cancel_codex_conversation'?Promise.resolve():new Promise((resolve,reject)=>pending.push({args,resolve,reject}));}};
 const nodes=n=>[n,...(n?.props?.children??[]).flatMap(c=>c&&typeof c==='object'?nodes(c):[])];
 function refresh(flush=true){at=0;tree=component(props);for(const n of nodes(tree))if(n.props?.ref)n.props.ref.current=panel;if(panel.focusControl)panel.focusControl.disabled=nodes(tree).find(n=>n.type==='button'&&n.props.children.join('')==='Load older messages')?.props.disabled;if(flush){const q=queue;queue=new Map();q.forEach(fn=>fn());}}
 function resolve(items=[item('two'),item('one','user')],extra={}){const p=pending.at(-1);p.resolve({query_token:p.args.query_token,session_id:p.args.session_id,thread_id:props.target.threadId,generation:props.target.generation,read_at:1,direction:'desc',items,next_cursor:'next',...extra});}
 if(measureLayout)Object.defineProperty(panel,'scrollHeight',{get:()=>300+nodes(tree).filter(n=>n.type==='article').length*100+(nodes(tree).some(n=>n.type==='p'&&n.props.children.join('')==='Loading conversation…')?24:0)});
 refresh();return {props,calls,pending,panel,FilePreview,resolve,refresh,cleanup:()=>effects.forEach(e=>e?.cleanup?.()),nodes:()=>nodes(tree),button:label=>nodes(tree).find(n=>n.type==='button'&&n.props.children.join('')===label),get text(){return JSON.stringify(tree);},get updates(){return updates;},get focused(){return focused;}};
}
test('R3B actual reader is explicit, read only and renders chronological inert messages with collapsed tools',async()=>{
 const f=fixture();assert.equal(f.calls.length,0);f.props.visible=true;f.refresh();f.refresh();assert.match(f.text,/Loading conversation/);f.resolve([item('f','file',{paths:['/repo/changed.ts']}),item('t','tool',{text:'<script>literal</script>',truncated:true}),item('a','agent'),item('u','user'),item('x','unknown')]);await tick();f.refresh();
 const articles=f.nodes().filter(n=>n.type==='article');assert.deepEqual(articles.map(n=>n.props['data-item-id']),['x','u','a','t','f']);assert.match(f.text,/Read.only history/);assert.match(f.text,/Read at/);assert.match(f.text,/Unsupported record/);assert.match(f.text,/64 KiB/);assert.ok(f.nodes().some(n=>n.type==='details'&&!n.props.open));assert.equal(f.nodes().some(n=>['iframe','img','a','script','textarea'].includes(n.type)||n.props?.dangerouslySetInnerHTML),false);
 f.button('Preview /repo/changed.ts').props.onClick();f.refresh();const preview=f.nodes().find(n=>n.type===f.FilePreview);assert.deepEqual(preview.props.request.target,{sessionId:'s-one',path:'/repo/changed.ts'});assert.equal('root' in preview.props.request.target,false);f.cleanup();
});
test('native conversation presents messages without the duplicate header or an unrequested file preview',()=>{
 const f=fixture();
 Object.assign(f.props,{visible:true,target:null,nativeMessages:[
  {id:'question',role:'user',text:'Hi'},{id:'answer',role:'assistant',text:'Hello'},
 ]});
 f.refresh();
 assert.equal(f.nodes().filter(n=>n.type==='article').length,2);
 assert.doesNotMatch(f.text,/Recent CLI messages|Open Terminal/);
 assert.ok(!f.nodes().some(n=>n.type===f.FilePreview));
 f.cleanup();
});
test('the transcript leaves model, reasoning and elapsed time to the compose area',()=>{
 const f=fixture();
 Object.assign(f.props,{visible:true,target:null,nativeMessages:[
  {id:'old',role:'assistant',text:'Earlier reply'},
  {id:'new',role:'assistant',text:'Newest reply',model:'gpt-6-luna',provider:'yam-codex',effort:'high',durationMs:13000},
 ]});
 f.refresh();
 const [first,second]=f.nodes().filter(n=>n.type==='article');
 assert.doesNotMatch(JSON.stringify(first),/gpt-6-luna|0:13/);
 assert.doesNotMatch(JSON.stringify(second),/gpt-6-luna|0:13/);
 f.cleanup();
});
test('R3B load more preserves content and scroll anchor, toggle keeps position, stale scope never flashes',async()=>{
 const f=fixture();f.props.visible=true;f.refresh();f.resolve();await tick();f.refresh();f.panel.scrollTop=80;f.panel.scrollHeight=500;f.button('Load older messages').props.onClick();f.refresh();assert.match(f.text,/text-one/);assert.equal(f.panel.scrollTop,80);f.resolve([item('zero')],{next_cursor:null});await tick();f.panel.scrollHeight=650;f.refresh();assert.equal(f.panel.scrollTop,230);
 f.props.visible=false;f.refresh();assert.equal(f.nodes()[0].props.hidden,true);f.props.visible=true;f.refresh();assert.equal(f.panel.scrollTop,230);assert.ok(f.focused>0);
 f.props.scope='B';f.props.target={sessionId:'s-other',threadId:'other',generation:'g2'};f.refresh(false);assert.doesNotMatch(f.text,/text-one/);f.refresh();f.cleanup();
});
test('R3B empty, unavailable, disconnected and unsupported histories preserve terminal guidance',async()=>{
 const f=fixture();f.props.visible=true;f.refresh();f.resolve([],{next_cursor:null});await tick();f.refresh();assert.match(f.text,/No saved messages/);f.props.scope='unsupported';f.refresh();f.pending.at(-1).reject('conversation_unsupported');await tick();f.refresh();assert.match(f.text,/conversation_unsupported/);assert.match(f.text,/Terminal/);assert.ok(f.button('Retry conversation'));f.props.available=false;f.refresh();assert.match(f.text,/Background connection unavailable/);f.props.available=true;f.props.target=null;f.refresh();assert.match(f.text,/verified local Codex/);f.cleanup();
});
test('a Codex conversation awaiting trusted hooks explains how to reconnect without reading an unverified history',()=>{
 const f=fixture();
 Object.assign(f.props,{visible:true,target:null,awaitingCodexHooks:true});
 f.refresh();f.refresh();
 assert.match(f.text,/\/hooks.*review.*YAM.*restart Codex/i);
 assert.ok(f.button('Open Terminal'));
 assert.deepEqual(f.calls,[]);
 f.props.available=false;f.refresh();assert.doesNotMatch(f.text,/\/hooks/);
 f.props.available=true;f.props.awaitingCodexHooks=false;f.refresh();assert.match(f.text,/verified local Codex/);
 f.cleanup();
});
test('R3B close and unmount cancel reading and fence late component updates',async()=>{
 const f=fixture();f.props.visible=true;f.refresh();f.props.visible=false;f.refresh();assert.ok(f.calls.some(c=>c[0]==='cancel_codex_conversation'));f.resolve([item('late')]);await tick();f.refresh();assert.doesNotMatch(f.text,/text-late/);f.props.visible=true;f.refresh();f.cleanup();const before=f.updates;f.resolve();await tick();assert.equal(f.updates,before);
});
test('R3B App keeps TerminalLayout mounted and separates input from the reader',()=>{
 const source=readFileSync(new URL('../src/App.tsx',import.meta.url),'utf8');assert.match(source,/<ConversationView\s/);assert.match(source,/hidden=\{conversationVisible\}/);assert.match(source,/inert=\{conversationVisible\}/);assert.match(source,/if\(focusInput&&!conversationOpenRef.current/);assert.match(source,/aria-pressed=\{conversationVisible\}/);
 const ast=ts.createSourceFile('App.tsx',source,ts.ScriptTarget.Latest,true,ts.ScriptKind.TSX);let layout;function walk(n){if(ts.isJsxSelfClosingElement(n)&&n.tagName.getText(ast)==='TerminalLayout')layout=n;ts.forEachChild(n,walk);}walk(ast);assert.ok(layout);for(let n=layout.parent;n&&!ts.isReturnStatement(n);n=n.parent)assert.equal(ts.isConditionalExpression(n)||ts.isBinaryExpression(n)&&n.operatorToken.kind===ts.SyntaxKind.AmpersandAmpersandToken,false);
});
test('R3B App reads the latest authenticated agent identity and hides terminal find while reading',()=>{
 const source=readFileSync(new URL('../src/App.tsx',import.meta.url),'utf8');const reader=source.slice(source.indexOf('<ConversationView '),source.indexOf('invoke={invoke}/>',source.indexOf('<ConversationView ')));
 assert.match(reader,/currentAgent\?\.generation/);assert.match(reader,/currentAgent\.agent_session_id/);assert.doesNotMatch(reader,/record\?\.agent/);assert.match(source,/!conversationOpen&&scrollView\?\.find/);
});
test('R3B reopening during cancelled pagination retains all loaded records and last reader focus',async()=>{
 const f=fixture();f.props.visible=true;f.refresh();f.resolve();await tick();f.refresh();f.button('Load older messages').props.onClick();f.resolve([item('zero')],{next_cursor:'older'});await tick();f.refresh();
 let focus=0;const focused={inPanel:true,disabled:false,focus(){if(!this.disabled)focus++;}};f.panel.focusControl=focused;f.nodes()[0].props.onFocusCapture({target:focused});f.button('Load older messages').props.onClick();const reads=f.pending.length;f.props.visible=false;f.refresh();assert.equal(focused.disabled,true);f.resolve([item('late')]);await tick();f.props.visible=true;f.refresh();f.refresh();assert.equal(focus,1);assert.equal(f.pending.length,reads);assert.match(f.text,/text-zero/);assert.match(f.text,/text-two/);assert.doesNotMatch(f.text,/text-late/);f.cleanup();
});
test('R3C explicit refresh merges latest messages without moving a reader who scrolls during loading',async()=>{
 const f=fixture();f.props.visible=true;f.refresh();f.resolve();await tick();f.refresh();f.panel.scrollTop=50;f.button('Refresh conversation').props.onClick();f.refresh();f.panel.scrollTop=30;f.resolve([item('three'),item('two')],{next_cursor:'fresh'});await tick();f.refresh();assert.equal(f.panel.scrollTop,30);assert.match(f.text,/text-one/);assert.match(f.text,/text-three/);f.cleanup();
});
test('R3C visible trusted revisions refresh once, hidden and older notifications do not poll',async()=>{
 const f=fixture();f.props.roundRevision=4;f.props.visible=true;f.refresh();f.resolve();await tick();f.refresh();assert.equal(f.pending.length,1);
 f.props.roundRevision=5;f.refresh();assert.equal(f.pending.length,2);f.props.roundRevision=4;f.refresh();f.props.roundRevision=5;f.refresh();assert.equal(f.pending.length,2);f.resolve();await tick();f.refresh();f.props.visible=false;f.refresh();f.props.roundRevision=10;f.refresh();assert.equal(f.pending.length,2);f.props.visible=true;f.refresh();assert.equal(f.pending.length,3);f.cleanup();
 const source=readFileSync(new URL('../src/ConversationView.tsx',import.meta.url),'utf8');assert.doesNotMatch(source,/setInterval|setTimeout/);
});
test('I1 reader always exposes Terminal fallback even after the selected view disappears',()=>{
 const f=fixture();let terminal=0;f.props.visible=true;f.props.target=null;f.props.onTerminal=()=>terminal++;f.refresh();assert.ok(f.button('Open Terminal'));f.button('Open Terminal').props.onClick();assert.equal(terminal,1);f.cleanup();
});
test('an ended managed conversation explains how to access the recorded terminal without reading or resuming the CLI',()=>{
 const f=fixture();let switched=0;
 Object.assign(f.props,{visible:true,target:null,processConversation:true,recordedConversation:true,onTerminal:()=>switched++});
 f.refresh();
 assert.match(f.text,/This session has ended/);
 assert.doesNotMatch(f.text,/Waiting for the native CLI|verified local Codex/);
 assert.deepEqual(f.calls,[]);
 f.button('Switch to Terminal mode').props.onClick();assert.equal(switched,1);
 f.cleanup();
});
test('I1 focusing the reader section itself never replaces its last focused descendant',async()=>{
 const f=fixture();f.props.visible=true;f.refresh();f.resolve();await tick();f.refresh();let restored=0;const control={inPanel:true,focus(){restored++;}};f.nodes()[0].props.onFocusCapture({target:control,currentTarget:f.panel});f.nodes()[0].props.onFocusCapture({target:f.panel,currentTarget:f.panel});f.props.visible=false;f.refresh();f.props.visible=true;f.refresh();f.refresh();assert.equal(restored,1);f.cleanup();
});

test('followup loading layout keeps the same message anchor while older messages prepend',async()=>{
 const f=fixture(true);f.props.visible=true;f.refresh();f.resolve();await tick();f.refresh();f.panel.scrollTop=80;
 const before=f.panel.scrollHeight;f.button('Load older messages').props.onClick();f.refresh();assert.equal(f.panel.scrollHeight,before,'loading status must not insert layout above saved messages');
 f.panel.scrollTop=60;f.resolve([item('zero')],{next_cursor:'older'});await tick();f.refresh();assert.equal(f.panel.scrollTop,160,'preserve the reader position reached during loading plus the new article height');f.cleanup();
});

const nativeRange=(first,last)=>Array.from({length:last-first+1},(_,index)=>({
 id:'m'+(first+index),role:'assistant',text:'message '+(first+index),
}));
const displayed=f=>f.nodes().filter(node=>node.type==='article').map(node=>node.props.key);

test('native reader keeps the live window while an earlier page is loading and after it arrives',async()=>{
 const f=fixture();let finish;
 Object.assign(f.props,{visible:true,target:null,findRequest:1,nativeMessages:nativeRange(17,32),nativeCursor:'m17',
  readEarlier:async cursor=>{assert.equal(cursor,'m17');return new Promise(resolve=>{finish=resolve;});}});
 f.refresh();f.refresh();f.button('Load earlier messages').props.onClick();
 f.props.nativeMessages=nativeRange(18,33);f.props.nativeCursor='m18';f.refresh();f.refresh();
 finish({messages:nativeRange(1,16)});await tick();f.refresh();f.refresh();
 f.props.nativeMessages=nativeRange(19,34);f.props.nativeCursor='m19';f.props.nativeMessages[0].text='completed message 19';f.refresh();f.refresh();
 assert.deepEqual(displayed(f),nativeRange(1,34).map(message=>message.id));
 assert.match(f.text,/completed message 19/);
 const input=f.nodes().find(row=>row.type==='input'&&row.props.type==='search');
 input.props.onChange({currentTarget:{value:'message 17'}});f.refresh();
 assert.equal(f.nodes().filter(row=>row.type==='mark').length,1);
 assert.equal(f.button('Load earlier messages'),undefined);
 f.cleanup();
});

test('native reader ignores late pages after switching away and returning to the same scope',async()=>{
 const f=fixture();let finish;
 Object.assign(f.props,{visible:true,target:null,findRequest:1,nativeMessages:nativeRange(17,32),nativeCursor:'m17',
  readEarlier:async()=>new Promise(resolve=>{finish=resolve;})});
 f.refresh();f.refresh();f.button('Load earlier messages').props.onClick();
 Object.assign(f.props,{scope:'B',nativeMessages:nativeRange(501,501),nativeCursor:undefined});f.refresh();f.refresh();
 Object.assign(f.props,{scope:'A',nativeMessages:nativeRange(100,115),nativeCursor:'m100'});f.refresh();f.refresh();
 finish({messages:nativeRange(1,16)});await tick();f.refresh();f.refresh();
 assert.deepEqual(displayed(f),nativeRange(100,115).map(message=>message.id));f.cleanup();
});

test('native reader shows bounded body and history notices outside search',()=>{
 const f=fixture();Object.assign(f.props,{target:null,visible:true,nativeHistoryLimited:true,
  nativeMessages:[{id:'m2',role:'assistant',text:'prefix',truncated:true}],nativeCursor:'m2',readEarlier:async()=>null});
 f.refresh();assert.match(f.text,/Message preview truncated/);assert.match(f.text,/Earlier messages exceed the retained history limit/);
 assert.ok(f.button('Load earlier messages'));f.cleanup();
});

test('native live history is bounded and all current messages remain searchable',()=>{
 const f=fixture();Object.assign(f.props,{target:null,visible:true,findRequest:1});
 for(let first=1;first<=511;first+=15){
  f.props.nativeMessages=nativeRange(first,first+15);f.props.nativeCursor='m'+first;f.refresh();f.refresh();
 }
 assert.deepEqual(displayed(f),nativeRange(27,526).map(message=>message.id));
 assert.match(f.text,/Only the most recent 500 loaded messages are shown/);f.cleanup();
});

test('a burst larger than a native page bridges the missing messages back to loaded history',async()=>{
 const f=fixture(),requested=[];
 Object.assign(f.props,{target:null,visible:true,nativeMessages:nativeRange(17,32),nativeCursor:'m17',
  readEarlier:async cursor=>{
   requested.push(cursor);
   const end=Number(cursor.slice(1))-1;
   return {messages:nativeRange(Math.max(1,end-15),end),...(end>16?{beforeCursor:'m'+(end-15)}:{})};
  }});
 f.refresh();f.refresh();f.button('Load earlier messages').props.onClick();await tick();f.refresh();f.refresh();
 Object.assign(f.props,{nativeMessages:nativeRange(61,76),nativeCursor:'m61'});f.refresh();
 for(let n=0;n<4;n++){await tick();f.refresh();}
 assert.deepEqual(requested,['m17','m61','m45']);
 assert.deepEqual(displayed(f),nativeRange(1,76).map(m=>m.id));f.cleanup();
});

test('only a confirmed expired cursor retires an overlapping read while keeping local messages',async()=>{
 const f=fixture(),requests=[];let response=null;
 Object.assign(f.props,{target:null,visible:true,nativeMessages:nativeRange(17,32),nativeCursor:'m17',
  readEarlier:async cursor=>{requests.push(cursor);return response;}});
 f.refresh();f.refresh();
 Object.assign(f.props,{nativeMessages:nativeRange(18,33),nativeCursor:'m18'});f.refresh();f.refresh();
 f.button('Load earlier messages').props.onClick();await tick();f.refresh();
 assert.match(f.text,/Could not load earlier messages/);
 response={expiredCursor:'m17'};
 f.button('Load earlier messages').props.onClick();await tick();f.refresh();
 assert.match(f.text,/Earlier messages are no longer available from this session/);
 assert.equal(f.button('Load earlier messages'),undefined);
 Object.assign(f.props,{nativeMessages:nativeRange(19,34),nativeCursor:'m19'});f.refresh();f.refresh();
 assert.deepEqual(requests,['m17','m17']);
 assert.deepEqual(displayed(f),nativeRange(17,34).map(m=>m.id));assert.equal(f.button('Load earlier messages'),undefined);
 f.cleanup();
});

test('eviction during automatic gap backfill leaves both loaded segments readable with an explicit gap',async()=>{
 const f=fixture(),requests=[];
 Object.assign(f.props,{target:null,visible:true,nativeMessages:nativeRange(1,16),
  readEarlier:async cursor=>{requests.push(cursor);return {expiredCursor:cursor};}});
 f.refresh();f.refresh();Object.assign(f.props,{nativeMessages:nativeRange(50,65),nativeCursor:'m50'});f.refresh();await tick();f.refresh();
 assert.match(f.text,/Previously loaded messages · continuity unverified/);
 assert.deepEqual(displayed(f),[...nativeRange(1,16),...nativeRange(50,65)].map(m=>m.id));
 assert.equal(f.button('Load earlier messages'),undefined);assert.deepEqual(requests,['m50']);f.cleanup();
});

test('ACP limits and refusal show the cause on the affected prompt, including turns without an answer',()=>{
 const f=fixture();
 Object.assign(f.props,{visible:true,target:null,nativeMessages:[
  {id:'one',role:'user',text:'First',stopReason:'max_tokens'},
  {id:'two',role:'user',text:'Second',stopReason:'max_turn_requests'},
  {id:'three',role:'user',text:'Third',stopReason:'refusal'},
 ]});
 f.refresh();
 const rows=f.nodes().filter(n=>n.type==='article').map(row=>JSON.stringify(row));
 assert.match(rows[0],/Needs attention.*token limit.*max_tokens/);
 assert.match(rows[1],/Needs attention.*request limit.*max_turn_requests/);
 assert.match(rows[2],/declined.*refusal/);
 f.cleanup();
});
