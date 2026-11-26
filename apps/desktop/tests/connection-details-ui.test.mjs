import {englishUiRead} from './fixtures/english-ui-source.mjs';
const readFileSync=(...args)=>englishUiRead(rawReadFileSync,...args);
import './fixtures/i18n-test-init.mjs';
// Author: Jeff.Liu. Exercise the real disclosure using saved session metadata.
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync as rawReadFileSync} from 'node:fs';
import ts from 'typescript';
import {providerChoice} from '../src/provider-config.ts';
import * as providers from '../src/provider-config.ts';
import {sessionRuntimeInfo} from '../src/session-runtime-info.ts';

const app=readFileSync(new URL('../src/App.tsx',import.meta.url),'utf8');
const source=ts.createSourceFile('App.tsx',app,ts.ScriptTarget.Latest,true,ts.ScriptKind.TSX);
const React={createElement:(type,props,...children)=>({type,props:props??{},children})};
test('Pi version refresh follows a new run and retries a focus that arrived during a probe',async()=>{
 let effect;const visit=node=>{if(ts.isCallExpression(node)&&node.expression.getText(source)==='useEffect'&&node.getText(source).includes('pi_cli_version'))effect=node;ts.forEachChild(node,visit);};visit(source);assert.ok(effect);
 const pending=[],published=[];let focus;
 const code=ts.transpile(effect.getText(source),{target:ts.ScriptTarget.ES2022});
 const mount=new Function('useEffect','window','piSessionId','piRunGeneration','invoke','setInstalledPiVersion',code);
 let cleanup,deps;
 mount((start,values)=>{deps=values;cleanup=start();},{addEventListener:(_key,fn)=>focus=fn,removeEventListener:()=>focus=null},'s-pi','run-2',()=>new Promise(resolve=>pending.push(resolve)),version=>published.push(version));
 focus();pending.shift()('1.4.0');await new Promise(setImmediate);
 assert.deepEqual(published,[]);
 assert.equal(pending.length,1);
 pending.shift()('1.5.0');await new Promise(setImmediate);
 assert.deepEqual(published,['1.5.0']);
 assert.deepEqual(deps,['s-pi','run-2']);
 focus();cleanup();pending.shift()('1.6.0');await new Promise(setImmediate);
 assert.deepEqual(published,['1.5.0']);
 assert.equal(focus,null);
});
function nodes(tree){const all=[];const visit=node=>{if(node&&typeof node==='object'){all.push(node);for(const child of node.children??[])if(Array.isArray(child))child.forEach(visit);else visit(child);}};visit(tree);return all;}
function text(node){return (node?.children??[]).map(child=>typeof child==='string'?child:Array.isArray(child)?child.map(text).join(''):text(child)).join('');}
const connectionSource=ts.createSourceFile('SessionConnection.tsx',readFileSync(new URL('../src/SessionConnection.tsx',import.meta.url),'utf8'),ts.ScriptTarget.Latest,true,ts.ScriptKind.TSX);
function renderConnection(launch,agent,extra={}){
 let component;const visit=node=>{if(ts.isFunctionDeclaration(node)&&node.name?.text==='SessionConnection')component=node.getText(connectionSource);ts.forEachChild(node,visit);};visit(connectionSource);assert.ok(component,'actual session connection disclosure exists');
 return new Function('React','connectionDetails','ChevronDown','sessionRuntimeInfo',ts.transpile(component,{jsx:ts.JsxEmit.React,target:ts.ScriptTarget.ES2022})+';return SessionConnection;')(React,providers.connectionDetails,()=>null,sessionRuntimeInfo)({launch,agent,...extra});
}
test('connection disclosure shows explicit stages and only offers safe reconnect while disconnected',()=>{
 const calls=[],view=renderConnection({adapter:'codex'}, {integration:'connected'},{status:'running',available:false,onReconnect:()=>calls.push('reconnect')});
 assert.match(text(view),/Background connection unavailable/);const button=nodes(view).find(n=>n.type==='button'&&text(n)==='Reconnect background');assert.ok(button);button.props.onClick();assert.deepEqual(calls,['reconnect']);
 const live=renderConnection({adapter:'codex'},{integration:'connecting'},{status:'running',available:true});assert.match(text(live),/waiting for a trusted callback/);assert.ok(!nodes(live).some(n=>n.type==='button'));
});
test('T3 real connection disclosure shows the selected launch snapshot and unverified runtime boundary',()=>{
 const launch={adapter:'codex',provider:{id:'custom',model:'gateway/model',base_url:'http://127.0.0.1:3425',api_key_env:null}};
 const tree=renderConnection(launch),all=nodes(tree);
 assert.equal(tree.type,'details');assert.equal(Boolean(tree.props.open),false);assert.ok(all.some(node=>node.type==='summary'&&node.props['aria-label']==='Connection details'));
 assert.match(text(tree),/Launch connection/);assert.match(text(tree),/codex/);assert.match(text(tree),/gateway\/model/);assert.match(text(tree),/127\.0\.0\.1:3425/);assert.match(text(tree),/current.*model.*authentication.*billing.*upstream.*not verified/i);
 assert.doesNotMatch(text(renderConnection({adapter:'claude'})),/gateway\/model|127\.0\.0\.1/);
 assert.match(text(renderConnection(null)),/Unknown/);
 let focused=0,prevented=0,stopped=0;const target={open:true,querySelector:()=>({focus(){focused++;}})};
 tree.props.onKeyDown({key:'Escape',currentTarget:target,preventDefault(){prevented++;},stopPropagation(){stopped++;}});
 assert.equal(target.open,false);assert.equal(focused,1);assert.equal(prevented,1);assert.equal(stopped,1);
});
test('T3 App passes active session metadata rather than editable launch-form fields',()=>{
 let connection;const visit=node=>{if(ts.isJsxSelfClosingElement(node)&&node.tagName.getText(source)==='SessionConnection')connection=node;ts.forEachChild(node,visit);};visit(source);assert.ok(connection);
 const launch=connection.attributes.properties.find(attr=>attr.name?.getText(source)==='launch');assert.equal(launch.initializer.expression.getText(source),'session.launch');
});
test('T3 native launch options describe inherited CLI settings without subscription or login promises',()=>{
 let select;const visit=node=>{if(ts.isJsxElement(node)&&node.openingElement.tagName.getText(source)==='Select'&&node.openingElement.attributes.properties.some(attr=>attr.name?.getText(source)==='aria-label'&&attr.initializer?.text==='Model connection'))select=node;ts.forEachChild(node,visit);};visit(source);assert.ok(select);
 const render=new Function('React','providerChoice','formAdapter','formLaunch','changeProvider','const Select="select";'+ts.transpile('return ('+select.getText(source)+');',{jsx:ts.JsxEmit.React,target:ts.ScriptTarget.ES2022}));
 const options=nodes(render(React,providers.providerChoice,'codex',{},()=>{})).filter(node=>node.type==='option');
 for(const value of ['inherited']){
  const option=options.find(node=>node.props.value===value);assert.ok(option);assert.match(text(option),/CLI configuration/i);assert.doesNotMatch(text(option),/subscription|native login/i);
 }
});

test('primary agents provider form explains the actual protocol and safe owner environment refresh',()=>{
 let fieldset;const visit=node=>{if(ts.isJsxElement(node)&&node.openingElement.tagName.getText(source)==='fieldset'&&node.children.some(child=>ts.isJsxElement(child)&&child.openingElement.tagName.getText(source)==='legend'&&child.getText(source).includes('Provider connection')))fieldset=node;ts.forEachChild(node,visit);};visit(source);assert.ok(fieldset);
 const render=new Function('isMainWindow','launchTemplateActionError','React','formLaunch','formAdapter','changeProviderFields','ProviderPortCheck','ProviderCatalog','invoke','providerChoice',ts.transpile('return ('+fieldset.getText(source)+');',{jsx:ts.JsxEmit.React,target:ts.ScriptTarget.ES2022}));
 for(const [adapter,protocol] of [['codex',/Responses API/],['claude',/Anthropic Messages API/]]){
  const tree=render(false,null,React,{provider:{model:'selected-model',base_url:'https://api.example.test',api_key_env:'PROVIDER_TOKEN'}},adapter,()=>{},()=>null,()=>null,()=>{},providerChoice);
  assert.match(text(tree),protocol);
  assert.match(text(tree),/reopening a window does not reload/);
  assert.match(text(tree),/Finish tasks before restarting the owner/);
  assert.doesNotMatch(text(tree),/restart YAM after changing/);
 }
});


test('launch-time CLI facts and receipt capability hints distinguish supported, unknown and disconnected sessions',()=>{
 const launch={adapter:'codex',mode:'interactive'};
 const supported=text(renderConnection(launch,{cli_version:'codex-cli 0.162.1',cli_platform:'macos',integration:'connected'}));
 assert.match(supported,/CLI version.*codex-cli 0\.162\.1/);
 assert.match(supported,/Launch platform.*macos/);
 assert.match(supported,/Failure fallback.*Event validation enabled/);
 assert.match(supported,/does not prove.*receipt.*delivered/i);
 for(const agent of [undefined,{integration:'connected'},{cli_version:'codex-cli 0.162.1',cli_platform:'linux',integration:'connected'}]){
  const info=text(renderConnection(launch,agent));assert.match(info,/Failure fallback.*Unverified/);assert.doesNotMatch(info,/Failure fallback.*Event validation enabled/);
 }
 const disconnected=text(renderConnection(launch,{cli_version:'codex-cli 0.162.1',cli_platform:'macos',integration:'connecting'}));
 assert.match(disconnected,/Failure fallback.*Not connected/);
 const claude=text(renderConnection({adapter:'claude',mode:'interactive'},{cli_version:'2.1.302 (Claude Code)',cli_platform:'macos',integration:'connected'}));
 assert.match(claude,/2\.1\.302/);assert.match(claude,/Esc.*not guaranteed/);
});
test('capability disclosure receives current session agent metadata',()=>{
 let connection;const visit=node=>{if(ts.isJsxSelfClosingElement(node)&&node.tagName.getText(source)==='SessionConnection')connection=node;ts.forEachChild(node,visit);};visit(source);
 const agent=connection.attributes.properties.find(attr=>attr.name?.getText(source)==='agent');assert.ok(agent,'current session metadata is passed');assert.equal(agent.initializer.expression.getText(source),'currentAgent');
 const bindings=ts.transpile('return ('+connection.getText(source)+');',{jsx:ts.JsxEmit.React,target:ts.ScriptTarget.ES2022});
 const currentAgent={cli_version:'codex-cli 0.162.1',cli_platform:'macos',integration:'connected'};
 const values={React,SessionConnection:()=>{},session:{launch:{adapter:'codex',mode:'interactive'}},currentAgent,installedPiVersion:null,sessionStatus:'running',ownerConnectionAvailable:{current:{available:false}},reconnecting:false,reconnectBackground(){}};
 const rendered=new Function(...Object.keys(values),bindings)(...Object.values(values));
 assert.equal(rendered.props.agent,currentAgent);
 assert.equal(rendered.props.available,false);assert.equal(rendered.props.status,'running');
});
test('Codex fallback eligibility follows connected platform capability, not exact CLI versions',()=>{
 const launch={adapter:'codex',mode:'interactive'};
 const info=text(renderConnection(launch,{cli_version:'codex-cli 0.163.0',cli_platform:'macos',integration:'connected'}));
 assert.match(info,/Failure fallback.*Event validation enabled/);
 assert.match(info,/0\.162\.1.*0\.163\.0/);
 for(const version of ['codex-cli 0.163.0','codex-cli 0.164.0','codex-cli 1.0.0'])assert.match(text(renderConnection(launch,{cli_version:version,cli_platform:'macos',integration:'connected'})),/Failure fallback.*Event validation enabled/);
 assert.match(text(renderConnection(launch,{cli_version:'codex-cli 0.163.0',cli_platform:'windows',integration:'connected'})),/Failure fallback.*Unverified/);
 assert.match(text(renderConnection(launch,{cli_version:'codex-cli 0.163.0',cli_platform:'macos',integration:'connecting'})),/Failure fallback.*Not connected/);
});


test('owner preparation reuses the executable resolved for the native launch',()=>{
 const rust=readFileSync(new URL('../src-tauri/src/lib.rs',import.meta.url),'utf8');
 const wrapper=rust.slice(rust.indexOf('fn create_session_owner_with_directory_reporting('),rust.indexOf('fn create_session_with_effects<'));
 assert.match(wrapper,/create_session_with_effects\(/);
 assert.equal((wrapper.match(/\bfind_executable\b/g)??[]).length,1,'the native entry supplies its executable resolver once');
 const start=rust.indexOf('fn create_session_with_effects<');
 const end=rust.indexOf('    let summary = SessionSummary {',start);
 assert.ok(start>=0&&end>start);
 const setup=rust.slice(start,end);
 assert.equal((setup.match(/let executable = lookup_executable\(&launch\.adapter\)/g)??[]).length,1,'one executable resolution is shared by launch and hook/version preparation');
});

test('runtime disclosure exposes native identity and safe credential source while refusing effective model claims',()=>{
 const tree=renderConnection({adapter:'codex',extra_args:'--config token=do-not-show',provider:{id:'custom',model:'default-model',base_url:'http://127.0.0.1:3425',api_key_env:'TEST_KEY'}},{cli_path:'/fixture/bin/codex',agent_session_id:'native-original',integration:'connected'});
 assert.match(text(tree),/\/fixture\/bin\/codex/);assert.match(text(tree),/native-original/);assert.match(text(tree),/TEST_KEY/);assert.match(text(tree),/Not confirmed by the CLI/);assert.match(text(tree),/Trusted callback received/);assert.doesNotMatch(text(tree),/do-not-show/);
});
