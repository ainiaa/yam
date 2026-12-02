// Author: Jeff.Liu.
import {useEffect,useState} from 'react';
import {Select} from './Select';
import {t} from './i18n';
import type {LaunchTemplate} from './launch-templates';
import {parseNativeModelDefaults} from './pi-routing';
import {connectionDetails} from './provider-config';
import type {LaunchDefaults} from './project-config';
import {explicitModelKey,launchModelRows,launchForModel,delegateForLaunch,readPiDelegate,loadLaunchModelCatalog,type PiDelegate} from './model-launch';

type Invoke=<T>(command:string,args?:Record<string,unknown>)=>Promise<T>;

export function LaunchModelPicker({cwd,invoke,templates,onSelect,onDelegate,launch,agyAvailable}:{agyAvailable:boolean;launch:LaunchDefaults;cwd:string;invoke:Invoke;templates:LaunchTemplate[];onSelect:(key:string)=>void;onDelegate:(target:PiDelegate|null)=>void}){
 const [open,setOpen]=useState(false);
 const [attempt,setAttempt]=useState(0);
 const [native,setNative]=useState<{keys:string[];errors:string[]}|null>(null);
 useEffect(()=>{
  if(!open)return;
  let current=true;
  setNative(null);
  void loadLaunchModelCatalog(cwd,invoke,agyAvailable).then(result=>{if(current)setNative(result);});
  return()=>{current=false;};
 },[open,cwd,invoke,agyAvailable,attempt]);
 const rows=launchModelRows(native?.keys??[],templates,agyAvailable);
 const terminal=(adapter:string)=>adapter==='agy'?'Google Antigravity':adapter==='codex'?'Codex':adapter==='pi'?'Pi':adapter;
 const label=(row:typeof rows[number])=>[row.model,t(row.source),terminal(row.adapter)].join(' · ');
 let key='',model=launch.provider?t(connectionDetails(launch).model):undefined,source=launch.provider?.base_url;
 if(launch.provider){
  const saved=rows.find(row=>row.templateName&&row.adapter===launch.adapter&&
   (['id','model','api_key_env','base_url'] as const).every(field=>launchForModel(row.key,templates).provider?.[field]===launch.provider![field]));
  key=saved?.key??'current';
  if(saved)source=saved.source;
 }else if(launch.adapter==='agy'||launch.adapter==='codex'||launch.adapter==='pi'){
  try{model=parseNativeModelDefaults(launch.adapter,launch.extra_args).model;if(model){key=explicitModelKey(launch.adapter,model,launch.extra_args)??'current';if(key==='current')source=t('Existing CLI configuration');}}catch{/* Incomplete CLI options are validated by the launch form. */}
 }
 const selected=rows.find(row=>row.key===key);
 const title=selected&&!launch.provider?label(selected):[model,source,terminal(launch.adapter)].filter(Boolean).join(' · ');
 const delegates=launch.adapter==='pi'?rows.flatMap(row=>{
  if(row.adapter!=='agy'&&row.adapter!=='codex')return [];
  const target=delegateForLaunch(launchForModel(row.key,templates));
  return target?[{row,target}]:[];
 }):[];
 let delegate:PiDelegate|null=null,invalid=false;
 if(launch.adapter==='pi')try{delegate=readPiDelegate(launch.extra_args);}catch{invalid=true;}
 const selectedDelegate=delegates.find(item=>JSON.stringify(item.target)===JSON.stringify(delegate));
 return <details onToggle={event=>setOpen(event.currentTarget.open)}>
  <summary>{t('Choose terminal by model')}{model?' · '+title:''}</summary>
  {open&&<><label><span>{t('Model, connection and terminal')}</span>
   <Select value={key} aria-label={t('Model, connection and terminal')} searchLabel={t('Search models')} onChange={event=>onSelect(event.target.value)}>
    <option value="" disabled>{t('Select a model…')}</option>
    {model&&key&&!selected&&<option value={key} disabled>{title}</option>}
    {rows.map(row=><option key={row.key} value={row.key}>{label(row)}</option>)}
   </Select>
  </label>
  {launch.adapter==='pi'&&<label><span>{t('Pi delegation connection')}</span>
   <Select value={selectedDelegate?.row.key??(invalid||delegate?'retained':'')} aria-label={t('Pi delegation connection')} searchLabel={t('Search models')}
    onChange={event=>onDelegate(delegates.find(item=>item.row.key===event.target.value)?.target??null)}>
    <option value="">{t('Use existing Pi delegation settings')}</option>
    {(invalid||delegate&&!selectedDelegate)&&<option value="retained" disabled>{delegate?[delegate.model,delegate.provider?.base_url??t(delegate.adapter==='agy'?'Google account':'ChatGPT subscription'),terminal(delegate.adapter)].join(' · '):t('Invalid delegate connection.')}</option>}
    {delegates.map(({row})=><option key={row.key} value={row.key}>{label(row)}</option>)}
   </Select>
  </label>}
   {!native&&<small role="status">{t('Loading models…')}</small>}
   {!!native?.errors.length&&<small role="status">{t('Some model lists are unavailable.')} {native.errors.map(message=>t(message)).join(' · ')} <button type="button" onClick={()=>setAttempt(value=>value+1)}>{t('Retry model lists')}</button></small>}
  </>}
 </details>;
}
