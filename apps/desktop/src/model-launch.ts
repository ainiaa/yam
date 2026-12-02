// Author: Jeff.Liu.
import {nativeModelTarget} from '../src-tauri/pi/model-label.mjs';
import {buildNativeModelArgs,defaultPiArgs,parseNativeModelDefaults,modelKey,tokens,nativeCliTokens,splitArgumentPrefix,type PiModel} from './pi-routing.ts';
import {isProviderConfig,supportsProvider,copyProviderConfig,type ProviderConfig} from './provider-config.ts';
import {codexRoutingConfig} from './routing-policies.ts';
import {nativeConversationArgs,usesNativeConversation,type SessionOpening} from './managed-conversation.ts';
import type {LaunchTemplate} from './launch-templates.ts';
import type {LaunchDefaults} from './project-config.ts';

function supportsModelConnection(adapter:string,provider:unknown):provider is ProviderConfig{
 return isProviderConfig(provider,adapter)&&supportsProvider(adapter,provider);
}

export function launchForModel(key:string,templates:readonly LaunchTemplate[]){
 const native=nativeModelTarget(key);
 if(native){
  const settings=native.adapter==='agy'?`--settings '{"modelProvider":""}'`:
   `-c 'model_provider="openai"' -c 'forced_login_method="chatgpt"'`;
  return {adapter:native.adapter,extra_args:`--model ${native.model} ${settings}`,provider:null};
 }
 if(key.startsWith('pi/')){
  const model=key.slice(3);
  if(!modelKey(model)||/^(yam|yam-codex|openai-codex|yam-gateway)\//.test(model))
   throw Error('Choose an available Pi API connection.');
  return {adapter:'pi',extra_args:buildNativeModelArgs('pi','',{model,effort:''}),provider:null};
 }
 const agyAlias=key.startsWith('saved-agy/');
 const template=templates.find(row=>row.mode==='interactive'&&(agyAlias?row.adapter==='gemini'&&row.provider?.id==='gemini'&&'saved-agy/'+row.id===key:'saved/'+row.id===key));
 const adapter=agyAlias?'agy':template?.adapter;
 if(adapter&&template&&supportsModelConnection(adapter,template.provider))
  return {adapter,extra_args:'',provider:template.provider};
 throw Error('Choose a subscription model or a saved API connection.');
}


function codexBinding(args:string){
 try{
  const {values,prefix,suffix}=splitArgumentPrefix(args,6);
  const [flag,model,config,provider,loginConfig,login]=values;
  if(flag!=='--model'||!nativeModelTarget('codex/'+model)||config!=='-c'||provider!=='model_provider="openai"'||
   loginConfig!=='-c'||login!=='forced_login_method="chatgpt"')return null;
  return {model,binding:prefix,options:suffix};
 }catch{return null;}
}

export function explicitModelKey(adapter:string,model:string,args:string){
 if(adapter==='codex'){
  const binding=codexBinding(args);
  return binding?'codex/'+binding.model:null;
 }
 if(!model)return null;
 const key=adapter+'/'+model;
 if(adapter==='pi')return modelKey(model)?key:null;
 return nativeModelTarget(key)&&launchForModel(key,[]).extra_args===nativeConversationArgs(args,false)?key:null;
}

export function isPickedCodexLaunch(args:string){
 const binding=codexBinding(args);
 if(!binding)return false;
 try{
  const options=nativeCliTokens(binding.options);
  return safeCodexOptions(options,false).length===options.length;
 }catch{return false;}
}

export function editableLaunchArgs(adapter:string,args:string){
 return (adapter==='codex'?codexBinding(args)?.options:undefined)??args;
}

export function replaceLaunchArgs(adapter:string,args:string,options:string){
 const binding=adapter==='codex'?codexBinding(args):null;
 return binding?[binding.binding,options].filter(Boolean).join(' '):options;
}

function safeCodexOptions(items:ReturnType<typeof tokens>,api:boolean){
 const allowed:string[]=[];
 for(let i=0;i<items.length;i++){
  const item=items[i];
  if(item.value==='--')break;
  const separator=item.value.indexOf('=');
  const flag=separator<0?item.value:item.value.slice(0,separator);
  if(['--no-alt-screen','--search','--strict-config'].includes(item.value)||api&&item.value==='--verbose'){
   allowed.push(item.raw);
   continue;
  }
  const values=flag==='--sandbox'||flag==='-s'?['read-only','workspace-write','danger-full-access']:
   flag==='--ask-for-approval'||flag==='-a'?['untrusted','on-failure','on-request','never']:[];
  const value=separator<0?items[i+1]?.value:item.value.slice(separator+1);
  const config=flag==='-c'||flag==='--config'
   ?/^\s*(["']?)(model_reasoning_effort|sandbox_mode|approval_policy)\1\s*=\s*(["'])([a-z-]+)\3[ \t]*(?:#[^\r\n]*)?$/.exec(value??'')
   :null;
  const independentConfig=config&&(
   config[2]==='model_reasoning_effort'?['off','minimal','low','medium','high','xhigh','max'].includes(config[4]):
   config[2]==='sandbox_mode'?['read-only','workspace-write','danger-full-access'].includes(config[4]):
   ['untrusted','on-failure','on-request','never'].includes(config[4]));
  if(independentConfig||values.includes(value)){
   allowed.push(item.raw);
   if(separator<0)allowed.push(items[++i].raw);
  }
 }
 return allowed;
}

export function apiConnectionArgs(adapter:string,args:string){
 if(adapter==='agy')return nativeConversationArgs('',usesNativeConversation(args));
 if(adapter!=='codex')return args;
 try{return safeCodexOptions(nativeCliTokens(editableLaunchArgs(adapter,args)),true).join(' ');}
 catch{return '';}
}

export function preserveCodexOptions(nextArgs:string,previousArgs:string){
 try{
  const options=safeCodexOptions(nativeCliTokens(editableLaunchArgs('codex',previousArgs)),false);
  return [nextArgs,...options].filter(Boolean).join(' ');
 }catch{return nextArgs;}
}

type CatalogInvoke=<T>(command:string,args?:Record<string,unknown>)=>Promise<T>;
type ModelCatalog={models:PiModel[];warning?:string|null;nativeLoginRequired?:boolean;checkedConnections?:string[]};

export async function loadLaunchModelCatalog(cwd:string,invoke:CatalogInvoke,agyAvailable=true){
 const google=agyAvailable?invoke<string[]>('antigravity_models').then(rows=>({keys:rows.map(id=>'agy/'+id)})):Promise.resolve({keys:[]});
 const codex=invoke<ModelCatalog>('codex_routing_catalog',{cwd,config:JSON.stringify(codexRoutingConfig(''))})
  .then(({models,warning,nativeLoginRequired,checkedConnections})=>({warning,
   // Earlier background owners report this exact diagnostic for the native account check.
   nativeLoginRequired:nativeLoginRequired===true||nativeLoginRequired===undefined&&
    warning==='yam-codex: Sign in to this Codex connection with ChatGPT'&&Array.isArray(checkedConnections)&&!checkedConnections.includes('yam-codex'),
   keys:models.filter(row=>!row.legacy_alias&&row.key.startsWith('yam-codex/')&&row.billing==='subscription')
   .map(row=>'codex/'+row.key.slice('yam-codex/'.length))}));
 const pi=invoke<ModelCatalog>('pi_routing_catalog',{cwd,gateway:null})
  .then(({models,warning})=>({warning,keys:models.filter(row=>!row.legacy_alias&&['api','gateway'].includes(row.billing??'')
   &&!/^(yam|yam-codex|openai-codex|yam-gateway)\//.test(row.key)).map(row=>'pi/'+row.key)}));
 const results=await Promise.allSettled([google,codex,pi]);
 const keys=results.flatMap(result=>result.status==='fulfilled'?result.value.keys:[]).filter(key=>key.startsWith('pi/')||nativeModelTarget(key));
 const errors=results.flatMap((result,index)=>{
  if(result.status==='fulfilled'){
   if('nativeLoginRequired' in result.value&&result.value.nativeLoginRequired)
    return ['Sign in to the official Codex CLI with codex login, then retry the model list.'];
   if(!('warning' in result.value&&result.value.warning))return [];
  }
  return [['Antigravity','Codex','Pi'][index]];
 });
 return {keys:[...new Set(keys)],errors};
}

type ModelRow={key:string;model:string;source:string;adapter:string;templateName?:string};
export function launchModelRows(keys:readonly string[],templates:readonly LaunchTemplate[],agyAvailable:boolean):ModelRow[]{
 const rows:ModelRow[]=[];
 for(const key of keys){
  const native=nativeModelTarget(key);
  if(native&&(native.adapter!=='agy'||agyAvailable))rows.push({...native,key,source:native.adapter==='agy'?'Google account':'ChatGPT subscription'});
  else if(key.startsWith('pi/')){
   const [,source,...model]=key.split('/');
   if(source&&model.length)rows.push({key,adapter:'pi',source,model:model.join('/')});
  }
 }
 for(const template of templates){
  const {adapter,provider,id,name}=template;
  if(template.mode!=='interactive'||!supportsModelConnection(adapter,provider))continue;
  const row={model:provider.model,source:name+' · '+provider.base_url,templateName:name};
  if(adapter!=='agy'||agyAvailable)rows.push({...row,adapter,key:'saved/'+id});
  if(agyAvailable&&adapter==='gemini'&&supportsModelConnection('agy',provider))rows.push({...row,adapter:'agy',key:'saved-agy/'+id});
 }
 return rows;
}

type ModelLaunch={adapter:string;extra_args?:string;provider?:ProviderConfig|null};
export type PiDelegate={adapter:'agy'|'codex';model:string;provider:ProviderConfig|null};
function checkedDelegate(value:unknown):PiDelegate{
 if(!value||typeof value!=='object'||Object.keys(value).length!==3)throw Error('Invalid delegate connection.');
 const {adapter,model,provider}=value as PiDelegate;
 if(!['agy','codex'].includes(adapter)||typeof model!=='string'||(provider===null?!nativeModelTarget(adapter+'/'+model):
  !supportsModelConnection(adapter,provider)||provider.model!==model))throw Error('Invalid delegate connection.');
 return {adapter,model,provider:provider&&copyProviderConfig(provider)};
}
export function delegateForLaunch(launch:ModelLaunch):PiDelegate|null{
 if(launch.adapter!=='agy'&&launch.adapter!=='codex')return null;
 try{
  const model=launch.provider?.model??parseNativeModelDefaults(launch.adapter,launch.extra_args??'').model;
  return checkedDelegate({adapter:launch.adapter,model,provider:launch.provider??null});
 }catch{return null;}
}
const delegateFlag='--yam-delegate-connection';
// The Pi command accepts these standalone boolean flags; each other supported option takes a value.
const piSwitches=new Set(['--yam-routing-off','--no-skills','--no-themes','--no-prompt-templates','--offline']);
function delegateArgs(args:string){
 const items=tokens(args),before:string[]=[],tail:string[]=[];let delegate:PiDelegate|null=null;
 for(let i=0;i<items.length;i++){
  const {raw,value}=items[i];
  if(value==='--'){tail.push(...items.slice(i).map(item=>item.raw));break;}
  if(value!==delegateFlag&&!value.startsWith(delegateFlag+'=')){
   before.push(raw);
   if(value.startsWith('-')&&!value.includes('=')&&!piSwitches.has(value)&&items[i+1])before.push(items[++i].raw);
   continue;
  }
  if(delegate)throw Error('Duplicate delegate connection.');
  const json=value===delegateFlag?items[++i]?.value:value.slice(delegateFlag.length+1);
  if(!json||json.length>8192)throw Error('Invalid delegate connection.');
  try{delegate=checkedDelegate(JSON.parse(json));}catch{throw Error('Invalid delegate connection.');}
 }
 return {before,tail,delegate};
}
export function readPiDelegate(args:string){return delegateArgs(args).delegate;}
export function setPiDelegate(args:string,target:PiDelegate|null){
 const {before,tail}=delegateArgs(args);
 if(target){
  const json=JSON.stringify(checkedDelegate(target));
  before.push(delegateFlag,"'"+json.split("'").join("'\\''")+"'");
 }
 return [...before,...tail].join(' ');
}

const modelMemoryKey=(adapter:string)=>'yam.lastModelChoice.'+adapter;
export function rememberModelChoice(storage:Pick<Storage,'setItem'>,launch:ModelLaunch){
 const {adapter,provider=null,extra_args=''}=launch;
 if(adapter!=='pi'&&adapter!=='agy'&&adapter!=='codex')return;
 let key:string|null=null,delegate:PiDelegate|null=null;
 if(provider&&!isProviderConfig(provider))return;
 if(!provider){
  try{
   const args=adapter==='pi'?setPiDelegate(extra_args,null):extra_args;
   delegate=adapter==='pi'?readPiDelegate(extra_args):null;
   const {model}=parseNativeModelDefaults(adapter,args);
   if(adapter==='pi'){
    if(model&&launchForModel(adapter+'/'+model,[]).extra_args===args.trim())key=adapter+'/'+model;
   }else key=explicitModelKey(adapter,model,args);
  }catch{/* Arbitrary CLI options are not reusable model selections. */}
 }
 storage.setItem(modelMemoryKey(adapter),JSON.stringify({key,delegate,provider:provider&&copyProviderConfig(provider)}));
}
export function restoreModelChoice(storage:Pick<Storage,'getItem'>,adapter:string,provider:ProviderConfig|null,fallback:string,fallbackProvider?:ProviderConfig|null){
 if(adapter!=='agy'&&adapter!=='codex'&&adapter!=='pi')return fallback;
 if(provider){
  const sameProvider=fallbackProvider&&(['id','model','base_url','api_key_env'] as const)
   .every(field=>provider[field]===fallbackProvider[field]);
  return sameProvider?fallback:apiConnectionArgs(adapter,fallback);
 }
 try{
  const raw=storage.getItem(modelMemoryKey(adapter));
  if(!raw||raw.length>16384)return fallback;
  const value=JSON.parse(raw);
  if(value.provider!==null)return fallback;
  let args=fallback;
  if(typeof value.key==='string'&&value.key.startsWith(adapter+'/')){
   if(adapter!=='codex'||!isPickedCodexLaunch(fallback)||explicitModelKey(adapter,'',fallback)!==value.key)
    args=adapter==='codex'?preserveCodexOptions(launchForModel(value.key,[]).extra_args,fallback)
     :nativeConversationArgs(launchForModel(value.key,[]).extra_args,adapter==='agy'&&usesNativeConversation(fallback));
  }
  if(adapter==='pi')args=setPiDelegate(args,value.delegate===null?null:checkedDelegate(value.delegate));
  return args;
 }catch{return fallback;}
}

const agyDefaultOpeningKey='yam.agyDefaultOpening';
const agyOpeningIdentity=(args:string,provider?:ProviderConfig|null)=>
 JSON.stringify([args,provider?.id,provider?.model,provider?.base_url,provider?.api_key_env]);

export function rememberLaunchDefaultOpening(storage:Pick<Storage,'setItem'>,defaults:LaunchDefaults,opening:SessionOpening|null){
 storage.setItem(agyDefaultOpeningKey,JSON.stringify([agyOpeningIdentity(defaults.extra_args,defaults.provider),opening]));
}

export function restoreNewSessionLaunch(storage:Pick<Storage,'getItem'>,defaults:LaunchDefaults,adapter:string,provider:ProviderConfig|null){
 const sameAdapter=adapter===defaults.adapter;
 const isolated=['pi','omp','agy'];
 const resetArgs=!sameAdapter&&(isolated.includes(adapter)||isolated.includes(defaults.adapter)||defaults.extra_args.includes('forced_login_method'));
 const fallback=resetArgs?(adapter==='pi'?defaultPiArgs:''):defaults.extra_args;
 const extra_args=restoreModelChoice(storage,adapter,provider,fallback,sameAdapter?defaults.provider:null);
 let opening:SessionOpening|null=null;
 if(sameAdapter&&adapter==='agy')try{
  const [identity,value]=JSON.parse(storage.getItem(agyDefaultOpeningKey)??'[]');
  if(identity===agyOpeningIdentity(extra_args,provider)&&['yam','conversation','terminal','iterm2'].includes(value))opening=value;
 }catch{/* The ordinary opening resolver handles unreadable preferences. */}
 return {extra_args,opening};
}

export function piDelegateIssue(args:string,routingChoice:string){
 try{
  return readPiDelegate(args)&&!routingChoice?'Choose a Pi routing strategy to use the selected delegation connection, or clear the connection.':null;
 }catch{return 'Invalid delegate connection.';}
}
