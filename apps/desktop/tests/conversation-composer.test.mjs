// Author: Jeff.Liu.
import {existsSync,readFileSync} from 'node:fs';
import {test} from 'node:test';
import assert from 'node:assert/strict';
import ts from 'typescript';
import {setImmediate as tick} from 'node:timers/promises';
import {modelPresentation} from '../src-tauri/pi/model-label.mjs';

async function fixture(copy=async()=>{}){
 const {composerSendKey,managedConversationText}=await import('../src/managed-conversation.ts');
 const {conversationProgress,elapsedConversationTime}=await import('../src/conversation-progress.ts');
 const file=new URL('../src/ConversationComposer.tsx',import.meta.url);
 assert.ok(existsSync(file),'the composer must exist');
 const tree=ts.createSourceFile('ConversationComposer.tsx',readFileSync(file,'utf8'),ts.ScriptTarget.Latest,true,ts.ScriptKind.TSX);
 const routing=ts.createSourceFile('PiRouting.tsx',readFileSync(new URL('../src/PiRouting.tsx',import.meta.url),'utf8'),ts.ScriptTarget.Latest,true,ts.ScriptKind.TSX);
 const sharedOptions=routing.statements.filter(n=>ts.isFunctionDeclaration(n)&&['routingModelPresentation','routingModelOptions'].includes(n.name?.text)).map(n=>n.getText(routing).replace(/^export /,''));
 const code=ts.transpileModule([...sharedOptions,...tree.statements.filter(n=>!ts.isImportDeclaration(n)).map(n=>n.getText(tree).replace(/^export /,''))].join('\n'),{compilerOptions:{jsx:ts.JsxEmit.React,target:ts.ScriptTarget.ESNext}}).outputText;
 const slots=[];let index=0;
 const React={createElement:(type,props,...children)=>({type,props,children:children.flat(Infinity)})};
 const useState=initial=>{const i=index++;if(!(i in slots))slots[i]=typeof initial==='function'?initial():initial;return [slots[i],next=>slots[i]=typeof next==='function'?next(slots[i]):next];};
 const useRef=initial=>{const i=index++;return slots[i]??(slots[i]={current:initial});};
 const useId=()=>`field-${index++}`;
 const component=new Function('React','useState','useRef','useId','useEffect','t','navigator','composerSendKey','managedConversationText','conversationProgress','elapsedConversationTime','Select','Copy','Square','ArrowUpRight','modelPresentation',`${code};return {ConversationComposer,conversationComposerSession,ConversationProgress,routingModelOptions};`)(React,useState,useRef,useId,()=>{},(s,values={})=>s.replace(/\{\{(\w+)\}\}/g,(_,key)=>values[key]),{clipboard:{writeText:copy}},composerSendKey,managedConversationText,conversationProgress,elapsedConversationTime,'shared-select','copy-icon','stop-icon','send-icon',modelPresentation);
 const walk=node=>node&&typeof node==='object'?[node,...node.children.flatMap(walk)]:[];
 const render=(sessionId,visible=true,native=null,managed=false,agent,turnRoute,options={})=>{index=0;return walk(component.ConversationComposer({sessionId,visible,native,managed,agent,turnRoute,...options}));};
 return {render,routingModelOptions:component.routingModelOptions,eligible:component.conversationComposerSession,progress:activity=>{index=slots.length;return walk(component.ConversationProgress({activity}));}};
}
const input=nodes=>nodes.find(n=>n.type==='textarea');
const button=nodes=>nodes.find(n=>n.type==='button');
const edit=(nodes,value)=>input(nodes).props.onChange({currentTarget:{value}});
const pickerOptions=picker=>picker.children.flatMap(node=>node.type==='optgroup'?node.children:[node]);

test('only running local interactive managed CLI sessions expose the composer',async()=>{
 const f=await fixture();
 for(const adapter of ['pi','omp','codex','claude','shell','gemini','opencode','dsh','agy']){
  const summary={session_id:'s-one',launch:{adapter,mode:'interactive'}};
  assert.equal(f.eligible(summary,'running'),adapter==='shell'?null:'s-one');
  assert.equal(f.eligible({...summary,ssh:{}},'running'),null);
  assert.equal(f.eligible(summary,'stopped'),null);
  assert.equal(f.eligible({...summary,launch:{adapter,mode:'task'}},'running'),null);
 }
});

test('the next-message options are ahead of the compact input, with permissions and send in the toolbar',async()=>{
 const f=await fixture();
 const controls=[{id:'model',category:'model',label:'Model',value:'auto',choices:[{value:'auto',label:'Automatic routing'}]},
  {id:'permission',category:'permission',label:'Permission mode',value:'ask',choices:[{value:'ask',label:'Ask'}]}];
 const nodes=f.render('a',true,{key:'a',adapter:'pi',state:{ready:true,controls}});
 const position=name=>nodes.findIndex(node=>node.props?.className===name);
 assert.ok(position('conversation-next')>=0&&position('conversation-next')<position('conversation-composer'));
 assert.equal(input(nodes).props.rows,1);
 assert.ok(position('conversation-composer-toolbar')>position('conversation-composer'));
});

test('the next-message row selects a saved strategy independently of the manual model',async()=>{
 const f=await fixture(),changes=[];
 const policy={current:'fast',choices:[{value:'fast',label:'Quick replies'},{value:'review',label:'Review strategy'}],busy:false,ready:true,isChanging:()=>false,choose:async value=>changes.push(value)};
 const model={id:'model',category:'model',label:'Model',value:'auto',choices:[{value:'auto',label:'Automatic routing'}]};
 const native={key:'a',adapter:'pi',state:{ready:true,controls:[model]}};
 const read=(agent,settings=policy)=>f.render('a',true,native,true,agent,undefined,{routingPolicy:settings});
 const picker=nodes=>nodes.find(node=>node.props?.['aria-label']==='Automatic routing strategy');
 const nodes=read();assert.ok(picker(nodes));assert.equal(picker(nodes).props.value,'fast');
 assert.equal(nodes.find(node=>node.props?.['aria-label']==='Model').props.value,'auto');
 await picker(nodes).props.onChange({currentTarget:{value:'review'}});
 assert.deepEqual(changes,['review']);
 assert.equal(picker(read({phase:'working',integration:'connected'})).props.disabled,true);
 edit(nodes,'a new request');
 assert.equal(read(undefined,{...policy,busy:true}).find(node=>node.props?.['aria-label']==='Send to Pi').props.disabled,true);
});

test('the installed frontend removes legacy model entries from an already running Pi bridge',async()=>{
 const f=await fixture(),changes=[];
 const models=[['auto','Automatic routing'],['openai/chat-latest','Chat Latest'],['openai/gpt-4','GPT-4'],['openai/gpt-4-turbo','GPT-4 Turbo'],['openai/gpt-4.1','GPT-4.1'],['openai/gpt-4.1-mini','GPT-4.1 mini'],['openai/gpt-4.1-nano','GPT-4.1 nano'],['openai/gpt-6.2-sol','GPT-6.2 Sol'],['magpie/local','Local']];
 const control={id:'model',category:'model',label:'Model',value:'auto',choices:models.map(([value,label])=>({value,label}))};
 const native={key:'a',adapter:'pi',state:{ready:true,controls:[control]},configure:async(...args)=>{changes.push(args);return 'accepted';}};
 const picker=(keys,adapter='pi')=>f.render('a',true,{...native,adapter},true,undefined,undefined,{piModels:keys.map(key=>({key}))}).find(node=>node.props?.['aria-label']==='Model');
 const values=select=>pickerOptions(select).map(node=>node.props.value);
 assert.deepEqual(values(picker([])),['auto']);
 const allowed=['openai/gpt-6.2-sol','magpie/local'];
 const select=picker(allowed);
 assert.deepEqual(values(select),['auto',...allowed]);
 await select.props.onChange({currentTarget:{value:'openai/gpt-4'}});
 await select.props.onChange({currentTarget:{value:'openai/gpt-6.2-sol'}});
 assert.deepEqual(changes,[['model','openai/gpt-6.2-sol']]);
 control.value='openai/gpt-4';
 assert.equal(pickerOptions(picker(allowed)).find(node=>node.props.value==='openai/gpt-4').props.disabled,true);
 assert.equal(values(picker([], 'omp')).length,models.length);
});

test('Pi composer uses the same grouped, single-line model options as routing configuration',async()=>{
 const f=await fixture();
 const piModels=[
  {key:'openai/gpt-6.2-sol',name:'GPT-6.2 Sol',source:'chatgpt-subscription',billing:'subscription',legacy_alias:true},
  {key:'magpie/deepseek/deepseek-flash',name:'DeepSeek-V4.1-Flash · DeepSeek',source:'pi-native',billing:'api'},
  {key:'magpie/compay-ai/qwen3.7-plus',name:'Qwen3.7 Plus · compay-ai',source:'pi-native',billing:'api'},
 ];
 const control={id:'model',category:'model',label:'Model',value:piModels[1].key,choices:[{value:'auto',label:'Automatic routing'},...piModels.map(({key,name})=>({value:key,label:name}))]};
 const picker=(models=piModels,adapter='pi')=>f.render('a',true,{key:'a',adapter,state:{ready:true,controls:[control]}},true,undefined,undefined,{piModels:models}).find(node=>node.props?.['aria-label']==='Model');
 assert.deepEqual(picker().children.filter(node=>node.type==='optgroup'),f.routingModelOptions(piModels));
 assert.deepEqual(pickerOptions(picker()).map(node=>[node.props.value,node.children[0]]),[
  ['auto','Automatic routing'],[piModels[0].key,'Pi native · ChatGPT subscription · gpt-6.2-sol'],
  [piModels[1].key,'Magpie · deepseek · deepseek-flash'],[piModels[2].key,'Magpie · compay-ai · qwen3.7-plus'],
 ]);
 assert.match(picker().props.title,/Magpie · deepseek · deepseek-flash/);
 assert.equal(picker().props.searchLabel,'Search models');
 const withoutCatalog=pickerOptions(picker([])).filter(node=>node.props.value!=='auto');
 assert.equal(withoutCatalog.length,1);assert.equal(withoutCatalog[0].props.disabled,true);
 assert.equal(pickerOptions(picker(piModels,'omp'))[2].children[0],'DeepSeek-V4.1-Flash · DeepSeek');
});

test('a restored Pi conversation labels the last saved reply and hides it when sending a new turn',async()=>{
 const f=await fixture(),agent={phase:'idle',integration:'connected',turn_id:null};
 const native={adapter:'pi',key:'a',state:{ready:true,messages:[{id:'answer',role:'assistant',text:'saved',model:'saved-model',effort:'high'}]},send:async()=> 'accepted'};
 const read=()=>f.render('a',true,native,true,agent,undefined,{onRoutingDetails(){}});
 const route=nodes=>nodes.find(node=>node.props?.className==='conversation-turn-route');
 assert.match(route(read())?.children.join(' ')??'',/Latest reply used: saved-model · high/);
 edit(read(),'new turn');await read().find(node=>node.props?.['aria-label']==='Send to Pi').props.onClick();
 assert.equal(route(read()),undefined);
});

test('multiline Chinese drafts stay isolated across session and view changes',async()=>{
 const copies=[],f=await fixture(async text=>copies.push(text));
 const message='请检查这个函数\n    return value;';
 edit(f.render('a'),message);edit(f.render('b'),'另外的任务');
 assert.deepEqual(f.render('a',false),[]);
 let nodes=f.render('a');assert.equal(input(nodes).props.value,message);
 assert.equal(input(nodes).props.onKeyDown,undefined,'copy mode keeps native editing keys');
 assert.deepEqual(copies,[]);
 await button(nodes).props.onClick();
 assert.deepEqual(copies,[message]);
 assert.equal(input(f.render('a')).props.value,message);
 assert.equal(input(f.render('b')).props.value,'另外的任务');
});

test('copy failures preserve the draft and show status only for that session',async()=>{
 const f=await fixture(async()=>{throw Error('clipboard unavailable');});
 assert.equal(button(f.render('a')).props.disabled,true);
 edit(f.render('a'),'需要保留');await button(f.render('a')).props.onClick();
 assert.match(JSON.stringify(f.render('a')),/Could not copy the draft/);
 assert.equal(input(f.render('a')).props.value,'需要保留');
 assert.doesNotMatch(JSON.stringify(f.render('b')),/Could not copy the draft/);
 assert.deepEqual(f.render(null),[]);
});

test('double submit sends once and a late receipt only clears its original draft',async()=>{
 const f=await fixture(),calls=[];let release;
 const native={key:'a',state:{ready:true},send(id,text){calls.push([id,text]);return new Promise(resolve=>release=resolve);}};
 const send=nodes=>nodes.find(n=>n.type==='button'&&n.props['aria-label']==='Send to Pi');
 edit(f.render('a',true,native),'原始请求');
 const button=send(f.render('a',true,native)),first=button.props.onClick();
 await button.props.onClick();
 edit(f.render('b'),'另一工作树');
 release('accepted');await first;
 assert.equal(calls.length,1);assert.equal(calls[0][1],'原始请求');
 assert.equal(input(f.render('a',true,native)).props.value,'');
 assert.equal(input(f.render('b')).props.value,'另一工作树');
});

test('unconfirmed sends keep the draft and only query the existing request ID',async()=>{
 const f=await fixture(),calls=[];
 const native={key:'a',state:{ready:true},async send(id){calls.push(['send',id]);return 'pending';},async check(id){calls.push(['check',id]);return calls.length===2?'unknown':'accepted';}};
 const action=(nodes,label)=>nodes.find(n=>n.type==='button'&&(n.props['aria-label']===label||n.children.includes(label)));
 edit(f.render('a',true,native),'等待确认');
 await action(f.render('a',true,native),'Send to Pi').props.onClick();
 const waiting=f.render('a',true,native);
 assert.equal(input(waiting).props.value,'等待确认');assert.equal(action(waiting,'Send to Pi').props.disabled,true);
 await action(waiting,'Check delivery').props.onClick();
 assert.deepEqual(calls.map(([kind])=>kind),['send','check','check']);
 assert.equal(new Set(calls.map(([,id])=>id)).size,1);
 assert.equal(input(f.render('a',true,native)).props.value,'');
});

test('composer sends plain Return or the selected modifier and preserves IME, repeat and line breaks',async()=>{
 const {composerSendKey}=await import('../src/managed-conversation.ts');
 const base={key:'Enter',shiftKey:false,metaKey:false,ctrlKey:false,altKey:false,repeat:false,nativeEvent:{isComposing:false,keyCode:13}};
 assert.equal(composerSendKey(base,false),true);
 assert.equal(composerSendKey(base,true),false);
 assert.equal(composerSendKey({...base,metaKey:true},true),true);
 assert.equal(composerSendKey({...base,ctrlKey:true},true,false),true);
 assert.equal(composerSendKey({...base,metaKey:true},true,false),false);
 for(const extra of [{shiftKey:true},{ctrlKey:true},{altKey:true},{repeat:true},{nativeEvent:{isComposing:true}},{nativeEvent:{isComposing:false,keyCode:229}}])assert.equal(composerSendKey({...base,...extra},false),false);
});

test('conversation view eligibility comes from the local session launch',async()=>{
 const {canShowSessionConversation}=await import('../src/managed-conversation.ts');
 const session=(adapter,extra_args='',ssh=null)=>({launch:{adapter,mode:'interactive',extra_args},ssh});
 assert.equal(canShowSessionConversation(null),false);
 assert.equal(canShowSessionConversation(session('shell')),false);
 assert.equal(canShowSessionConversation(session('codex','',{})),false);
 for(const adapter of ['pi','omp','codex'])assert.equal(canShowSessionConversation(session(adapter)),true,adapter);
 for(const adapter of ['claude','gemini','opencode','dsh','agy']){
  assert.equal(canShowSessionConversation(session(adapter,'--yam-chat')),true,adapter);
  assert.equal(canShowSessionConversation(session(adapter)),false,adapter);
 }
 assert.equal(canShowSessionConversation({launch:{adapter:'pi',mode:'task',extra_args:''}}),false);
});

test('composer puts permissions and send in the toolbar and model and reasoning in next-message settings',async()=>{
 const f=await fixture();
 const controls=['model','effort','permission'].map(category=>{const value=category==='model'?'p/one':'one';return {id:category,category,label:category,value,choices:[{value,label:'One'}]};});
 const native={key:'fixture',adapter:'pi',state:{controls,ready:true}};
 const tree=f.render('session',true,native);
 const toolbar=tree.find(node=>node.props?.className==='conversation-composer-toolbar');
 assert.ok(toolbar);
 const [permission,actions]=toolbar.children;
 const settings=tree.find(node=>node.props?.className==='conversation-next');
 assert.ok(permission.children.some(node=>node.props?.['aria-label']==='permission'));
 assert.ok(settings.children.some(node=>node.props?.['aria-label']==='model'));
 assert.equal(settings.children.find(node=>node.props?.['aria-label']==='model')?.props.title,'model · Pi native · p · one');
 assert.ok(settings.children.some(node=>node.props?.['aria-label']==='effort'));
 assert.ok(actions.children.some(node=>node.props?.['aria-label']==='Send to Pi'));
 const running=f.render('session',true,{...native,state:{...native.state,turnId:'running'}});
 assert.ok(running.some(node=>node.props?.['aria-label']==='Stop current response'));
 assert.ok(!running.some(node=>node.props?.['aria-label']==='Send to Pi'));
});

test('composer distinguishes a connecting CLI from a connected native editor that is not ready',async()=>{
 const f=await fixture(),status=nodes=>nodes.find(node=>node.props?.role==='status')?.children[0];
 assert.equal(status(f.render('session',true,null,true)),'Waiting for the native CLI to connect.');
 const native={key:'pi-session',adapter:'pi',state:{ready:false}};
 assert.equal(status(f.render('session',true,native,true)),'The original editor must be empty and idle to send.');
});

test('shared conversation progress uses authenticated stages and preserves the turn clock',async()=>{
 const {conversationProgress,elapsedConversationTime}=await import('../src/conversation-progress.ts');
 const running={status:'running',available:true,agent:{integration:'connected',phase:'working',turn_id:'t',turn_started_at:100,last_state_at:107}};
 assert.deepEqual(conversationProgress({...running,submission:{state:'accepted',startedAt:99_000}}),{label:'Waiting for a reply…',startedAt:99000});
 assert.deepEqual(conversationProgress({...running,nativeProgress:{stage:'tool',startedAt:100_000}}),{label:'Running tools…',startedAt:100000});
 assert.deepEqual(conversationProgress({...running,nativeProgress:{stage:'reply',startedAt:100_000}}),{label:'Receiving a reply…',startedAt:100000});
 assert.equal(conversationProgress({...running,agent:{...running.agent,route_pending:true}}).label,'Selecting a model…');
 assert.equal(conversationProgress({...running,approval:true}).label,'Waiting for approval…');
 assert.deepEqual(conversationProgress({...running,agent:{...running.agent,phase:'needs_permission'},nativeProgress:{stage:'tool',startedAt:100_000}}),{label:'Waiting for approval…',startedAt:100000});
 assert.deepEqual(conversationProgress({...running,agent:{...running.agent,phase:'response_finished',last_state_at:131}}),{label:'Response finished',startedAt:100000,endedAt:131000});
 assert.equal(conversationProgress({...running,status:'stopped',nativeProgress:{stage:'tool',startedAt:100_000}}),null);
 assert.equal(conversationProgress({...running,available:false})?.label,'Live progress unavailable');
 assert.equal(elapsedConversationTime(100_000,99_000),'0:00');
 assert.equal(elapsedConversationTime(100_000,164_500),'1:04');
});

test('only passive waits animate and reduced motion preserves status and elapsed time',async()=>{
 const f=await fixture();
 const indicator=nodes=>nodes.find(node=>node.props?.className==='conversation-progress');
 const startedAt=Date.now();
 for(const label of ['Sending to the CLI…','Selecting a model…','Waiting for a reply…','Running tools…','Receiving a reply…']){
  const nodes=f.progress({label,startedAt});
  assert.equal(indicator(nodes).props['data-animate'],true);
  assert.deepEqual(nodes.find(node=>node.props?.role==='status').children,[label]);
  assert.equal(nodes.filter(node=>node.props?.className==='conversation-progress-dot').length,3);
  assert.equal(nodes.find(node=>node.type==='time').props.className,'conversation-progress-time');
  assert.equal(nodes.find(node=>node.props?.className==='conversation-progress-dot').props['aria-hidden'],'true');
 }
 const approval=f.progress({label:'Waiting for approval…',startedAt});
 assert.equal(indicator(approval).props['data-animate'],false);
 assert.ok(approval.find(node=>node.props?.title==='Elapsed time'));
 assert.equal(indicator(f.progress({label:'Live progress unavailable'})).props['data-animate'],false);
 const finished=f.progress({label:'Response finished',startedAt,endedAt:startedAt+8000});
 assert.equal(indicator(finished).props['data-animate'],false);
 assert.deepEqual(finished.find(node=>node.type==='time').children,['0:08']);
 const css=readFileSync(new URL('../src/App.css',import.meta.url),'utf8');
 assert.match(css,/@media\s*\(prefers-reduced-motion:\s*no-preference\)\s*\{\s*\.conversation-progress\[data-animate="true"\][^{]*\{[^}]*animation:/);
});

test('accepted delivery keeps the send clock through stale, working and settled agent states',async()=>{
 const {conversationProgress}=await import('../src/conversation-progress.ts');
 const agent={integration:'connected',phase:'response_finished',turn_id:'previous',turn_started_at:90,last_state_at:99};
 const submission={startedAt:100500,previousTurnId:'previous',state:'accepted'};
 const options={available:true,status:'running',agent,submission};
 assert.deepEqual(conversationProgress(options),{label:'Waiting for a reply…',startedAt:100500});
 assert.deepEqual(conversationProgress({...options,available:false}),{label:'Live progress unavailable',startedAt:100500});
 const current={...agent,phase:'working',turn_id:'current',turn_started_at:102,last_state_at:103};
 assert.deepEqual(conversationProgress({...options,agent:current,nativeProgress:{stage:'tool',startedAt:102010}}),{label:'Running tools…',startedAt:100500});
 const finished={...current,phase:'response_finished',last_state_at:113};
 assert.deepEqual(conversationProgress({...options,agent:finished}),{label:'Response finished',startedAt:100500,endedAt:113000});
 const later={...current,turn_id:'later',turn_started_at:130,last_state_at:130};
 assert.deepEqual(conversationProgress({...options,agent:later,submission:{...submission,turnId:'current'}}),{label:'Waiting for a reply…',startedAt:130000});
});
test('live stage snapshots accept only bounded phase metadata',async()=>{
 const {managedConversationReply}=await import('../src/managed-conversation.ts');
 const snapshot={nativeId:'fixture',requestId:null,receipt:'none',ready:false,messages:[]};
 for(const progress of [{stage:'tool',startedAt:5,text:'hidden'},{stage:'toString',startedAt:5},{stage:'tool',startedAt:-1}]){
  assert.equal(managedConversationReply({...snapshot,progress},'fixture',null),null);
 }
 const known={...snapshot,progress:{stage:'thinking',startedAt:100}};
 assert.deepEqual(managedConversationReply(known,'fixture',null),known);
});

test('the shared composer shows progress immediately on send and avoids idle-editor guidance while Pi or OMP is working',async()=>{
 const progress=nodes=>nodes.find(node=>node.type?.name==='ConversationProgress')?.props.activity;
 for(const adapter of ['pi','omp']){
  let acknowledge;
  const f=await fixture(),native={key:adapter,adapter,state:{ready:true},send:()=>new Promise(resolve=>acknowledge=resolve)};
  edit(f.render('a',true,native),'Hello');
  const operation=f.render('a',true,native).find(node=>node.props?.['aria-label']===`Send to ${adapter==='pi'?'Pi':'OMP'}`).props.onClick();
  assert.equal(progress(f.render('a',true,native)).label,'Sending to the CLI…');
  assert.equal(progress(f.render('other',true,null)),undefined);
  acknowledge('accepted');await operation;
  const agent={phase:'working',integration:'connected',last_state_at:100,turn_id:'turn'};
  const active=f.render('a',true,{...native,state:{ready:false}},true,agent);
  assert.equal(progress(active).label,'Waiting for a reply…');
  assert.doesNotMatch(JSON.stringify(active),/original editor must be empty/);
 }
});

test('Pi and OMP shared bridge report actual execution stages without leaking reasoning text',async()=>{
 const {installManagedConversation}=await import('../src-tauri/pi/conversation.mjs');
 const handlers=new Map(),nativeId='bd333267-e498-4fe8-a487-25ad9aa8aaaa';
 const pi={on:(name,handler)=>handlers.set(name,handler),sendUserMessage(){}};
 const ctx={hasUI:true,isIdle:()=>false,hasPendingMessages:()=>false,ui:{getEditorText:()=>''},sessionManager:{getBranch:()=>[]}};
 const control=installManagedConversation(pi,{identify:()=>nativeId}),read=()=>control(ctx,'conversation-state',{nativeId}).progress;
 handlers.get('agent_start')({},ctx);
 const initial=read();
 assert.equal(initial.stage,'waiting');
 assert.ok(Number.isSafeInteger(initial.startedAt));
 handlers.get('message_update')({message:{role:'assistant',content:[{type:'thinking',thinking:'private reasoning'}]}},ctx);
 assert.deepEqual(read(),{...initial,stage:'thinking'});
 handlers.get('tool_execution_start')({toolCallId:'a'},ctx);
 handlers.get('tool_execution_start')({toolCallId:'b'},ctx);
 handlers.get('tool_execution_end')({toolCallId:'a'},ctx);
 assert.deepEqual(read(),{...initial,stage:'tool'});
 handlers.get('tool_execution_end')({toolCallId:'b'},ctx);
 handlers.get('message_update')({message:{role:'assistant',content:[{type:'text',text:'draft reply'}]}},ctx);
 assert.deepEqual(read(),{...initial,stage:'reply'});
 handlers.get('agent_end')({},ctx);
 assert.equal(read(),undefined);
});

test('conversation marker follows CLI argument quoting and toggles without altering other arguments',async()=>{
 const {nativeConversationArgs,usesNativeConversation}=await import('../src/managed-conversation.ts');
 for(const argument of ['--yam-chat',"'--yam-chat'",'"--yam-chat"',"--'yam'-chat"]){
  const args=`--model 'native one' ${argument}`;
  assert.equal(usesNativeConversation(args),true);
  assert.equal(nativeConversationArgs(args,true),args);
  assert.equal(nativeConversationArgs(args,false),"--model 'native one'");
 }
 for(const args of ["--model 'contains --yam-chat marker'",'--model=--yam-chat',"'--yam-chat",'word\\ --yam-chat']){
  assert.equal(usesNativeConversation(args),false);
 }
});

test('Pi result validation fences stale session and request acknowledgements',async()=>{
 const {managedConversationReply}=await import('../src/managed-conversation.ts');
 const value={nativeId:'native-one',requestId:'request-1',receipt:'accepted',ready:false,messages:[{id:'i',role:'assistant',text:'答案'}]};
 assert.deepEqual(managedConversationReply(value,'native-one','request-1'),value);
 assert.equal(managedConversationReply(value,'native-two','request-1'),null);
 assert.equal(managedConversationReply(value,'native-one','request-2'),null);
 assert.equal(managedConversationReply({...value,messages:[{id:'i',role:'tool',text:'a'}]},'native-one','request-1'),null);
});

test('settings and approval are scoped to native advertised choices',async()=>{
 const {managedConversationReply}=await import('../src/managed-conversation.ts');
 const control={id:'permission',category:'permission',label:'Permission mode',value:'default',choices:[{value:'default',label:'Ask'},{value:'plan',label:'Plan'}]};
 const approval={id:'tool-request',title:'Write',detail:'fixture.txt',choices:[{value:'deny',label:'Deny'},{value:'once',label:'Allow once'}]};
 const state={nativeId:'native',requestId:null,receipt:'none',ready:false,messages:[],controls:[control],approval};
 assert.deepEqual(managedConversationReply(state,'native',null),state);
 assert.equal(managedConversationReply({...state,controls:[{...control,value:'unlisted'}]},'native',null),null);
 assert.equal(managedConversationReply({...state,approval:{...approval,choices:[]}},'native',null),null);
 const calls=[], f=await fixture();
 const native={key:'current',state:{...state,ready:true},configure:async (...args)=>(calls.push(args),'accepted'),approve:async (...args)=>(calls.push(args),'accepted')};
 const nodes=f.render('a',true,native);
 assert.ok(!nodes.some(node=>node.type==='select'||node.props?.type==='checkbox'));
 await nodes.find(node=>node.type==='shared-select').props.onChange({currentTarget:{value:'plan'}});
 await nodes.find(node=>node.type==='button'&&node.children.includes('Deny')).props.onClick();
 assert.deepEqual(calls,[['permission','plan'],['tool-request','deny']]);
});

test('a confirmed configuration is visible before sending and an older poll cannot overwrite it',async()=>{
 const file=new URL('../src/managed-conversation.ts',import.meta.url);
 const code=ts.transpile(readFileSync(file,'utf8').replace(/^import .*\n/gm,'').replace(/^export /gm,''),{target:ts.ScriptTarget.ES2022});
 const slots=[];let index=0,cleanup,nextPoll,resolveOld;
 const useRef=value=>slots[index++]??(slots[index-1]={current:value});
 const useEffect=effect=>{cleanup??=effect();};
 const useState=()=>[0,()=>{}];
 const setTimeout=callback=>{nextPoll=callback;};
 const useConversation=new Function('useEffect','useRef','useState','setTimeout','clearTimeout',`${code};return useManagedConversation;`)(useEffect,useRef,useState,setTimeout,()=>{});
 const target={adapter:'opencode',sessionId:'s',nativeId:'native',generation:'generation',desktopGeneration:1,owner:1};
 const result=(value,receipt='none')=>({nativeId:'native',requestId:null,receipt,ready:true,messages:[],controls:[{
  id:'mode',category:'permission',label:'Mode',value,choices:[{value:'plan',label:'Plan'},{value:'build',label:'Build'}]
 }]});
 let reads=0;
 const invoke=(_name,{request})=>request.action==='conversation-config'?Promise.resolve(result('plan','accepted')):
  ++reads===1?Promise.resolve(result('build')):new Promise(resolve=>{resolveOld=resolve;});
 const render=()=>{index=0;return useConversation(target,invoke);};
 render();await tick();
 const session=render();assert.equal(session.state.controls[0].value,'build');
 void nextPoll();
 assert.equal(await session.configure('mode','plan'),'accepted');
 assert.equal(render().state.controls[0].value,'plan');
 resolveOld(result('build'));await tick();
 assert.equal(render().state.controls[0].value,'plan');
 cleanup();
});

test('a native update clears the pending configuration error after applying the requested choice',async()=>{
 const f=await fixture();
 const control={id:'mode',category:'permission',label:'Mode',value:'build',choices:[{value:'build',label:'Build'},{value:'plan',label:'Plan'}]};
 const native={key:'a',adapter:'opencode',state:{ready:true,controls:[control]},async configure(){return 'unknown';}};
 f.render('a',true,native).find(node=>node.type==='shared-select').props.onChange({currentTarget:{value:'plan'}});
 await tick();
 assert.match(JSON.stringify(f.render('a',true,native)),/could not confirm/);
 const confirmed={...native,state:{ready:true,controls:[{...control,value:'plan'}]}};
 assert.doesNotMatch(JSON.stringify(f.render('a',true,confirmed)),/could not confirm/);
});

test('Pi and OMP settings accept only the advertised choice in the idle native session',async()=>{
 const {installManagedConversation}=await import('../src-tauri/pi/conversation.mjs');
 const nativeId='bd333267-e498-4fe8-a487-25ad9aa8aaaa',changes=[];
 const pi={on(){},sendUserMessage(){}};
 let idle=true;
 const ctx={hasUI:true,isIdle:()=>idle,hasPendingMessages:()=>false,ui:{getEditorText:()=>''},sessionManager:{getBranch:()=>[]}};
 const settings={
  options:()=>[{id:'effort',category:'effort',label:'Reasoning',value:'low',choices:[{label:'Low',value:'low'},{label:'High',value:'high'}]}],
  change:async(_ctx,option,value)=>changes.push([option,value])
 };
 const control=installManagedConversation(pi,{identify:()=>nativeId,settings});
 assert.equal(control(ctx,'conversation-state',{nativeId}).controls[0].value,'low');
 assert.equal((await control(ctx,'conversation-config',{nativeId,option:'effort',value:'other'})).receipt,'rejected');
 idle=false;
 assert.equal((await control(ctx,'conversation-config',{nativeId,option:'effort',value:'high'})).receipt,'rejected');
 idle=true;
 assert.equal((await control(ctx,'conversation-config',{nativeId,option:'effort',value:'high'})).receipt,'accepted');
 assert.deepEqual(changes,[['effort','high']]);
});

test('Claude launch reasoning changes only its native effort flag',async()=>{
 const {parseNativeModelDefaults,buildNativeModelArgs}=await import('../src/pi-routing.ts');
 const args="--yam-chat --model 'sonnet[1m]' --effort low";
 assert.deepEqual(parseNativeModelDefaults('claude',args),{model:'sonnet[1m]',effort:'low'});
 assert.equal(buildNativeModelArgs('claude',args,{model:'sonnet[1m]',effort:'high'}),"--yam-chat --model 'sonnet[1m]' --effort 'high'");
});

test('legacy Pi metadata requires a matching generation and an actual execution inside the completed turn',async()=>{
 const {piReplyExecution}=await import('../src/managed-conversation.ts');
 const bounds={generation:'g',start:100,end:120};
 const actual={model:'provider/model',effort:'off',at:101000};
 const parse=patch=>piReplyExecution({state:{generation:'g',phase:'idle',actual,...patch}},bounds);
 assert.deepEqual(parse({}),{model:'model',provider:'provider',effort:'off'});
 for(const patch of [{generation:'old'},{phase:'working'},{actual:null},{actual:{...actual,at:99000}},
  {actual:{...actual,at:100000}},{actual:{...actual,at:121000}},{actual:{...actual,model:'provider/\u202Eunsafe'}}]){
  assert.equal(parse(patch),null);
 }
});

test('the route is visible after the clock and before the draft without an assistant message',async()=>{
 const f=await fixture();
 const agent={integration:'connected',phase:'working',turn_id:'current',turn_started_at:100,last_state_at:100};
 const native={adapter:'pi',key:'a',state:{ready:false,messages:[{id:'older',role:'assistant',text:'prior',model:'old-model',effort:'high'},{id:'prompt',role:'user',text:'hello'}]}};
 const nodes=f.render('a',true,native,true,agent,{provider:'yam-codex',model:'gpt-6-luna',effort:'low',confirmed:false});
 const position=name=>nodes.findIndex(node=>node.props?.className===name);
 const route=nodes[position('conversation-turn-route')];
 assert.ok(position('conversation-turn-route')>nodes.findIndex(node=>node.type?.name==='ConversationProgress'));
 assert.ok(position('conversation-turn-route')<position('conversation-composer'));
 assert.match(route.children.join(' '),/gpt-6-luna.*low/);
 assert.doesNotMatch(JSON.stringify(f.render('a',true,native,true,agent)),/old-model/);
});

test('live route selection uses the current generation and turn before assistant output',async()=>{
 const {liveConversationRoute}=await import('../src/managed-conversation.ts');
 const turn={generation:'g',turnId:'current',start:100,phase:'working'};
 const prior={model:'yam-codex/old-model',effort:'high',at:99000};
 const selected={generation:'g',turnId:'current',phase:'selected',target:{model:'yam-codex/gpt-6-luna',effort:'low'},actual:prior};
 const pi=state=>liveConversationRoute({state},'pi',turn);
 assert.deepEqual(pi(selected),{provider:'yam-codex',model:'gpt-6-luna',effort:'low'});
 for(const patch of [{generation:'other'},{turnId:'old'},{phase:'classifying'},{phase:'idle'},{target:null}])
  assert.equal(pi({...selected,...patch}),null,JSON.stringify(patch));
 assert.equal(pi({...selected,turnId:undefined}),null,'a legacy selection without turn identity may belong to the previous turn');
 assert.equal(pi({...selected,turnId:undefined,phase:'working'}),null,'legacy working snapshot cannot reuse an older actual');
 assert.deepEqual(liveConversationRoute({state:{generation:'g',phase:'pending',target:{model:'subscriber/new',effort:'off'}}},'codex',
  {...turn,pending:true}),{provider:'subscriber',model:'new',effort:'off'});
});

test('live routing reads through the same turn and immediately hides old selections on a new turn',async()=>{
 const file=new URL('../src/managed-conversation.ts',import.meta.url);
 const code=ts.transpile(readFileSync(file,'utf8').replace(/^import .*\n/gm,'').replace(/^export /gm,''),{target:ts.ScriptTarget.ES2022});
 let selected=null,effect=null,timer=null,routeReads=0,pending;
 const useState=()=>[selected,fn=>{selected=fn(selected);}];
 const useEffect=(fn,deps)=>{
  if(effect&&deps.every((value,index)=>value===effect.deps[index]))return;
  effect?.cleanup?.();
  effect={deps,cleanup:fn()};
 };
 const useRoute=new Function('useEffect','useState','setTimeout','clearTimeout',`${code};return useConversationTurnRoute;`)(
  useEffect,useState,fn=>{timer=fn;return 1;},()=>{timer=null;});
 let agent={generation:'g',integration:'connected',phase:'working',turn_id:'one',turn_started_at:100};
 const pick=(turnId,model)=>({state:{generation:'g',phase:'selected',turnId,target:{model,effort:'low'}}});
 let snapshot=pick('one','p/first');
 const invoke=async(name,args)=>{assert.equal(name,'get_pi_routing');assert.deepEqual(args,{sessionId:'fixture'});routeReads++;return snapshot;};
 const render=()=>useRoute('fixture','pi',agent,invoke);
 assert.equal(render(),null);await tick();
 assert.equal(render().model,'first');
 snapshot=pick('one','p/updated');
 await timer();
 assert.equal(render().model,'updated');
 snapshot=new Promise(resolve=>{pending=resolve;});
 const old=timer();
 agent={...agent,turn_id:'two',turn_started_at:110};
 snapshot={state:{generation:'g',phase:'classifying',turnId:'two'}};
 assert.equal(render(),null);
 pending(pick('one','p/late'));
 await old;await tick();
 assert.equal(render(),null);
 snapshot=pick('two','p/second');await timer();
 assert.equal(render().model,'second');
 assert.equal(render().confirmed,false);
 snapshot={state:{generation:'g',phase:'idle',actual:{model:'p/final',effort:'high',at:111300}}};
 agent={...agent,phase:'response_finished',last_state_at:117};
 assert.equal(render(),null,'a selected model is not a confirmed reply');
 await tick();
 assert.deepEqual(render(),{provider:'p',model:'final',effort:'high',confirmed:true});
 assert.equal(timer,null);
 assert.ok(routeReads>=5);
 effect.cleanup();
});

test('sending a new draft hides the previous selected route before the CLI publishes its new turn',async()=>{
 const f=await fixture();
 const agent={integration:'connected',phase:'response_finished',turn_id:'completed',turn_started_at:100,last_state_at:110};
 const native={adapter:'pi',key:'a',state:{ready:true,messages:[]},send:async()=>'accepted'};
 const render=()=>f.render('a',true,native,true,agent,{model:'previous-model',effort:'high',confirmed:false});
 assert.match(JSON.stringify(render()),/previous-model/);
 edit(render(),'next');
 await render().find(node=>node.props?.['aria-label']==='Send to Pi').props.onClick();
 assert.doesNotMatch(JSON.stringify(render()),/previous-model/);
});

test('the shared Pi and OMP bridge exposes a selected route and only aborts its active native turn',async()=>{
 const {installManagedConversation}=await import('../src-tauri/pi/conversation.mjs');
 for(const adapter of ['pi','omp']){
  const nativeId='bd333267-e498-4fe8-a487-25ad9aa8aaaa',listeners={};
  let turn='a',aborts=0,busy=true,selected=null;
  const ctx={hasUI:true,isIdle:()=>!busy,abort(){aborts++;},hasPendingMessages:()=>false,ui:{getEditorText:()=>''},sessionManager:{getBranch:()=>[]}};
  const pi={on(name,fn){(listeners[name]??=[]).push(fn);},sendUserMessage(){}};
  const invoke=installManagedConversation(pi,{identify:()=>nativeId,turnIdentity:()=>turn,executionSelection:()=>selected});
  const emit=name=>listeners[name]?.forEach(fn=>fn({},ctx));
  const call=(action,data={})=>invoke(ctx,action,{nativeId,...data});
  emit('agent_start');
  assert.equal(call('conversation-state').turnId,'a',adapter);
  assert.equal(call('conversation-state').execution,undefined);
  selected={model:'model',provider:'provider',effort:'low'};
  assert.deepEqual(call('conversation-state').execution,{...selected,turnId:'a'});
  assert.equal(call('conversation-interrupt',{turnId:'foreign'}).receipt,'rejected');
  assert.equal((await call('conversation-interrupt',{turnId:'a'})).receipt,'pending');
  assert.equal(call('conversation-interrupt',{turnId:'a'}).receipt,'rejected');
  assert.equal(aborts,1);
  busy=false;emit('agent_end');
  assert.equal(call('conversation-state').ready,true);
  selected=null;turn='b';busy=true;emit('agent_start');
  assert.equal(call('conversation-state').execution,undefined);
  assert.equal(call('conversation-interrupt',{turnId:'a'}).receipt,'rejected');
 }
});

test('every conversation CLI displays its native selection beside the clock and dispatches one turn stop',async()=>{
 for(const adapter of ['pi','omp','codex','claude','gemini','opencode','dsh','agy']){
  const f=await fixture();
  let stops=0;
  const agent={integration:'connected',phase:'working',turn_id:'active',turn_started_at:100,last_state_at:100};
  const native={adapter,key:adapter,state:{ready:false,turnId:'active',execution:{turnId:'active',model:'live-'+adapter,effort:'high'},messages:[]},
   async interrupt(){stops++;return 'pending';}};
  const render=()=>f.render('fixture',true,native,true,agent);
  const nodes=render();
  const route=nodes.findIndex(node=>node.props?.className==='conversation-turn-route');
  assert.ok(route>nodes.findIndex(node=>node.type?.name==='ConversationProgress'),adapter);
  assert.ok(route<nodes.findIndex(node=>node.props?.className==='conversation-composer'),adapter);
  assert.match(nodes[route].children.join(' '),new RegExp('live-'+adapter+'.*high'),adapter);
  const stop=nodes.find(node=>node.props?.['aria-label']==='Stop current response');
  await stop.props.onClick();await stop.props.onClick();
  assert.equal(stops,1,adapter);
  assert.equal(render().find(node=>node.props?.['aria-label']==='Stop current response').props.disabled,true,adapter);
 }
});

test('process conversation sends the older message cursor only to its bound runtime and validates limit metadata',async()=>{
 const {managedConversationReply}=await import('../src/managed-conversation.ts');
 const source=readFileSync(new URL('../src/managed-conversation.ts',import.meta.url),'utf8');
 const code=ts.transpile(source.replace(/^import .*\n/gm,'').replace(/^export /gm,''),{target:ts.ScriptTarget.ES2022});
 const state={nativeId:'native',requestId:null,receipt:'none',ready:true,messages:[{id:'m2',role:'assistant',text:'latest',truncated:true}],beforeCursor:'m2',historyLimited:true};
 assert.equal(managedConversationReply({...state,historyLimited:1},'native',null),null);
 assert.equal(managedConversationReply({...state,messages:[{...state.messages[0],truncated:1}]},'native',null),null);
 for(const adapter of ['claude','opencode','gemini','dsh','pi','omp']){
  const refs=[],requests=[];let index=0,cleanup;
  const useRef=value=>refs[index++]??(refs[index-1]={current:value});
  const hook=new Function('useEffect','useRef','useState','setTimeout','clearTimeout',code+';return useManagedConversation;')(
   effect=>{cleanup??=effect();},useRef,()=>[0,()=>{}],()=>0,()=>{});
  const target={adapter,sessionId:'s',generation:'g',nativeId:'native',desktopGeneration:1,owner:1};
  const past={...state,beforeCursor:undefined,messages:[{id:'m1',role:'user',text:'first'}]};
  const invoke=async(_,args)=>{requests.push(args);
   const cursor=args.request.data.beforeMessageId;
   if(cursor==='old')return {...state,receipt:'rejected',expiredCursor:'old'};
   if(cursor==='transport')throw Error('connection unavailable');
   if(cursor==='other')return {...state,receipt:'rejected',expiredCursor:'stale-reply'};
   return cursor?past:state;
  };
  const render=()=>{index=0;return hook(target,invoke);};render();await tick();
  assert.deepEqual(await render().readEarlier('m2'),past,adapter);
  assert.deepEqual(requests.at(-1).request.data,{nativeId:'native',requestId:null,beforeMessageId:'m2'});
  assert.deepEqual(await render().readEarlier('old'),{expiredCursor:'old'});
  assert.equal(await render().readEarlier('other'),null);
  assert.equal(await render().readEarlier('transport'),null);cleanup();
 }
});
