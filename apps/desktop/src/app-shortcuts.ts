// Author: Jeff.Liu. Finite logical application shortcuts; raw terminal controls stay untouched.
import {isShortcuts,type Shortcuts} from "./agent-events.ts";
export const APP_SHORTCUT_KEY="yam.appShortcuts.v1";
export const shortcutActions=["terminal","palette","split-horizontal","split-vertical","attention","previous","search","pause","clear-display"] as const;
export type AppShortcutAction=typeof shortcutActions[number];
export type ShortcutChord={key:string;shift:boolean};
export type AppShortcuts=Record<AppShortcutAction,ShortcutChord|null>;
export type ConversationSendMode="enter"|"modifier";
export type ShortcutRoute=AppShortcutAction|"scroll-page-up"|"scroll-page-down"|"scroll-bottom"|"find"|"pane-left"|"pane-right"|"pane-up"|"pane-down"|"pane-zoom"|"font-larger"|"font-smaller"|"font-reset";
export const shortcutLabels:Record<AppShortcutAction,string>={terminal:"New session",palette:"Command palette","split-horizontal":"Split left/right","split-vertical":"Split top/bottom",attention:"Next attention",previous:"Previous session",search:"Search sessions",pause:"Pause / resume notifications","clear-display":"Clear terminal display"};
function data(value:unknown,fields:readonly string[]):value is Record<string,unknown>{if(!value||typeof value!=="object"||Array.isArray(value)||Object.getPrototypeOf(value)!==Object.prototype)return false;const own=Reflect.ownKeys(value);return own.length===fields.length&&fields.every(key=>{const d=Object.getOwnPropertyDescriptor(value,key);return !!d&&d.enumerable&&Object.prototype.hasOwnProperty.call(d,"value");});}
function canonical(key:string,shift:boolean){return shift&&key==="{"?"[":shift&&key==="}"?"]":key.replace(/[A-Z]/g,c=>c.toLowerCase());}
export function defaultAppShortcuts(mac:boolean):AppShortcuts{return{terminal:{key:"n",shift:false},palette:{key:"p",shift:true},"split-horizontal":{key:"d",shift:!mac},"split-vertical":{key:mac?"d":"e",shift:true},attention:{key:"]",shift:true},previous:{key:"[",shift:true},search:{key:"k",shift:true},pause:{key:"m",shift:true},"clear-display":{key:mac?"k":"l",shift:!mac}};}
function reserved(chord:ShortcutChord,mac:boolean):string|null{if(chord.key==="enter"&&chord.shift)return "Pane maximize / restore";if(chord.key==="="||chord.key==="+"||(!chord.shift&&["-","0"].includes(chord.key)))return "Terminal font zoom";if(!chord.shift&&["c","v","x","a"].includes(chord.key))return "Clipboard / editing";if(chord.shift&&["c","v"].includes(chord.key))return "Terminal copy / paste";if(!chord.shift&&["w","q","m"].includes(chord.key))return "Native close / quit / minimize";if(!chord.shift&&chord.key==="f")return "Terminal Find";if(!mac&&!chord.shift&&chord.key!=="n")return "Unmodified terminal controls";return null;}
export function validateAppShortcuts(value:unknown,mac:boolean):AppShortcuts{if(!data(value,shortcutActions))throw Error("Invalid keyboard shortcuts.");const result={} as AppShortcuts,seen=new Map<string,AppShortcutAction>();for(const action of shortcutActions){const input=value[action];if(input===null){result[action]=null;continue;}if(!data(input,["key","shift"])||typeof input.key!=="string"||typeof input.shift!=="boolean")throw Error("Invalid shortcut for "+shortcutLabels[action]);const chord={key:canonical(input.key,input.shift),shift:input.shift};const conflict=reserved(chord,mac);if(conflict)throw Error(shortcutLabels[action]+" conflicts with "+conflict);if(!/^[a-z\[\]]$/.test(chord.key))throw Error("Choose one letter or bracket for "+shortcutLabels[action]);if(!mac&&!chord.shift&&!(action==="terminal"&&chord.key==="n"))throw Error("Ctrl shortcuts require Shift for "+shortcutLabels[action]);const identity=String(chord.shift)+chord.key,previous=seen.get(identity);if(previous)throw Error(shortcutLabels[action]+" conflicts with "+shortcutLabels[previous]);seen.set(identity,action);result[action]=chord;}return result;}
function decodeShortcutPreferences(raw:string,mac:boolean):{bindings:AppShortcuts;sendMode?:ConversationSendMode}{
 if(typeof raw!=="string"||raw.length>4096)throw Error("Keyboard shortcut storage exceeds its limit.");
 let value:unknown;
 try{value=JSON.parse(raw);}catch{throw Error("Invalid keyboard shortcut storage.");}
 if((!data(value,["version","bindings"])&&!data(value,["version","bindings","sendMode"]))||value.version!==1)
  throw Error("Invalid keyboard shortcut storage.");
 const {bindings,sendMode}=value;
 if(sendMode!==undefined&&sendMode!=="enter"&&sendMode!=="modifier")throw Error("Invalid conversation send shortcut.");
 const legacy=data(bindings,shortcutActions.filter(action=>action!=="clear-display"));
 return {bindings:validateAppShortcuts(legacy?{...bindings,"clear-display":null}:bindings,mac),...(sendMode?{sendMode}:{})};
}
export function decodeAppShortcuts(raw:string,mac:boolean):AppShortcuts{
 return decodeShortcutPreferences(raw,mac).bindings;
}
export function loadAppShortcuts(read:(key:string)=>string|null,mac:boolean):{bindings:AppShortcuts;error:string|null;sendMode?:ConversationSendMode}{
 try{
  const raw=read(APP_SHORTCUT_KEY);
  if(raw!==null)return {...decodeShortcutPreferences(raw,mac),error:null};
  const legacy=read("yam.shortcuts");
  if(legacy===null)return {bindings:defaultAppShortcuts(mac),error:null};
  if(legacy.length>4096)throw Error("Invalid legacy shortcuts");
  const value:unknown=JSON.parse(legacy);
  if(!isShortcuts(value))throw Error("Invalid legacy shortcuts");
  const merged={...defaultAppShortcuts(mac),"clear-display":null};
  for(const action of ["attention","previous","search","pause"] as (keyof Shortcuts)[])merged[action]={key:value[action],shift:true};
  return {bindings:validateAppShortcuts(merged,mac),error:null};
 }catch{
  return {bindings:{...defaultAppShortcuts(mac),"clear-display":null},error:"Keyboard shortcuts are unavailable or conflict. Safe defaults are active; saved data was not changed."};
 }
}
export function saveAppShortcuts(bindings:unknown,mac:boolean,write:(key:string,raw:string)=>void,sendMode:ConversationSendMode="enter"):AppShortcuts{
 if(sendMode!=="enter"&&sendMode!=="modifier")throw Error("Invalid conversation send shortcut.");
 const next=validateAppShortcuts(bindings,mac),safe=Object.create(null);
 for(const action of shortcutActions)safe[action]=next[action]===null?null:Object.assign(Object.create(null),next[action]);
 const document=Object.assign(Object.create(null),{version:1,bindings:safe});
 if(sendMode==="modifier")document.sendMode=sendMode;
 try{write(APP_SHORTCUT_KEY,JSON.stringify(document));}catch{throw Error("Could not save keyboard shortcuts.");}
 return next;
}
export function shortcutHint(chord:ShortcutChord|null,mac:boolean):string{return chord===null?"":(mac?"Command":"Ctrl")+(chord.shift?"+Shift":"")+"+"+chord.key.toUpperCase();}
type ShortcutEvent=Pick<KeyboardEvent,"key"|"metaKey"|"ctrlKey"|"shiftKey"|"altKey"|"isComposing"|"repeat">&{keyCode?:number;defaultPrevented?:boolean;getModifierState?:(key:string)=>boolean};
export function resolveAppShortcut(event:ShortcutEvent,bindings:AppShortcuts,mac:boolean):ShortcutRoute|null{
 if(event.getModifierState?.("AltGraph")||event.defaultPrevented||event.isComposing||event.keyCode===229||event.repeat||["Dead","Process","Unidentified"].includes(event.key))return null;
 const scroll=event.key==="PageUp"?"scroll-page-up":event.key==="PageDown"?"scroll-page-down":event.key==="End"?"scroll-bottom":null;
 if(scroll&&(mac?event.metaKey&&!event.ctrlKey&&!event.shiftKey&&!event.altKey:event.ctrlKey&&event.shiftKey&&!event.metaKey&&!event.altKey))return scroll;
 const mod=mac?event.metaKey&&!event.ctrlKey:event.ctrlKey&&!event.metaKey;
 const direction=event.key==="ArrowLeft"?"pane-left":event.key==="ArrowRight"?"pane-right":event.key==="ArrowUp"?"pane-up":event.key==="ArrowDown"?"pane-down":null;
 if(direction&&(mac?event.metaKey&&event.altKey&&!event.ctrlKey&&!event.shiftKey:event.ctrlKey&&event.altKey&&event.shiftKey&&!event.metaKey))return direction;
 if(!mod||event.altKey)return null;const key=canonical(event.key,event.shiftKey);
 if(event.key==="Enter"&&event.shiftKey)return "pane-zoom";
 if(key==="f"&&!event.shiftKey)return "find";
 if(event.key==="="||event.key==="+")return "font-larger";
 if(!event.shiftKey&&event.key==="-")return "font-smaller";
 if(!event.shiftKey&&event.key==="0")return "font-reset";
 return shortcutActions.find(action=>bindings[action]?.key===key&&bindings[action]?.shift===event.shiftKey)??null;
}
