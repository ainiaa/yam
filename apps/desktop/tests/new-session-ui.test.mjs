import {sessionActionBindings} from './fixtures/session-action-bindings.mjs';
import {englishUiRead} from './fixtures/english-ui-source.mjs';
const readFileSync=(...args)=>englishUiRead(rawReadFileSync,...args);
import './fixtures/i18n-test-init.mjs';
// Author: Jeff.Liu. Exercise real callbacks and JSX without spawning a CLI or contacting a provider.
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync as rawReadFileSync} from 'node:fs';
import ts from 'typescript';
import * as providers from '../src/provider-config.ts';
import {readLastConnection,rememberConnection} from '../src/saved-connections.ts';
import {resolveLaunchDefaults} from '../src/project-config.ts';
import {projectLaunchFields} from '../src/launch-templates.ts';
import {shellStartError} from '../src/shell-launch.ts';
import * as layout from '../src/terminal-layout.ts';
import {cliInstaller} from '../src/cli-setup.ts';
import {launchOpening,nativeConversationArgs,usesNativeConversation} from '../src/managed-conversation.ts';
import * as sessionActions from '../src/session-actions.ts';

const raw=readFileSync(new URL('../src/App.tsx',import.meta.url),'utf8');
const file=ts.createSourceFile('App.tsx',raw,ts.ScriptTarget.Latest,true,ts.ScriptKind.TSX);
function nodes(predicate,root=file){const result=[];function visit(n){if(predicate(n))result.push(n);ts.forEachChild(n,visit);}visit(root);return result;}
function attribute(n,name){return (n.openingElement??n).attributes.properties.find(a=>a.name?.getText(file)===name)?.initializer;}
const launchDialog=nodes(n=>ts.isJsxElement(n)&&n.openingElement.tagName.getText(file)==='dialog'&&attribute(n,'aria-labelledby')?.text==='launch-title')[0];
function advanced(n){for(let p=n.parent;p&&p!==launchDialog;p=p.parent)if(ts.isJsxElement(p)&&p.openingElement.tagName.getText(file)==='details')return p;}
function callback(name,bindings){bindings={cwd:"",...sessionActionBindings(),...bindings};bindings={sessionTerminal:'yam',isMainWindow:true,currentProject:null,session:null,activeProject:'',formAdapter:'codex',formLaunch:{command:null,provider:null},useProjectSettings:false,launchWorktreeAttempt:undefined,launchDirectoryOverride:undefined,launchTerminalProfile:undefined,setCwd(){},setLaunchDirectoryOverride(){},setLaunchTerminalProfile(){},setLaunchWorktreeAttempt(){},...bindings};const fn=nodes(n=>ts.isFunctionDeclaration(n)&&n.name?.text===name)[0];assert.ok(fn,name);return new Function(...Object.keys(bindings),ts.transpile(fn.getText(file),{target:ts.ScriptTarget.ES2022})+`;return ${name};`)(...Object.values(bindings));}
const draft={adapter:'codex',mode:'interactive',extra_args:'--verbose',prompt:'keep message',command:null,provider:null};

test('new sessions offer the official OpenCode v2 and DeepSeek Harness installers',()=>{
 assert.equal(cliInstaller('opencode')?.command,'npm install -g @opencode/cli');
 assert.equal(cliInstaller('dsh')?.command,'npm install -g @deepseek-ai/dsh');
});
function formFixture(initial=draft){
 const state={draft:structuredClone(initial),edits:{},errors:[]};
 const bindings={...providers,formAdapter:initial.adapter,formLaunch:state.draft,setLaunchDraft:fn=>state.draft=typeof fn==='function'?fn(state.draft):fn,setProjectLaunchEdits:fn=>state.edits=fn(state.edits),setError:v=>state.errors.push(v)};
 bindings.editLaunch=callback('editLaunch',bindings);
 return {state,bindings};
}

test('new session keeps directory, CLI and opening outside advanced connection settings',()=>{
 assert.ok(launchDialog);
 const controls=nodes(n=>(ts.isJsxElement(n)||ts.isJsxSelfClosingElement(n))&&(['input','Select','textarea'].includes((n.openingElement??n).tagName.getText(file))||attribute(n,'aria-label')?.text==='Startup program'),launchDialog);
 const primary=controls.filter(n=>!advanced(n)&&attribute(n,'value')?.expression?.getText(file)!=='copyName');
 assert.equal(primary.length,3,'directory, CLI and opening are primary inputs, with a separate routing strategy');
 assert.doesNotMatch(launchDialog.getText(file),/Use YAM conversation view/);
 const opening=primary.find(n=>attribute(n,'aria-label')?.text==='Open session in');
 assert.ok(opening);
 assert.match(opening.getText(file),/value="conversation"/);
 assert.match(opening.getText(file),/value="terminal"/);
 assert.ok(primary.some(n=>attribute(n,'aria-label')?.text==='Startup program'));
 const auth=controls.find(n=>attribute(n,'aria-label')?.text==='ChatGPT authentication');assert.ok(auth&&advanced(auth));
 const strategy=nodes(n=>ts.isJsxSelfClosingElement(n)&&n.tagName.getText(file)==='RoutingPolicyChoice',launchDialog)[0];
 assert.ok(strategy&&strategy.getStart(file)<auth.getStart(file),'route belongs above authentication');
 assert.match(auth.parent.parent.getText(file),/formAdapter\s*===\s*["']omp["']/);
 assert.doesNotMatch(launchDialog.getText(file),/Run mode|Model source|<GitChanges|<LaunchTemplates|Save current fields as application defaults/);
 for(const detail of nodes(n=>ts.isJsxElement(n)&&n.openingElement.tagName.getText(file)==='details',launchDialog))assert.equal(attribute(detail,'open'),undefined);
});

test('the opening chooser changes the process flag only for CLI conversations',async()=>{
 const native=await import('../src/managed-conversation.ts');
 assert.equal(native.launchOpening('opencode','--yam-chat','terminal',false),'conversation');
 assert.equal(native.launchOpening('codex','','iterm2',true),'yam');
 assert.equal(native.launchOpening('codex','','conversation',true),'conversation');
 assert.equal(native.launchOpening('pi','','conversation',false),'conversation');
 assert.equal(native.launchOpening('pi','',null,false),'conversation');
 for(const cli of ['omp','claude','gemini','opencode','dsh','agy'])
  assert.equal(native.launchOpening(cli,'',null,false),'conversation');
 assert.equal(native.launchOpening('codex','',null,true),'conversation');
 assert.equal(native.launchOpening('codex','',null,false),'yam');
 assert.equal(native.launchOpening('opencode','','yam',false),'yam');
 assert.equal(native.launchOpening('opencode','','conversation',false),'conversation');
 assert.equal(native.launchOpening('pi','','yam',false),'yam');
 assert.equal(native.launchOpening('shell','',null,false),'yam');
 assert.equal(native.launchOpening('shell','','conversation',false),'yam');
 const f=formFixture({...draft,adapter:'gemini',extra_args:'--model gemini'}),choices=[];
 const setSessionTerminal=choice=>choices.push(choice);
 callback('changeSessionOpening',{...f.bindings,...native,setSessionTerminal})('conversation');
 assert.equal(f.state.draft.extra_args,'--model gemini --yam-chat');
 f.bindings.formLaunch=f.state.draft;
 callback('changeSessionOpening',{...f.bindings,...native,setSessionTerminal})('terminal');
 assert.equal(f.state.draft.extra_args,'--model gemini');
 assert.deepEqual(choices,['conversation','terminal']);
});

test('new session presents compact icon buttons and keeps the OMP fixed-model control in advanced settings',()=>{
 assert.match(attribute(launchDialog,'className').text,/\blaunch-dialog\b/);
 const icon=nodes(n=>ts.isJsxSelfClosingElement(n)&&n.tagName.getText(file)==='SessionCliIcon',launchDialog)[0];
 assert.ok(icon);
 const model=nodes(n=>ts.isJsxSelfClosingElement(n)&&n.tagName.getText(file)==='NativeModelDefaults',launchDialog)[0];
 assert.ok(model&&advanced(model));
 assert.match(model.parent.getText(file),/!routingChoice.*formAdapter\s*===\s*["']omp["']/);
});

test('only the launch body scrolls and the action footer stays outside it',()=>{
 const byClass=(n,name)=>attribute(n,'className')?.text?.split(' ').includes(name);
 const tag=(n,name)=>ts.isJsxElement(n)&&n.openingElement.tagName.getText(file)===name;
 const [body]=nodes(n=>tag(n,'div')&&byClass(n,'launch-dialog-body'),launchDialog);
 assert.ok(body,'give the launch form a dedicated scroll body');
 const nested=nodes(n=>tag(n,'div')&&byClass(n,'dialog-fields'),body);
 assert.deepEqual(nested,[body]);
 const [footer]=nodes(n=>tag(n,'footer')&&byClass(n,'dialog-actions'),launchDialog);
 assert.equal(footer.parent,body.parent);
 const [route]=nodes(n=>tag(n,'div')&&byClass(n,'launch-routing'),body);
 assert.ok(route&&!byClass(route,'dialog-fields'));
 const css=rawReadFileSync(new URL('../src/App.css',import.meta.url),'utf8');
 assert.match(css,/\.launch-dialog-body\s*\{[^}]*flex:\s*1[^}]*overflow-y:\s*auto/);
 assert.doesNotMatch(css,/\.launch-dialog \.launch-routing\s*\{[^}]*overflow(?:-y)?:\s*(?:auto|scroll)/);
});

test('advanced options uses the launch disclosure style and offers only compatible saved connections',()=>{
 const select=nodes(n=>ts.isJsxElement(n)&&n.openingElement.tagName.getText(file)==='Select'&&attribute(n,'aria-label')?.text==='Saved connections',launchDialog)[0];
 assert.ok(select&&advanced(select));
 assert.match(select.parent.parent.getText(file),/compatibleSavedConnections\.length\s*>\s*0\s*&&/);
 assert.match(select.getText(file),/compatibleSavedConnections\.map/);
 const connections=nodes(n=>ts.isVariableDeclaration(n)&&n.name.getText(file)==='compatibleSavedConnections')[0];
 const available=new Function('launchTemplateCollection','formAdapter','supportsProvider','isProviderConfig',`return ${connections.initializer.getText(file)};`);
 const templates=[{id:'connection',adapter:'codex',provider:providers.providerPreset('magpie').provider},{id:'template',provider:null}];
 assert.deepEqual(available({templates},'shell',providers.supportsProvider,providers.isProviderConfig),[]);
 assert.deepEqual(available({templates:[]},'codex',providers.supportsProvider,providers.isProviderConfig),[]);
 assert.deepEqual(available({templates},'codex',providers.supportsProvider,providers.isProviderConfig),[templates[0]]);
 const css=rawReadFileSync(new URL('../src/App.css',import.meta.url),'utf8');
 assert.match(css,/\.launch-dialog :is\(\.launch-preflight,\.advanced-options\) > summary\s*\{[^}]*color:\s*var\(--text\)/);
});

test('workspace choices share the directory heading and runner labels are left aligned',()=>{
 const heading=nodes(n=>ts.isJsxElement(n)&&attribute(n,'className')?.text?.includes('launch-directory-heading'),launchDialog)[0];
 assert.ok(heading);
 assert.match(heading.getText(file),/htmlFor="launch-directory"[\s\S]*aria-label="Workspace"[\s\S]*Browse…/);
 const css=rawReadFileSync(new URL('../src/App.css',import.meta.url),'utf8');
 assert.match(css,/\.launch-dialog \.startup-programs button\s*\{[^}]*justify-content:\s*flex-start/);
 assert.doesNotMatch(css,/\.launch-dialog \.startup-programs[^{}]*\{[^}]*text-overflow:\s*ellipsis/);
});

test('manual launch offers one direct model control with source groups and keeps the selected model',async()=>{
 const routing=await import('../src/routing-policies.ts'),native=await import('../src/pi-routing.ts');
 const source=ts.createSourceFile('PiRouting.tsx',rawReadFileSync(new URL('../src/PiRouting.tsx',import.meta.url),'utf8'),ts.ScriptTarget.Latest,true,ts.ScriptKind.TSX);
 const declaration=source.statements.find(n=>ts.isFunctionDeclaration(n)&&n.name?.text==='NativeModelDefaults');
 const models=[{key:'yam-codex/one',name:'One'},{key:'yam-codex/two',name:'Two'}];
 const modelOptions=models=>models.map(model=>({type:'option',props:{value:model.key},children:[model.name]}));
 const bindings={React:{createElement:(type,props,...children)=>({type,props,children})},...routing,...native,t:s=>s,
  Select:'select',RoutingModelPicker:'connection-then-model',routingModelOptions:modelOptions,useEffect(){},useState(value){return [Array.isArray(value)?models:value,()=>{}];}};
 const code=ts.transpileModule(declaration.getText(source).replace(/^export /,''),{compilerOptions:{target:ts.ScriptTarget.ES2022,jsx:ts.JsxEmit.React}}).outputText;
 const render=new Function(...Object.keys(bindings),code+';return NativeModelDefaults;')(...Object.values(bindings));
 const all=node=>node&&typeof node==='object'?[node,...(node.children??[]).flat(Infinity).flatMap(all)]:[];
 const changed=[];
 const settings={adapter:'codex',args:'--model saved',cwd:'/tmp',onChange:args=>changed.push(args),invoke(){assert.fail('no real catalog request');}};
 const rendered=all(render(settings));
 assert.ok(!rendered.some(node=>node.type==='connection-then-model'));
 const model=rendered.find(node=>node.type==='select'&&node.props['aria-label']==='Default model');
 assert.ok(model);
 assert.deepEqual(all(model).filter(node=>node.type==='option').map(node=>node.props.value),['','yam-codex/saved','yam-codex/one','yam-codex/two']);
 model.props.onChange({target:{value:'yam-codex/two'}});
 assert.equal(native.parseNativeModelDefaults('codex',changed[0]).model,'two');
 assert.ok(!all(render({...settings,modelLocked:true})).some(node=>node.props?.['aria-label']==='Default model'));
});

test('changing OMP routing restores a launchable argument set and auth preserves the selected route',async()=>{
 const {buildNativeModelArgs}=await import('../src/pi-routing.ts'),{ompRoutingLaunch,ompLocalRoutingChoice}=await import('../src/routing-policies.ts');
 const manual={...draft,adapter:'omp',extra_args:'--no-lsp --model yam-chatgpt/gpt-6-luna --thinking high'};
 const f=formFixture(manual),choices=[];
 const setRoutingPolicySelection=choice=>choices.push(choice);
 callback('changeRoutingPolicy',{...f.bindings,buildNativeModelArgs,setRoutingPolicySelection})(ompLocalRoutingChoice);
 assert.equal(f.state.draft.extra_args,manual.extra_args,'choosing routing preserves the manual selection for switching back');
 const ompRoute=ompRoutingLaunch(ompLocalRoutingChoice,[],'yam');
 callback('changeOmpAuth',{...f.bindings,setRoutingPolicySelection,routingChoice:ompLocalRoutingChoice,ompRoute})('pi');
 assert.deepEqual(f.state.draft.omp,{policy:'{}',auth:'pi'});
 assert.deepEqual(choices,[ompLocalRoutingChoice,ompLocalRoutingChoice]);
 assert.deepEqual(f.state.errors,[]);
});

test('switching between supported process CLIs keeps the chosen YAM conversation view',async()=>{
 const native=await import('../src/managed-conversation.ts');
 const f=formFixture({...draft,adapter:'gemini',extra_args:'--yam-chat --model gemini-model'});
 callback('changeAdapter',{...f.bindings,...native,openingChoice:'conversation'})('opencode');
 assert.equal(f.state.draft.adapter,'opencode');
 assert.equal(f.state.draft.extra_args,'--yam-chat','only the opening choice carries across different CLI arguments');
});

test('OMP route picker renders both modes even with no saved strategies',async()=>{
 const React=(await import('react')).default,{renderToStaticMarkup}=await import('react-dom/server');
 const routing=await import('../src/routing-policies.ts'),{portablePiRoutingPolicy}=await import('../src/pi-routing.ts');
 const source=ts.createSourceFile('PiRouting.tsx',readFileSync(new URL('../src/PiRouting.tsx',import.meta.url),'utf8'),ts.ScriptTarget.Latest,true,ts.ScriptKind.TSX);
 const declaration=source.statements.find(n=>ts.isFunctionDeclaration(n)&&n.name?.text==='RoutingPolicyChoice');
 const bindings={React,...routing,portablePiRoutingPolicy,t:s=>s,Select:({value,onChange,children,...props})=>React.createElement('select',{...props,defaultValue:value,onChange},children)};
 const code=ts.transpileModule(declaration.getText(source).replace(/^export /,''),{compilerOptions:{target:ts.ScriptTarget.ES2022,jsx:ts.JsxEmit.React}}).outputText;
 const render=new Function(...Object.keys(bindings),code+';return RoutingPolicyChoice;')(...Object.values(bindings));
 const markup=renderToStaticMarkup(render({adapter:'omp',policies:[],choice:routing.ompLocalRoutingChoice,launchPolicy:false,issue:null,onChange(){},onManage(){}}));
 assert.match(markup,/<option value="">Direct \(no automatic routing\)<\/option>/);
 assert.match(markup,/<option value="@omp-local" selected="">Local gateway routing \(Magpie\)<\/option>/);
 assert.doesNotMatch(markup,/Saved strategy unavailable/);
});

test('an incompatible route stops launch before creating a session',async()=>{
 const errors=[];
 const start=callback('startNewSession',{routingIssue:'Selected strategy is incompatible',setError:error=>errors.push(error),startSession(){assert.fail('incompatible route must not start a CLI');}});
 await start();
 assert.deepEqual(errors,['Selected strategy is incompatible']);
});

test('selecting the current launch policy stores its snapshot instead of reverting to automatic defaults',async()=>{
 const routing=await import('../src/routing-policies.ts');
 const selections=[],snapshots=[];
 callback('changeRoutingPolicy',{...routing,formAdapter:'omp',formLaunch:{...draft,extra_args:'',omp:{policy:'{}',auth:'pi'}},
  setRoutingPolicySelection:value=>selections.push(value),setLaunchPolicySnapshot:value=>snapshots.push(value)})(routing.launchRoutingPolicy);
 assert.deepEqual(selections,[routing.launchRoutingPolicy]);
 assert.deepEqual(snapshots,[{adapter:'omp',route:{policy:'{}',auth:'pi'}}]);
});

test('connection choice remains available in the advanced section',()=>{
 const select=nodes(n=>ts.isJsxElement(n)&&n.openingElement.tagName.getText(file)==='Select'&&attribute(n,'aria-label')?.text==='Model connection',launchDialog)[0];
 assert.ok(select);assert.ok(advanced(select));
 const options=nodes(n=>ts.isJsxElement(n)&&n.openingElement.tagName.getText(file)==='option',select);
 assert.deepEqual(options.map(n=>attribute(n,'value')?.text),['inherited','isolated']);
 assert.match(select.getText(file),/Use existing CLI configuration/);
});

test('connection toggles and presets preserve runner, arguments and message',()=>{
 const f=formFixture(),change=callback('changeProvider',f.bindings);
 change('isolated');assert.equal(f.state.draft.adapter,'codex');assert.equal(f.state.draft.extra_args,'--verbose');assert.equal(f.state.draft.prompt,'keep message');assert.equal(f.state.draft.provider.id,'custom');
 assert.deepEqual(Object.keys(f.state.edits),['provider']);
 change('inherited');assert.equal(f.state.draft.provider,null);assert.equal(f.state.draft.extra_args,'--verbose');
});

test('CLI changes preserve unrelated fields and replace an incompatible connection visibly',()=>{
 const f=formFixture({...draft,provider:providers.providerPreset('claude-api').provider,adapter:'claude'});
 const notices=[];
 callback('changeAdapter',{...f.bindings,setLaunchConnectionNotice:notice=>notices.push(notice)})('codex');
 assert.equal(f.state.draft.adapter,'codex');assert.equal(f.state.draft.extra_args,'--verbose');assert.equal(f.state.draft.provider,null);
 assert.ok(notices.at(-1));assert.deepEqual(f.state.errors,[]);
 const native=formFixture();callback('changeAdapter',native.bindings)('gemini');assert.equal(native.state.draft.adapter,'gemini');assert.equal(native.state.draft.prompt,'keep message');
});

test('fresh drafts set their own opening and model lookup waits for directory editing to finish',()=>{
 const creator=nodes(n=>ts.isFunctionDeclaration(n)&&n.name?.text==='newSession')[0].getText(file);
 assert.match(creator,/setSessionTerminal\(null\)/);
 const path=nodes(n=>ts.isJsxSelfClosingElement(n)&&attribute(n,'id')?.text==='launch-directory',launchDialog)[0];
 assert.match(attribute(path,'onChange').expression.getText(file),/setLaunchCatalogDirectory\(previous=>previous\?\?cwd\)/);
 assert.match(attribute(path,'onBlur').expression.getText(file),/setLaunchCatalogDirectory\(null\)/);
 const models=nodes(n=>ts.isJsxSelfClosingElement(n)&&n.tagName.getText(file)==='NativeModelDefaults',launchDialog)[0];
 assert.equal(attribute(models,'cwd').expression.getText(file),'launchCatalogDirectory??cwd');
});

test('ordinary form forces interactive mode even with trusted task defaults',()=>{
 const declaration=nodes(n=>ts.isVariableDeclaration(n)&&n.name.getText(file)==='formLaunch')[0];
 const bindings={resolveLaunchDefaults,useProjectSettings:true,projectPreview:{trusted:true},globalLaunchDefaults:{...draft,mode:'task'},projectDefaults:{mode:'task'},projectLaunchEdits:{},launchDraft:draft};
 const result=new Function(...Object.keys(bindings),ts.transpile('return ('+declaration.initializer.getText(file)+');',{target:ts.ScriptTarget.ES2022}))(...Object.values(bindings));
 assert.equal(result.mode,'interactive');
});

test('task templates are retained but cannot be silently applied to ordinary new sessions',()=>{
 const f=formFixture();f.bindings.launchSettingsDialog={current:null};f.bindings.launchDialog={current:null};
 const template={...draft,id:'stored',name:'Automation',mode:'task'},before=structuredClone(template);
 callback('applyLaunchTemplate',f.bindings)(template);
 assert.deepEqual(template,before);assert.deepEqual(f.state.draft,draft);assert.match(f.state.errors.join(' '),/task|automation/i);
});

function startFixture(project=false,extra={}){
 const calls=[],errors=[];
 const bindings={...providers,...layout,isMainWindow:true,desktopWindow:{restore_blocked:false},cancelLayoutRestore(){},starting:false,creatingSession:{current:false},terminalLayoutRef:{current:layout.createTerminalLayout()},terminalViews:{current:{canOpen:true,reserveAdmission:()=>true,releaseAdmission(){}}},useProjectSettings:project,projectConfigBusy:false,projectPreview:{trusted:true,root:'/project'},projectTemplate:'',projectLaunchEdits:{},adapters:[{id:'codex',label:'Codex',available:true}],selectedAdapter:'codex',providerConfig:null,command:'',cwd:'/project',prompt:'',adapterArgs:'',launchMode:'task',formLaunch:draft,projectToolsDialog:{current:null},launchDialog:{current:null},localStorage:{setItem(){}},setError:v=>{if(v)errors.push(v);},setStarting(){},setActiveProject(){},setCollapsedProjects(){},setSessionTitles(){},setSshOpen(){},openHistory:async()=>{},refreshHistory:async()=>{},invoke:async(name,args)=>{calls.push({name,args});return {session_id:'s',cwd:'/project',command:null,status:'running',launch:args.launch};},...extra};
 return {calls,errors,start:callback('startSession',bindings)};
}

test('ordinary submit sends interactive mode while explicit historical task replay preserves task mode',async()=>{
 const f=startFixture();await f.start();assert.deepEqual(f.errors,[]);assert.equal(f.calls[0].args.launch.mode,'interactive');
 const replay={adapter:'codex',mode:'task',extra_args:'',prompt:'original task'};await f.start({cwd:'/project',command:'',launch:replay});assert.deepEqual(f.calls[1].args.launch,replay);
});

test('direct and trusted ACP launches keep the initial text out of CLI arguments',async()=>{
 for(const adapter of ['opencode','dsh'])for(const project of [false,true]){
  const f=startFixture(project,{selectedAdapter:adapter,adapterArgs:"'--yam-chat'",prompt:'Type in the composer',usesNativeConversation});
  await f.start();
  const {launch,projectConfig}=f.calls[0].args;
  assert.equal((project?projectConfig.overrides:launch).prompt,null);
 }
});

test('trusted project submit overrides only mode without flattening or bypassing project trust',async()=>{
 const f=startFixture(true);await f.start();assert.deepEqual(f.errors,[]);assert.equal(f.calls[0].args.projectConfig.overrides.mode,'interactive');assert.equal(f.calls[0].args.launch,null);assert.equal(f.calls[0].args.projectConfig.root,'/project');
});

test('new session does not persist draft changes or inherit one-shot task prompt and command',()=>{
 const state={writes:[],draft:null,edits:null};
 const bindings={cancelLayoutRestore(){},setCwd(){},cancelProjectPreview(){},setProjectLaunchEdits:v=>state.edits=v,setLaunchDraft:v=>state.draft=v,globalLaunchDefaults:{...draft,mode:'task',prompt:'old task',command:'old command'},adapters:[{id:'codex',available:true}],readPreference:(key,fallback)=>fallback,localStorage:{setItem:(...args)=>state.writes.push(args)},setError(){},launchDialog:{current:{showModal(){},querySelectorAll(){return [];}}}};
 callback('newSession',bindings)('/project');assert.equal(state.draft.mode,'interactive');assert.equal(state.draft.prompt,null);assert.equal(state.draft.command,null);assert.deepEqual(state.writes,[]);
});
test('successful connection is restored when opening another session or selecting Codex',async()=>{
 const data=new Map(),storage={getItem:key=>data.get(key)??null,setItem:(key,value)=>data.set(key,value)};
 const provider={id:'custom',model:'group/model',base_url:'http://127.0.0.1:3425',api_key_env:'GATEWAY_KEY'};
 const action=callback('startNewSession',{formLaunch:{...draft,provider},localStorage:storage,rememberConnection,startSession:async()=>({launch:{adapter:'codex',provider}}),setError:assert.fail});
 await action();assert.deepEqual(readLastConnection(storage,'codex',null),provider);
 let next;callback('newSession',{globalLaunchDefaults:draft,adapters:[{id:'codex',available:true}],readPreference:()=> 'codex',readLastConnection,localStorage:storage,supportsProvider:providers.supportsProvider,cancelLayoutRestore(){},cancelProjectPreview(){},setProjectLaunchEdits(){},setLaunchDraft:v=>next=v,setError(){},launchDialog:{current:null}})('/repo');
 assert.deepEqual(next.provider,provider);
 const f=formFixture({...draft,adapter:'shell',provider:null});callback('changeAdapter',{...f.bindings,localStorage:storage,readLastConnection})('codex');assert.deepEqual(f.state.draft.provider,provider);
});
test('failed, routed, copied and project starts do not replace the remembered direct connection',async()=>{
 const provider=providers.providerPreset('custom').provider;
 for(const scenario of [{result:undefined},{route:{}},{project:true},{copy:true}]){
  const writes=[],action=callback('startNewSession',{formLaunch:{...draft,extra_args:'',provider:scenario.route?null:provider},useProjectSettings:!!scenario.project,sessionCopy:scenario.copy?{settings:{}}:null,localStorage:{setItem:(...args)=>writes.push(args)},rememberConnection,startSession:async()=>scenario.result===undefined&&'result' in scenario?undefined:{launch:{adapter:'codex',provider:scenario.route?null:provider}},setError:assert.fail,shellWindows:false});
  if(scenario.route){await action(undefined,{name:'Auto',config:'{}'});}else await action();
  assert.equal(writes.some(([key])=>key.startsWith('yam.lastConnection.')),false);
 }
});
test('explicitly saving application defaults replaces an older remembered connection',async()=>{
 const data=new Map(),localStorage={getItem:key=>data.get(key)??null,setItem:(key,value)=>data.set(key,value)};
 rememberConnection(localStorage,'codex',providers.providerPreset('custom').provider);
 await callback('saveLaunchDefaults',{formLaunch:{...draft,provider:null},projectLaunchFields,rememberConnection,localStorage,invoke:async()=>{},setGlobalLaunchDefaults(){},setLaunchDefaultsNotice(){}})();
 assert.equal(readLastConnection(localStorage,'codex',null),null);
});

test('saving default AGY settings and opening a fresh dialog preserves conversation and connection',async()=>{
 const {launchForModel}=await import('../src/model-launch.ts');
 const values=new Map(),localStorage={getItem:key=>values.get(key)??null,setItem:(key,value)=>values.set(key,value)};
 for(const selection of [launchForModel('agy/fixture-model',[]),{adapter:'agy',extra_args:'',provider:providers.providerPreset('agy-gemini-api','agy').provider}])for(const opening of ['conversation','yam']){
  let defaults,next,requested;
  const formLaunch={...draft,...selection,extra_args:nativeConversationArgs(selection.extra_args,opening==='conversation')};
  await callback('saveLaunchDefaults',{formLaunch,sessionTerminal:opening,projectLaunchFields,localStorage,invoke:async(_command,args)=>assert.equal(args.defaults.extra_args,formLaunch.extra_args),setGlobalLaunchDefaults:value=>defaults=value,setLaunchDefaultsNotice(){}})();
  const fresh=callback('newSession',{globalLaunchDefaults:defaults,adapters:[{id:'agy',available:true}],readPreference:(key,fallback)=>JSON.parse(localStorage.getItem(key)??JSON.stringify(fallback)),supportsProvider:providers.supportsProvider,localStorage,cancelLayoutRestore(){},cancelProjectPreview(){},setProjectLaunchEdits(){},setLaunchDraft:value=>next=value,setSessionTerminal:value=>requested=value,setError:reason=>{if(reason)assert.fail(reason);},launchDialog:{current:null}});
  fresh('/fixture');
  assert.equal(next.adapter,'agy');
  assert.deepEqual(next.provider,selection.provider);
  assert.equal(nativeConversationArgs(next.extra_args,false),selection.extra_args);
  assert.equal(launchOpening(next.adapter,next.extra_args,requested,false),opening);
 }
});

test('editing trusted fields keeps the effective draft rather than reviving hidden manual values',()=>{
 const effective={...draft,adapter:'claude',provider:providers.providerPreset('claude-api').provider};
 let manual={...draft,provider:null},edits={};
 callback('editLaunch',{formLaunch:effective,setLaunchDraft:fn=>manual=fn(manual),setProjectLaunchEdits:fn=>edits=fn(edits)})({prompt:'new message'});
 assert.equal(manual.adapter,'claude');assert.deepEqual(manual.provider,effective.provider);assert.equal(manual.prompt,'new message');assert.deepEqual(edits,{prompt:'new message'});
});

test('remembered CLI is saved only after success, and storage failure does not retry the launch',async()=>{
 for(const result of [undefined,{launch:{adapter:'claude'}}]){
  const calls=[],errors=[];
  const action=callback('startNewSession',{startSession:async()=>{calls.push('start');return result;},localStorage:{setItem:(key,value)=>calls.push([key,JSON.parse(value)])},setError:v=>errors.push(v)});
  await action();assert.deepEqual(errors,[]);assert.deepEqual(calls,result?['start',['yam.lastSessionCli','claude'],['yam.lastConnection.claude',null]]:['start']);
 }
 let starts=0;const errors=[];
 await callback('startNewSession',{startSession:async()=>{starts++;return {launch:{adapter:'codex'}};},localStorage:{setItem(){throw Error('quota');}},setError:v=>errors.push(v)})();
 assert.equal(starts,1);assert.match(errors.join(' '),/Session started/);
});

test('project management binds both Git and worktree controls to its own selected project',()=>{
 const tools=nodes(n=>ts.isJsxElement(n)&&n.openingElement.tagName.getText(file)==='ProjectWorkspace')[0];
 assert.ok(tools);
 for(const [tag,property] of [['GitChanges','path'],['WorktreeControls','root']]){
  const control=nodes(n=>ts.isJsxSelfClosingElement(n)&&n.tagName.getText(file)===tag,tools)[0];assert.ok(control);assert.equal(attribute(control,property).expression.getText(file),'projectToolsPath');
 }
});

test('a created task survives a GUI attachment error and external opening receives the same session ID',async()=>{
 const f=startFixture(false,{openHistory:async()=>{throw Error('PRIVATE_VIEW_ERROR');}});
 const external=[],released=[];
 const action=callback('startNewSession',{launchWorktreeAttempt:'reserved-attempt',sessionTerminal:'iterm2',startSession:f.start,invoke:async(name,args)=>external.push([name,args]),setLaunchWorktreeAttempt:value=>released.push(value),localStorage:{setItem(){}},setError:value=>f.errors.push(value)});
 await action();assert.equal(f.calls.filter(c=>c.name==='create_session').length,1);
 assert.deepEqual(external,[['open_external_terminal',{sessionId:'s',terminal:'iterm2'}]]);assert.deepEqual(released,[undefined]);
 assert.match(f.errors.join(' '),/created.*existing session/i);assert.doesNotMatch(f.errors.join(' '),/PRIVATE_VIEW_ERROR/);
});
test('reselecting a running session restores its saved conversation and respects an explicit terminal choice',()=>{
 const id='s-9-1',summary={session_id:id,launch:{adapter:'pi',mode:'interactive',extra_args:''}};
 const storage=new Map(),localStorage={getItem:key=>storage.get(key)??null,setItem:(key,value)=>storage.set(key,value)};
 sessionActions.saveSessionLaunchSettings(localStorage,id,{terminal:'yam',view:'conversation'});
 const calls=[],refs={sessionId:{current:null},terminalViews:{current:{get:()=>({record:{summary,status:'running'},status:'running'})}},terminalLayoutRef:{current:{panes:[id],focused:0}},layoutRestore:{current:{}},zoomedPaneIdRef:{current:null},selectionVersion:{current:0},previousSession:{},terminal:{},fitAddon:{},outputCursor:{},selectedRecord:{},taskMonitor:{current:null},conversationOpenRef:{current:false}};
 const focus=callback('focusTerminalPane',{...refs,localStorage,...sessionActions,setSession(){},setSelectedAgent(){},setSessionStatus(){},setTerminalNotice(){},setActiveProject(){},refreshSelectedAgent(){},syncNotificationContext(){},showConversation:open=>{calls.push(open);refs.conversationOpenRef.current=open;}});
 focus(0,false,true);
 assert.deepEqual(calls,[true]);
 sessionActions.saveSessionLaunchSettings(localStorage,id,{terminal:'yam',view:'terminal'});
 refs.sessionId.current=null;
 focus(0,false,true);
 assert.deepEqual(calls,[true,false]);
});
test('concurrent native CLI starts admit one create request before its result is known',async()=>{
 let finish;const requests=[];const f=startFixture(false,{invoke:(name,args)=>{requests.push([name,args]);return new Promise(resolve=>finish=resolve);}});
 const first=f.start();const second=await f.start();assert.equal(second,undefined);assert.equal(requests.length,1);
 finish({session_id:'s',cwd:'/project',command:null,status:'running',launch:{adapter:'codex',mode:'interactive'}});
 assert.equal((await first).session_id,'s');assert.equal(requests.length,1);
});

test('startup buttons allow missing CLI setup and retain provider compatibility in both windows',()=>{
 const group=nodes(n=>ts.isJsxElement(n)&&attribute(n,'aria-label')?.text==='Startup program',launchDialog)[0];
 const button=nodes(n=>ts.isJsxElement(n)&&n.openingElement.tagName.getText(file)==='button',group)[0];assert.ok(button);
 const evaluate=(name,bindings)=>new Function(...Object.keys(bindings),ts.transpile('return ('+attribute(button,name).expression.getText(file)+');',{target:ts.ScriptTarget.ES2022}))(...Object.values(bindings));
 for(const [id,available,main,provider,disabled] of [
  ['shell',false,true,null,false],['shell',false,false,null,false],['codex',true,true,null,false],['codex',false,true,null,false],['codex',false,false,null,false],['codex',true,false,null,false],
  ['codex',true,true,providers.providerPreset('claude-api').provider,false],['claude',true,true,providers.providerPreset('claude-api').provider,false],
 ]){
  const calls=[],bindings={starting:false,adapterInstalling:false,adapter:{id,available},isMainWindow:main,formAdapter:id,formLaunch:{provider},supportsProvider:providers.supportsProvider,changeAdapter:v=>calls.push(v)};
  assert.equal(evaluate('disabled',bindings),disabled,`${id}/${available}/${main}/${provider?.id}`);
  assert.equal(evaluate('aria-pressed',bindings),true);evaluate('onClick',bindings)();assert.deepEqual(calls,[id]);
 }
});


test('auxiliary window starts an available CLI with the same isolated provider payload exactly once',async()=>{
 const provider=providers.providerPreset('custom').provider;const redirected=[];
 const f=startFixture(false,{isMainWindow:false,providerConfig:provider,openMainSettings:()=>redirected.push(true)});
 await f.start();assert.deepEqual(redirected,[]);assert.deepEqual(f.errors,[]);assert.equal(f.calls.length,1);assert.equal(f.calls[0].name,'create_session');assert.deepEqual(f.calls[0].args.launch.provider,provider);assert.equal(f.calls[0].args.launch.adapter,'codex');
});
test('auxiliary CLI startup error does not retry or redirect',async()=>{
 const redirected=[],f=startFixture(false,{isMainWindow:false,openMainSettings:()=>redirected.push(true),invoke:async()=>{throw Error('terminal_start_outcome_unknown');}});
 await f.start();assert.deepEqual(redirected,[]);assert.match(f.errors.join(' '),/outcome unknown/i);
});

test('a missing project directory reopens the form and starts once in the corrected directory',async()=>{
 const stale='/deleted-project',requests=[],opened=[];
 const focus={},dialog={open:true,contains:()=>true,close(){this.open=false;},showModal(){this.open=true;}};
 const f=startFixture(false,{
  launchDialog:{current:dialog},document:{activeElement:focus,body:{},querySelector:()=>null},shellStartError,
  invoke:async(name,args)=>{
   requests.push([name,args.cwd]);
   if(args.cwd===stale)throw 'worktree_invalid_target';
   return {session_id:'s',cwd:args.cwd,command:null,status:'running',launch:args.launch};
  },
  openHistory:async record=>{opened.push(record.summary.cwd);},
 });
 assert.equal(await f.start({cwd:stale,command:'',launch:null,shell:{program:null,login:true}}),undefined);
 assert.equal(dialog.open,true);
 assert.match(f.errors.at(-1),/project directory.*choose an existing directory/i);
 assert.deepEqual(opened,[]);
 assert.deepEqual(requests,[['create_session',stale]]);
 await f.start({cwd:'/project',command:'',launch:null});
 assert.equal(dialog.open,false);
 assert.deepEqual(opened,['/project']);
 assert.deepEqual(requests,[['create_session',stale],['create_session','/project']]);
});

test('explicit custom commands remain visible and editable in either window, including copied sessions',()=>{
 const input=nodes(n=>ts.isJsxSelfClosingElement(n)&&n.tagName.getText(file)==='input'&&attribute(n,'aria-label')?.text==='Custom command')[0];assert.ok(input);
 let expression=input.parent;while(expression&&!ts.isJsxExpression(expression))expression=expression.parent;assert.ok(expression?.expression);
 const js=ts.transpile('return ('+expression.expression.getText(file)+');',{target:ts.ScriptTarget.ES2022,jsx:ts.JsxEmit.React});
 for(const isMainWindow of [true,false])for(const formAdapter of ['shell','custom']){
  const element=new Function('React','t','formAdapter','isMainWindow','formLaunch','editLaunch',js)({createElement:(type,props,...children)=>({type,props,children})},s=>s,formAdapter,isMainWindow,{command:'printf reviewed'},()=>{});assert.ok(element,'the command cannot become a hidden launch argument');
 }
});

async function launchSummaryFixture(){
 const React=(await import('react')).default,{renderToStaticMarkup}=await import('react-dom/server');
 const {parseNativeModelDefaults,piSubscriptionOnly}=await import('../src/pi-routing.ts'),{codexRoutingConfig}=await import('../src/routing-policies.ts');
 const source=ts.createSourceFile('PiRouting.tsx',readFileSync(new URL('../src/PiRouting.tsx',import.meta.url),'utf8'),ts.ScriptTarget.Latest,true,ts.ScriptKind.TSX);
 const declaration=source.statements.find(n=>ts.isFunctionDeclaration(n)&&n.name?.text==='LaunchConfigurationSummary');assert.ok(declaration,'effective launch summary');
 const bindings={React,parseNativeModelDefaults,piSubscriptionOnly,codexRoutingConfig,...providers,t:(s,v={})=>s.replace(/{{(.*?)}}/g,(_,k)=>v[k]??'')};
 const component=new Function(...Object.keys(bindings),ts.transpileModule(declaration.getText(source).replace(/^export /,''),{compilerOptions:{target:ts.ScriptTarget.ES2022,jsx:ts.JsxEmit.React}}).outputText+';return LaunchConfigurationSummary;')(...Object.values(bindings));
 return props=>renderToStaticMarkup(component(props));
}
test('launch explanation uses resolved routing or fixed model without leaking private connection fields',async()=>{
 const render=await launchSummaryFixture(),launch={adapter:'codex',extra_args:'--model deepseek -c model_reasoning_effort="high"'},label='Codex';
 assert.match(render({launch,label}),/Codex executes.*Fixed model: deepseek.*high.*Inherited CLI configuration/);
 const provider={id:'custom',model:'deepseek-v4',base_url:'http://127.0.0.1:3425/v1',api_key_env:'PRIVATE_API_KEY'};
 const fixed=render({launch:{...launch,extra_args:launch.extra_args.split(" ").slice(2).join(" "),provider},label});assert.match(fixed,/Fixed model: deepseek-v4.*Local gateway/);assert.doesNotMatch(fixed,/PRIVATE_API_KEY|127.0.0.1/);
 const routingConfig=JSON.stringify({connections:{native:{native:true,billing:'subscription',home:'/private/me'},local:{gateway:true,billing:'paid',baseUrl:'http://127.0.0.1:3425'},unused:{billing:'paid',apiKeyEnv:'SECRET'}},classifiers:['native/a'],executionGroups:[{small:'local/deepseek',strong:'native/sol'}]});
 const routed=render({launch,label,routingName:'Daily development',routingConfig});assert.match(routed,/Automatic routing · Daily development.*Routing channels: ChatGPT subscription.*Local gateway/);assert.doesNotMatch(routed,/Fixed model:|private|SECRET|API connection/);
 assert.match(render({launch:{adapter:'pi',extra_args:'--yam-billing subscription'},label:'Pi',routingName:'Pi policy'}),/Pi executes.*Automatic routing · Pi policy.*Subscription only/);
 assert.match(render({launch:{adapter:'pi',extra_args:''},label:'Pi'}),/Pi executes.*Use CLI defaults/);
 assert.match(render({launch:{adapter:'gemini',extra_args:''},label:'Gemini'}),/Gemini executes.*Inherited CLI configuration/);
 assert.doesNotMatch(render({launch:{adapter:'shell',extra_args:''},label:'Terminal'}),/Fixed model|Automatic routing|CLI configuration/);
});
test('launch explanation marks malformed or unresolved configuration without inventing an effective model',async()=>{
 const render=await launchSummaryFixture(),launch={adapter:'codex',extra_args:'--model "unterminated'};
 assert.match(render({launch,label:'Codex'}),/Launch configuration needs attention/);
 assert.match(render({launch:{...launch,extra_args:''},label:'Codex',routingName:'Missing policy',invalid:true}),/Launch configuration needs attention/);
 assert.match(render({launch:{...launch,extra_args:''},label:'Codex',routingName:'Bad policy',routingConfig:'{'}),/Launch configuration needs attention/);
});
test('new-session explanation is bound to final launch values rather than saved drafts',()=>{
 const summary=nodes(n=>ts.isJsxSelfClosingElement(n)&&n.tagName.getText(file)==='LaunchConfigurationSummary',launchDialog)[0];assert.ok(summary);
 assert.match(attribute(summary,'launch').expression.getText(file),/formLaunch.*extra_args:piLaunchArgs\?\?formLaunch.extra_args/);
 assert.match(attribute(summary,'routingName').expression.getText(file),/routingChoice/);
 assert.match(attribute(summary,'routingConfig').expression.getText(file),/codexRoute/);
 assert.match(attribute(summary,'invalid').expression.getText(file),/routingIssue/);
});

// Preferred CLI remains explicit even when another CLI is available.
for(const preferred of ['codex','claude'])test(`unavailable preferred ${preferred} is preserved without starting or installing`,()=>{
 let next;const calls=[];const adapters=[{id:'codex',available:preferred!=='codex'},{id:'claude',available:preferred!=='claude'},{id:'shell',available:true}];
 callback('newSession',{globalLaunchDefaults:{...draft,adapter:preferred},adapters,readPreference:(key,fallback,valid)=>valid(preferred)?preferred:fallback,readLastConnection:()=>null,supportsProvider:()=>false,localStorage:{},cancelLayoutRestore(){},cancelProjectPreview(){},setProjectLaunchEdits(){},setLaunchDraft:v=>next=v,setError(){},invoke:(...v)=>calls.push(v),launchDialog:{current:null}})('/project');
 assert.equal(next.adapter,preferred);assert.deepEqual(calls,[]);
});

test('model launch uses connection identity, retains explicit API routes and rejects ambiguous input',async()=>{
 const {launchForModel}=await import('../src/model-launch.ts');
 const native=launchForModel('agy/gemini-example',[]);assert.equal(native.adapter,'agy');assert.ok(native.extra_args.includes('gemini-example'));assert.equal(native.provider,null);
 assert.equal(launchForModel('codex/gpt-example',[]).adapter,'codex');
 const provider={id:'custom',base_url:'http://127.0.0.1:3425',api_key_env:null,model:'gemini-example'};
 const template={id:'gateway',name:'Magpie',adapter:'claude',mode:'interactive',provider};
 assert.deepEqual(launchForModel('saved/gateway',[template]).provider,provider);
 assert.equal(launchForModel('saved/gateway',[template]).adapter,'claude');
 for(const invalid of ['gemini-example','agy/--other','codex/foo --other','saved/missing','google/gemini-example'])
  assert.throws(()=>launchForModel(invalid,[template]));
});

test('reopening an explicitly selected Antigravity model keeps its native arguments in a terminal',async()=>{
 const {launchForModel}=await import('../src/model-launch.ts');
 const {launchOpening,supportsLaunchConversation}=await import('../src/managed-conversation.ts');
 const {extra_args}=launchForModel('agy/gemini-example',[]);
 assert.equal(launchOpening('agy',extra_args,null,false),'yam');
 assert.equal(supportsLaunchConversation('agy',false,extra_args),true);
 assert.equal(launchOpening('agy',extra_args,'conversation',false),'conversation');
 assert.equal(supportsLaunchConversation('agy',false,extra_args+' --conversation other'),false);
 assert.equal(launchOpening('agy','',null,false),'conversation');
});

test('Pi API and Magpie model names retain their full provider namespace when chosen from the catalog',async()=>{
 const {launchForModel}=await import('../src/model-launch.ts');
 for(const id of ['openai/gpt-example','magpie/google/gemini-example']){
  const launch=launchForModel('pi/'+id,[]);assert.equal(launch.adapter,'pi');
  const {parseNativeModelDefaults}=await import('../src/pi-routing.ts');
  assert.equal(parseNativeModelDefaults('pi',launch.extra_args).model,id);
 }
 for(const id of ['pi/yam-gateway/no-endpoint','pi/yam-codex/subscription','pi/google','pi/magpie/--bad --provider'])
  assert.throws(()=>launchForModel(id,[]));
});

test('selecting a model replaces stale launch credentials, route and parameters before opening the indicated terminal',async()=>{
 const {launchForModel}=await import('../src/model-launch.ts');
 const f=formFixture({...draft,adapter:'codex',provider:providers.providerPreset('deepseek').provider});
 const updates=[];
 callback('chooseTerminalModel',{...f.bindings,launchForModel,launchTemplateCollection:{templates:[]},setRoutingPolicySelection:v=>updates.push(v),
  setLaunchPolicySnapshot(){},setLaunchConnectionNotice(){},setSessionTerminal:v=>updates.push(v)})('agy/gemini-fixture');
 assert.equal(f.state.draft.adapter,'agy');assert.equal(f.state.draft.provider,null);assert.ok(!f.state.draft.extra_args.includes('--verbose'));
 assert.equal(f.state.draft.command,null);assert.deepEqual(updates,['','yam']);
});

test('launch model catalogs retain available models, surface partial warnings and refresh after retry',async()=>{
 const {loadLaunchModelCatalog}=await import('../src/model-launch.ts');
 let healthy=false;
 const invoke=async command=>{
  if(command==='antigravity_models'){if(!healthy)throw Error('offline');return ['google-model'];}
  if(command==='codex_routing_catalog')return healthy?{models:[{key:'yam-codex/gpt-model',billing:'subscription'}]}:{models:[],warning:'secret native diagnostic',nativeLoginRequired:true,checkedConnections:[]};
  return {models:[{key:'custom/model',billing:'api'}],warning:healthy?null:'gateway unreachable'};
 };
 const first=await loadLaunchModelCatalog('/fixture',invoke);
 assert.deepEqual(first.keys,['pi/custom/model']);
 assert.deepEqual(first.errors,['Antigravity','Sign in to the official Codex CLI with codex login, then retry the model list.','Pi']);
 assert.doesNotMatch(JSON.stringify(first),/secret native diagnostic|gateway unreachable/);
 const rawPicker=rawReadFileSync(new URL('../src/LaunchModelPicker.tsx',import.meta.url),'utf8');
 const picker=ts.createSourceFile('LaunchModelPicker.tsx',rawPicker,ts.ScriptTarget.Latest,true,ts.ScriptKind.TSX);
 const renderSource=picker.statements.find(node=>ts.isFunctionDeclaration(node)&&node.name?.text==='LaunchModelPicker').getText(picker).replace(/^export /,'');
 const React=await import('react'),{renderToStaticMarkup}=await import('react-dom/server');
 const {t,setLocale}=await import('../src/i18n.ts');
 const {launchModelRows}=await import('../src/model-launch.ts');
 const component=new Function('React','useState','useEffect','Select','t','launchModelRows','connectionDetails',ts.transpileModule(renderSource,{compilerOptions:{jsx:ts.JsxEmit.React,target:ts.ScriptTarget.ESNext}}).outputText+';return LaunchModelPicker;');
 const render=(launch={adapter:'shell'})=>{
  const state=[true,0,first];
  const Picker=component(React,()=>[state.shift(),()=>{}],()=>{},({children})=>React.createElement('select',null,children),t,launchModelRows,providers.connectionDetails);
  return renderToStaticMarkup(React.createElement(Picker,{launch,templates:[]}));
 };
 try{
  setLocale('en');assert.match(render(),/Sign in to the official Codex CLI with codex login/);
  const provider={id:'custom',model:'saved-model',base_url:'http://127.0.0.1:3425/v1',api_key_env:null};
  assert.match(render({adapter:'codex',provider,extra_args:'--model actual-model'}),/Choose terminal by model · actual-model/);
  setLocale('zh-CN');assert.match(render(),/在终端运行 codex login/);
 }finally{setLocale('en');}
 const general=await loadLaunchModelCatalog('/fixture',async command=>command==='antigravity_models'?[]:{models:[],warning:'Sign in to this Codex connection with ChatGPT'});
 assert.deepEqual(general.errors,['Codex','Pi']);
 const older=await loadLaunchModelCatalog('/fixture',async command=>command==='antigravity_models'?[]:command==='codex_routing_catalog'?{models:[],checkedConnections:[],warning:'yam-codex: Sign in to this Codex connection with ChatGPT'}:{models:[]});
 assert.deepEqual(older.errors,[first.errors[1]]);
 healthy=true;
 assert.deepEqual(await loadLaunchModelCatalog('/fixture',invoke),{keys:['agy/google-model','codex/gpt-model','pi/custom/model'],errors:[]});
});

test('migrating a Gemini preference requires a known Antigravity-capable owner',()=>{
 let next;
 const gemini={id:'gemini',available:true};
 for(const [adapters,expected] of [
  [[], 'gemini'],
  [[gemini,{id:'agy',available:false,owner_unsupported:true}], 'gemini'],
  [[gemini,{id:'agy',available:true,owner_unsupported:false}], 'agy'],
 ]) {
 callback('newSession',{globalLaunchDefaults:{...draft,adapter:'gemini',extra_args:''},adapters,readPreference:()=> 'gemini',readLastConnection:()=>null,supportsProvider:()=>false,localStorage:{},cancelLayoutRestore(){},cancelProjectPreview(){},setProjectLaunchEdits(){},setLaunchDraft:v=>next=v,setError(){},launchDialog:{current:null}})('/project');
 assert.equal(next.adapter,expected);
 }
});

test('new Antigravity sessions can switch between the Google account and an isolated Gemini endpoint',async()=>{
 const {launchForModel}=await import('../src/model-launch.ts');
 const account=launchForModel('agy/same',[]), f=formFixture({...draft,...account});
 callback('changeProvider',f.bindings)('isolated');
 assert.equal(f.state.draft.adapter,'agy');assert.equal(f.state.draft.provider.id,'gemini');
 assert.equal(f.state.draft.extra_args,'');
 callback('changeProvider',{...f.bindings,formLaunch:f.state.draft})('inherited');
 assert.equal(f.state.draft.provider,null);
 const binding=nodes(n=>ts.isJsxSelfClosingElement(n)&&n.tagName.getText(file)==='LaunchModelPicker',launchDialog)[0];
 const select=attribute(binding,'onDelegate').expression.getText(file);
 const {setPiDelegate,readPiDelegate}=await import('../src/model-launch.ts');
 let updated;const target={adapter:'agy',model:'same',provider:null};
 new Function('formLaunch','editLaunch','setError','setPiDelegate','return ('+select+')')(
  {extra_args:'--thinking high'},v=>updated=v,reason=>assert.equal(reason,null),setPiDelegate)(target);
 assert.deepEqual(readPiDelegate(updated.extra_args),target);
});

test('Codex connection controls carry display flags when switching from the account to Magpie',async()=>{
 const {launchForModel,apiConnectionArgs}=await import('../src/model-launch.ts');
 const account=launchForModel('codex/gpt-example',[]), f=formFixture({...draft,...account,extra_args:account.extra_args+' --no-alt-screen'});
 callback('changeProvider',{...f.bindings,apiConnectionArgs})('magpie');
 assert.equal(f.state.draft.provider.id,'custom');
 assert.equal(f.state.draft.extra_args,'--no-alt-screen');

 const saved=nodes(n=>ts.isJsxElement(n)&&attribute(n,'aria-label')?.getText(file).includes('Saved connections'),launchDialog)[0];
 assert.ok(saved);
 const onChange=attribute(saved,'onChange').expression.getText(file);
 const gateway={...f.state.draft.provider,model:'from-saved-connection'};
 let selection;
 new Function('compatibleSavedConnections','formAdapter','formLaunch','editLaunch','apiConnectionArgs','nativeConversationArgs','usesNativeConversation','return ('+onChange+')')(
  [{id:'gateway',provider:gateway}],'codex',{...draft,...account,extra_args:account.extra_args+' --no-alt-screen'},value=>selection=value,apiConnectionArgs,()=>'',()=>false)({target:{value:'gateway'}});
 assert.deepEqual(selection,{provider:gateway,extra_args:'--no-alt-screen'});
});

test('a remembered Antigravity CLI never adopts a Claude-protocol Gemini gateway default',()=>{
 const gateway=providers.providerPreset('gemini-claude').provider;
 let next;
 callback('newSession',{globalLaunchDefaults:{...draft,adapter:'claude',provider:gateway},adapters:[{id:'agy',available:true}],readPreference:()=> 'agy',
  readLastConnection:(_s,_a,fallback)=>fallback,supportsProvider:providers.supportsProvider,
  cancelLayoutRestore(){},cancelProjectPreview(){},setProjectLaunchEdits(){},setLaunchDraft:value=>next=value,setError(){},launchDialog:{current:null}})('/project');
 assert.equal(next.adapter,'agy');
 assert.equal(next.provider,null);
});

test('switching CLI to a saved Codex gateway discards the previous CLI model',()=>{
 const provider={id:'custom',base_url:'http://127.0.0.1:3425/v1',model:'gateway-model',api_key_env:null};
 const f=formFixture({...draft,adapter:'claude',extra_args:'--model former-model --no-alt-screen'});
 callback('changeAdapter',{...f.bindings,readLastConnection:()=>provider})('codex');
 assert.equal(f.state.draft.provider.model,'gateway-model');
 assert.equal(f.state.draft.extra_args,'--no-alt-screen');
});

test('the default reasoning control cannot replace a selected Codex account model',async()=>{
 const {launchForModel,editableLaunchArgs,replaceLaunchArgs}=await import('../src/model-launch.ts');
 const {buildNativeModelArgs}=await import('../src/pi-routing.ts');
 const launch=launchForModel('codex/gpt-example',[]);
 const control=nodes(n=>ts.isJsxSelfClosingElement(n)&&n.tagName.getText(file)==='NativeModelDefaults',launchDialog)[0];
 const bindings={formAdapter:'codex',formLaunch:launch,editableLaunchArgs,replaceLaunchArgs};
 const prop=(name,extra={})=>new Function(...Object.keys({...bindings,...extra}),'return ('+attribute(control,name).expression.getText(file)+')')(...Object.values({...bindings,...extra}));
 assert.equal(prop('modelLocked'),true);
 const args=prop('args');
 assert.equal(args,'');
 let changed;
 prop('onChange',{editLaunch:next=>changed=next})(buildNativeModelArgs('codex',args,{model:'',effort:'high'}));
 assert.equal(changed.extra_args,launch.extra_args+` -c 'model_reasoning_effort="high"'`);
});

test('switching back to AGY recalls the selected account model from a prior conversation launch',async()=>{
 const {launchForModel,rememberModelChoice}=await import('../src/model-launch.ts');
 const generations=new Map(),localStorage={getItem:key=>generations.get(key)??null,setItem:(key,value)=>generations.set(key,value)};
 const account=launchForModel('agy/same',[]);
 rememberModelChoice(localStorage,{...account,extra_args:account.extra_args+' --yam-chat'});
 const f=formFixture(draft);
 callback('changeAdapter',{...f.bindings,localStorage,readLastConnection:()=>null,openingChoice:'conversation'})('agy');
 assert.equal(f.state.draft.extra_args,account.extra_args+' --yam-chat');
});

test('picking a different Codex model keeps sandbox and approval options',async()=>{
 const {launchForModel,preserveCodexOptions}=await import('../src/model-launch.ts');
 const first=launchForModel('codex/first',[]);
 const permissions='--sandbox read-only --ask-for-approval untrusted';
 const f=formFixture({...draft,...first,extra_args:first.extra_args+' '+permissions});
 callback('chooseTerminalModel',{...f.bindings,launchForModel,preserveCodexOptions,launchTemplateCollection:{templates:[]},setRoutingPolicySelection(){},setLaunchPolicySnapshot(){},setLaunchConnectionNotice(){},setSessionTerminal(){}})('codex/second');
 assert.equal(f.state.draft.extra_args,launchForModel('codex/second',[]).extra_args+' '+permissions);
});

test('managed API launch summaries report the effective native model or a CLI profile',async()=>{
 const render=await launchSummaryFixture();
 const provider={id:'custom',base_url:'http://127.0.0.1:3425/v1',api_key_env:null,model:'saved-model'};
 for(const extra_args of ['--model actual-model','-mactual-model',"-c 'model=\"actual-model\"'"]){
  assert.match(render({launch:{adapter:'codex',provider,extra_args},label:'Codex'}),/actual-model/);
  assert.doesNotMatch(render({launch:{adapter:'codex',provider,extra_args},label:'Codex'}),/saved-model/);
 }
 const cliPrecedence=render({launch:{adapter:'codex',provider,extra_args:`--model cli-model -c 'model="config-model" # keep'`},label:'Codex'});
 assert.match(cliPrecedence,/cli-model/);
 assert.doesNotMatch(cliPrecedence,/config-model/);
 const profile=render({launch:{adapter:'codex',provider,extra_args:'--profile team'},label:'Codex'});
 assert.match(profile,/Model selected by CLI configuration/);
 assert.doesNotMatch(profile,/Fixed model|saved-model/);
});

test('the ordinary saved connections dropdown keeps legacy Gemini models out of AGY',()=>{
 const declaration=nodes(node=>ts.isVariableDeclaration(node)&&node.name.getText(file)==='compatibleSavedConnections')[0];
 const available=new Function('launchTemplateCollection','formAdapter','supportsProvider','isProviderConfig',`return ${declaration.initializer.getText(file)};`);
 const config=providers.providerPreset('gemini-api').provider;
 const legacy={id:'legacy',adapter:'gemini',provider:{...config,model:'models/gemini-pro'}};
 const supported={id:'supported',adapter:'gemini',provider:{...config,model:'gemini-pro'}};
 const select=adapter=>available({templates:[legacy,supported]},adapter,providers.supportsProvider,providers.isProviderConfig);
 assert.deepEqual(select('agy'),[supported]);
 assert.deepEqual(select('gemini'),[legacy,supported]);
});
