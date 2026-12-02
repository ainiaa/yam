// Author: Jeff.Liu.
import {t} from "./i18n.ts";
import type {PiRoutingState} from "./pi-routing";

export type QuotaWindow={remainingPercent:number;durationMinutes:number|null;resetsAt:number|null};

export function quotaWindowLabel(minutes:number|null):string{
 if(!minutes)return t("Usage window");
 if(minutes%1440===0)return t("{{count}} days",{count:minutes/1440});
 if(minutes%60===0)return t("{{count}} hours",{count:minutes/60});
 return t("{{count}} minutes",{count:minutes});
}

type Launch={adapter:string;extra_args?:string;provider?:unknown;codex?:{route?:unknown};env_refs?:Record<string,string>};
export function usesNativeCodexQuota(launch:Launch|null|undefined,piUsesNativeCodex:boolean):boolean{
 if(!launch||launch.provider||Object.keys(launch.env_refs??{}).length)return false;
 if(launch.adapter==="pi")return piUsesNativeCodex;
 return launch.adapter==="codex"&&!launch.codex?.route&&!launch.extra_args?.trim();
}

export function piUsesNativeCodexQuota(state:PiRoutingState|null):boolean{
 if(!state?.mode)return false;
 const native=(model?:string|null)=>model?.startsWith("yam-codex/")===true;
 if(!state.mode.enabled)return native(state.mode.nativeModel);
 if(state.preferences.model!=="auto")return native(state.preferences.model);
 const observed=state.target?.model??state.actual?.model;
 return observed?native(observed):[state.config.small,state.config.medium,state.config.strong].some(native);
}
