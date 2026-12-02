import test from 'node:test';
import assert from 'node:assert/strict';
import {launchModelRows,launchForModel,readPiDelegate,setPiDelegate,delegateForLaunch,rememberModelChoice,restoreModelChoice,restoreNewSessionLaunch} from '../src/model-launch.ts';
import {providerPreset,supportsProvider} from '../src/provider-config.ts';
import {launchOpening,nativeConversationArgs} from '../src/managed-conversation.ts';

const provider={id:'gemini',model:'same',base_url:'https://example.test/gemini',api_key_env:'TEAM_GOOGLE_KEY'};
const template=(id,name,adapter,config)=>({id,name,adapter,mode:'interactive',extra_args:'',prompt:null,command:null,provider:config});
function storage(){const rows=new Map();return {getItem:k=>rows.get(k)??null,setItem:(k,v)=>rows.set(k,v),removeItem:k=>rows.delete(k)};}

test('a saved AGY default restores its model and the opening selected for the next session',()=>{
 const persisted=storage(), selection=launchForModel('agy/fixture-model',[]);
 for(const opening of ['conversation','yam']){
  const args=nativeConversationArgs(selection.extra_args,opening==='conversation');
  rememberModelChoice(persisted,{...selection,extra_args:args});
  const defaults={...selection,mode:'interactive',prompt:null,command:null,extra_args:args};
  const {extra_args:restored}=restoreNewSessionLaunch(persisted,defaults,'agy',null);
  assert.equal(nativeConversationArgs(restored,false),selection.extra_args);
  assert.equal(launchOpening('agy',restored,null,false),opening);
 }
 const apiArgs=restoreModelChoice(persisted,'agy',provider,'--yam-chat',provider);
 assert.equal(launchOpening('agy',apiArgs,null,false),'conversation');
});

test('a model name retains separate account, Gemini endpoint, gateway and Pi choices',()=>{
 const gateway={id:'custom',model:'same',base_url:'http://127.0.0.1:3425/v1',api_key_env:null};
 const templates=[template('team','Team Gemini','gemini',provider),template('gateway','Work Magpie','codex',gateway)];
 const rows=launchModelRows(['agy/same','codex/same','pi/custom/same'],templates,true);
 assert.deepEqual(rows.map(r=>r.model),Array(rows.length).fill('same'));
 assert.equal(new Set(rows.map(r=>r.key)).size,rows.length);
 const api=rows.find(r=>r.adapter==='agy'&&r.templateName==='Team Gemini');
 assert.deepEqual(launchForModel(api.key,templates),{adapter:'agy',extra_args:'',provider});
 assert.equal(launchForModel('saved/team',templates).adapter,'gemini');
 assert.equal(launchForModel('agy/same',templates).provider,null);
 assert.ok(!launchModelRows([],templates,false).some(r=>r.adapter==='agy'));
 assert.ok(!launchModelRows([],[template('bridge','Anthropic bridge','claude',provider)],true).some(r=>r.adapter==='agy'));
});

test('Pi delegation stores only the explicit endpoint and key reference and preserves unrelated arguments',()=>{
 const target={adapter:'agy',model:'same',provider:{...provider,base_url:"https://example.test/team's"}};
 const args=setPiDelegate('--thinking high -- tail',target);
 assert.deepEqual(readPiDelegate(args),target);
 assert.ok(args.endsWith('-- tail'));assert.equal(setPiDelegate(args,null),'--thinking high -- tail');
 assert.throws(()=>setPiDelegate(args,{...target,model:'other'}));
 assert.throws(()=>setPiDelegate(args,{...target,provider:{...provider,api_key_env:'raw secret'}}));
 assert.throws(()=>readPiDelegate(args.replace('--thinking high','--yam-delegate-connection invalid')));
 assert.equal(delegateForLaunch(launchForModel('pi/custom/same',[])),null);
});

test('last selection retains billing source without restoring CLI prompts or arbitrary flags',()=>{
 const persisted=storage(),native=launchForModel('agy/same',[]);
 rememberModelChoice(persisted,native);
 assert.equal(restoreModelChoice(persisted,'agy',null,'--fallback'),native.extra_args);
 const api={adapter:'agy',extra_args:'',provider};
 rememberModelChoice(persisted,api);
 assert.equal(restoreModelChoice(persisted,'agy',provider,native.extra_args),'');
 assert.equal(restoreModelChoice(persisted,'agy',null,'--legacy'),'--legacy');
 const pi={adapter:'pi',extra_args:setPiDelegate('--thinking high',{adapter:'agy',model:'same',provider}),provider:null};
 rememberModelChoice(persisted,pi);
 assert.deepEqual(readPiDelegate(restoreModelChoice(persisted,'pi',null,'--thinking high')),readPiDelegate(pi.extra_args));
 assert.equal(restoreModelChoice(persisted,'claude',null,'--legacy'),'--legacy');
 assert.equal(providerPreset('agy-gemini-api','agy').adapter,'agy');
 assert.ok(supportsProvider('agy',provider));
 assert.ok(!supportsProvider('agy',{...provider,id:'custom'}));
});

test('ordinary Pi option values and positional words that look like a flag remain literal',()=>{
 const args="--system-prompt '--yam-delegate-connection' -- --yam-delegate-connection";
 assert.equal(readPiDelegate(args),null);
 assert.equal(setPiDelegate(args,null),args);
});

test('an explicit delegate stays bound when Pi routing is unavailable',async()=>{
 const {piDelegateIssue}=await import('../src/model-launch.ts');
 const args=setPiDelegate('',{adapter:'agy',model:'same',provider});
 assert.match(piDelegateIssue(args,''),/routing strategy/);
 assert.equal(piDelegateIssue(args,'saved-strategy'),null);
 assert.equal(piDelegateIssue(setPiDelegate(args,null),''),null);
 assert.match(piDelegateIssue('--yam-delegate-connection invalid','saved-strategy'),/Invalid/);
});

test('clearing a Pi delegate replaces an older saved API delegate on the next new session',()=>{
 const persisted=storage();
 const defaults=setPiDelegate('--thinking high',{adapter:'agy',model:'same',provider});
 rememberModelChoice(persisted,{adapter:'pi',extra_args:'--thinking high',provider:null});
 assert.equal(restoreModelChoice(persisted,'pi',null,defaults),'--thinking high');
});

test('a model-only CLI command keeps its existing connection label, and dotted Pi providers are selectable',async()=>{
 const {explicitModelKey}=await import('../src/model-launch.ts');
 for(const adapter of ['agy','codex']){
  assert.equal(explicitModelKey(adapter,'same','--model same'),null);
  assert.equal(explicitModelKey(adapter,'same',launchForModel(adapter+'/same',[]).extra_args),adapter+'/same');
 }
 assert.equal(launchForModel('pi/company.api/chat',[]).adapter,'pi');
});

test('Codex account binding survives display arguments and switching to an API removes the old binding',async()=>{
 const {isPickedCodexLaunch,apiConnectionArgs,editableLaunchArgs,replaceLaunchArgs}=await import('../src/model-launch.ts');
 const {extra_args}=launchForModel('codex/gpt-example',[]);
 assert.equal(isPickedCodexLaunch(extra_args+' --no-alt-screen'),true);
 assert.equal(isPickedCodexLaunch('--model gpt-example --no-alt-screen'),false);
 assert.equal(apiConnectionArgs('codex',extra_args+' --no-alt-screen'),'--no-alt-screen');
 assert.equal(editableLaunchArgs('codex',extra_args+' --no-alt-screen'),'--no-alt-screen');
 assert.equal(replaceLaunchArgs('codex',extra_args,'--no-alt-screen'),extra_args+' --no-alt-screen');
 assert.equal(editableLaunchArgs('codex',replaceLaunchArgs('codex',extra_args,'--sandbox ')),'--sandbox ');
 assert.equal(editableLaunchArgs('codex',replaceLaunchArgs('codex',extra_args,'--sandbox "')),'--sandbox "');
 assert.equal(isPickedCodexLaunch(extra_args+' --sandbox read-only'),true);
 assert.equal(isPickedCodexLaunch(extra_args+' --sandbox other'),false);
 assert.equal(apiConnectionArgs('agy','--model native --yam-chat'),'--yam-chat');
});

test('remembered API does not inherit the global model and AGY chat remembers the account model',()=>{
 const persisted=storage();
 const gateway={id:'custom',model:'gateway-model',base_url:'http://127.0.0.1:3425/v1',api_key_env:null};
 assert.equal(restoreModelChoice(persisted,'codex',gateway,'--model legacy-default --no-alt-screen'),'--no-alt-screen');
 rememberModelChoice(persisted,{adapter:'codex',provider:gateway,extra_args:''});
 assert.equal(restoreModelChoice(persisted,'codex',gateway,'--model global-model --no-alt-screen'),'--no-alt-screen');
 const agy=launchForModel('agy/same',[]);
 rememberModelChoice(persisted,{...agy,extra_args:agy.extra_args+' --yam-chat'});
 assert.equal(restoreModelChoice(persisted,'agy',null,''),agy.extra_args);
});

test('quoted terminal arguments identify the same Codex account and retain the raw options',async()=>{
 const {isPickedCodexLaunch,editableLaunchArgs,replaceLaunchArgs}=await import('../src/model-launch.ts');
 const {tokens}=await import('../src/pi-routing.ts');
 const canonical=launchForModel('codex/gpt-example',[]).extra_args;
 const fromShell=tokens(canonical).map(({value})=>"'"+value+"'").join(' ');
 const raw=fromShell+'  --no-alt-screen ';
 assert.equal(isPickedCodexLaunch(raw),true);
 assert.equal(editableLaunchArgs('codex',raw),' --no-alt-screen ');
 assert.equal(editableLaunchArgs('codex',replaceLaunchArgs('codex',raw,'--sandbox "')),'--sandbox "');
});

test('remembering a different Codex model preserves independent sandbox and approval defaults',()=>{
 const s=storage(),model=launchForModel('codex/gpt-remembered',[]);
 rememberModelChoice(s,model);
 const permissions=`--sandbox read-only --ask-for-approval untrusted --no-alt-screen -c 'sandbox_mode="read-only"' -c 'approval_policy="untrusted"'`;
 const previous=launchForModel('codex/gpt-prior',[]).extra_args+' '+permissions;
 assert.equal(restoreModelChoice(s,'codex',null,previous),model.extra_args+' '+permissions);
 assert.equal(restoreModelChoice(s,'codex',null,permissions),model.extra_args+' '+permissions);
});

test('explicit API defaults keep their own overrides and never transfer one to another connection',()=>{
 const s=storage(),defaultProvider={id:'custom',model:'saved',base_url:'http://127.0.0.1:3425/v1',api_key_env:null};
 assert.equal(restoreModelChoice(s,'codex',defaultProvider,'--model authored',{...defaultProvider}),'--model authored');
 assert.equal(restoreModelChoice(s,'codex',{...defaultProvider,model:'new'},'--model authored',defaultProvider),'');
});

test('subscription recognition and allowed options use native backslash semantics',async()=>{
 const {isPickedCodexLaunch}=await import('../src/model-launch.ts');
 const args=launchForModel('codex/gpt-example',[]).extra_args;
 assert.equal(isPickedCodexLaunch(args.replace('gpt-example',String.raw`gp\t`)),false);
 assert.equal(isPickedCodexLaunch(args+String.raw` --sandbox read\-only`),false);
 assert.equal(isPickedCodexLaunch(args+` --config 'sandbox_mode = "read-only"' -c "approval_policy = 'on-request'"`),true);
 assert.equal(isPickedCodexLaunch(args+` --config 'sandbox_mode="read-only" # keep'`),true);
});

test('editing the reasoning level of a bound API preserves competing native model arguments',async()=>{
 const {buildNativeModelArgs,tokens}=await import('../src/pi-routing.ts');
 const args=`--model forced -c 'model="other"' -c 'model_reasoning_effort="low"'`;
 const updated=buildNativeModelArgs('codex',args,{model:'other',effort:'high'},true);
 assert.deepEqual(tokens(updated).map(v=>v.value),['--model','forced','-c','model="other"','-c','model_reasoning_effort="high"']);
});

test('AGY API candidates and Pi delegation share the AGY model compatibility rule',()=>{
 for(const model of ['models/gemini-pro','-model','模型','x'.repeat(257)]){
  const config={...provider,model};
  const previous=template('old','Old Gemini','gemini',config);
  const agy=template('direct','AGY API','agy',config);
  assert.ok(!launchModelRows([],[previous,agy],true).some(row=>row.adapter==='agy'),model);
  assert.throws(()=>launchForModel('saved-agy/old',[previous]),undefined,model);
  assert.throws(()=>launchForModel('saved/direct',[agy]),undefined,model);
  assert.equal(delegateForLaunch({adapter:'agy',provider:config}),null,model);
  assert.throws(()=>setPiDelegate('',{adapter:'agy',model,provider:config}),undefined,model);
  if(model.length<=256)assert.equal(launchForModel('saved/old',[previous]).adapter,'gemini');
 }
 const config={...provider,model:'a'.repeat(256)};
 const valid=template('valid','AGY API','agy',config);
 assert.equal(launchForModel('saved/valid',[valid]).provider.model,config.model);
 assert.equal(delegateForLaunch(launchForModel('saved/valid',[valid])).model,config.model);
});
