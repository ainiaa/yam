// Author: Jeff.Liu.
import {useEffect,useState} from "react";
import {RefreshCw} from "lucide-react";
import {formatDate,t} from "./i18n";
import {quotaWindowLabel,type QuotaWindow} from "./subscription-quota";

export function SubscriptionQuota({invoke}:{invoke:<T>(command:string)=>Promise<T>}){
 const [windows,setWindows]=useState<QuotaWindow[]|null>(null);
 const [unavailable,setUnavailable]=useState(false);
 const [revision,refresh]=useState(0);
 const [loading,setLoading]=useState(false);
 useEffect(()=>{
  let active=true,busy=false,timer:ReturnType<typeof setTimeout>;
  async function read(){
   if(!active||busy||document.visibilityState==="hidden")return;
   clearTimeout(timer);
   busy=true;setLoading(true);
   try{
    const result=await invoke<QuotaWindow[]|null>("read_codex_quota");
    if(active){setWindows(result);setUnavailable(result?.length===0);}
   }catch{
    if(active){setWindows(null);setUnavailable(true);}
   }finally{
    busy=false;
    if(active){setLoading(false);timer=setTimeout(read,120_000);}
   }
  }
  void read();
  document.addEventListener("visibilitychange",read);
  return()=>{active=false;clearTimeout(timer);document.removeEventListener("visibilitychange",read);};
 },[invoke,revision]);
 if(!windows&&!unavailable)return null;
 return <div className="conversation-quota" aria-label={t("Subscription quota")}>
  <span>{t("Subscription quota")}</span>
  {unavailable?<span role="status">{t("Quota unavailable")}</span>:
   windows?.map(({remainingPercent,durationMinutes,resetsAt},index)=><div key={index} className="conversation-quota-window">
    <span>{quotaWindowLabel(durationMinutes)}</span>
    <strong>{t("{{percent}}% remaining",{percent:remainingPercent})}</strong>
    {resetsAt!==null&&<time dateTime={new Date(resetsAt*1000).toISOString()}>
     {t("Resets {{date}}",{date:formatDate(resetsAt*1000,{month:"short",day:"numeric",hour:"numeric",minute:"2-digit"})})}
    </time>}
   </div>)}
  <button type="button" className="icon-button" title={t("Refresh subscription quota")} aria-label={t("Refresh subscription quota")}
   disabled={loading} onClick={()=>refresh(value=>value+1)}><RefreshCw aria-hidden="true"/></button>
 </div>;
}
