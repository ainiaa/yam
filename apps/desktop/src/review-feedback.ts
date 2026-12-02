// Author: Jeff.Liu. Use native CLI input; never send an Enter key or start a process.
import {inspectTerminalPaste} from './terminal-paste.ts';
import {relativeProjectFile,type FilesInvoke} from './project-files.ts';
import {findDiffLine,parseUnifiedDiff,type ReviewPatch} from './git-diff-navigation.ts';
import {isGitChanges} from './git-context.ts';
import {RunChangesController} from './run-changes.ts';
export type ReviewOrigin={sessionId:string;cwd:string;generation:string;nativeSessionId:string;adapter?:string};
type ReviewAnchor={root:string;baselineId:string|null;receiptId?:string;fingerprint:string;context:string;position:string};
export type ReviewLocation={sessionId:string;path:string;line:number|null;side:'old'|'new';basis:'staged'|'worktree'|'round';anchor?:ReviewAnchor};
export type ReviewRecord={summary:{session_id:string;cwd:string;ssh?:unknown;launch?:{adapter:string;mode:string}|null};status:string;agent?:{generation?:string;agent_session_id:string|null;integration:string;phase:string}};
const id=(value:unknown):value is string=>typeof value==='string'&&/^[A-Za-z0-9_.:-]{1,256}$/.test(value);
const validReviewLine = (line: number): boolean => Number.isSafeInteger(line) && line >= 1 && line <= 1048576;
const terminalReviewAdapters = ['codex','claude','gemini','opencode','pi'];
const draftAdapters = [...terminalReviewAdapters,'omp','dsh','agy'];
export function reviewOrigin(record?:ReviewRecord|null):ReviewOrigin|null {
 const summary=record?.summary,agent=record?.agent;
 if(!summary||summary.ssh!=null||!draftAdapters.includes(summary.launch?.adapter??'')||summary.launch?.mode!=='interactive'||!id(summary.session_id)||!id(agent?.generation)||!id(agent?.agent_session_id)||typeof summary.cwd!=='string'||!summary.cwd.startsWith('/')||/[\p{Cc}\u202a-\u202e\u2066-\u2069]/u.test(summary.cwd)||summary.cwd.length>4096)return null;
 return{sessionId:summary.session_id,cwd:summary.cwd,generation:agent.generation,nativeSessionId:agent.agent_session_id,adapter:summary.launch.adapter};
}
export function sameReviewOrigin(a:ReviewOrigin|null,b:ReviewOrigin|null):boolean{return !!a&&!!b&&a.sessionId===b.sessionId&&a.cwd===b.cwd&&a.generation===b.generation&&a.nativeSessionId===b.nativeSessionId&&a.adapter===b.adapter;}
export function reviewReady(record:ReviewRecord|null|undefined,origin:ReviewOrigin|null):boolean{return !!record&&terminalReviewAdapters.includes(record.summary.launch?.adapter??'')&&sameReviewOrigin(reviewOrigin(record),origin)&&record.status==='running'&&record.agent?.integration==='connected'&&['idle','response_finished'].includes(record.agent.phase);}
export function formatReviewFeedback(origin:ReviewOrigin,location:ReviewLocation,text:string):string {
 if(location.sessionId!==origin.sessionId||relativeProjectFile(origin.cwd,`${origin.cwd.replace(/\/+$/,'')}/${location.path}`)!==location.path||!['old','new'].includes(location.side)||!['staged','worktree','round'].includes(location.basis)||location.line!==null&&!validReviewLine(location.line)||typeof text!=='string')throw 'review_invalid_feedback';
 const body=text.replace(/\r\n?/g,'\n').trim();
 if(!body||new TextEncoder().encode(body).length>16384||/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/.test(body))throw 'review_invalid_feedback';
 const receiptId=location.anchor?.receiptId;
 if(receiptId!==undefined&&(location.basis!=='round'||!validReceipt(receiptId)))throw 'review_invalid_feedback';
 const notification=receiptId?`\nNotification: ${receiptId}`:'';
 const formatted=`Code review feedback (file location is snapshot context):\nPath: ${JSON.stringify(location.path)}\nComparison: ${location.basis}${notification}\n${location.side}-side line: ${location.line??'file-level'}\nComment:\n${body}`;
 try{return inspectTerminalPaste(formatted).text;}catch{throw 'review_invalid_feedback';}
}
export async function deliverReviewFeedback(origin:ReviewOrigin,location:ReviewLocation,text:string,current:()=>Promise<ReviewRecord>,paste:(text:string)=>Promise<void>):Promise<void>{
 const formatted=formatReviewFeedback(origin,location,text);let record:ReviewRecord;
 try{record=await current();}catch{throw 'review_target_unavailable';}
 if(!reviewReady(record,origin))throw 'review_target_unavailable';await paste(formatted);
}

export type ReviewComment={location:ReviewLocation;text:string;resolved?:boolean};
export function combineReviewComments(origin:ReviewOrigin,comments:ReviewComment[]):string {
 if(!Array.isArray(comments)||comments.length<1||comments.length>20)throw 'review_invalid_feedback';
 const body=comments.map(item=>formatReviewFeedback(origin,item.location,item.text)).join('\n\n');
 // Validate the aggregate through the same bounded terminal-input path as a single comment.
 formatReviewFeedback(origin,comments[0].location,body);return body;
}

export type ReviewLocationStatus = 'current' | 'stale' | 'unavailable';
const encoder = new TextEncoder();
const safeRoot = (value: unknown): value is string =>
  typeof value === 'string' && value.startsWith('/') && value.length <= 4096 && !/[\p{Cc}\u202a-\u202e\u2066-\u2069]/u.test(value);

async function reviewFingerprint(text: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', encoder.encode(text));
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
}
const reviewContext = (text: string): string => text.replace(/[\p{Cc}\u202a-\u202e\u2066-\u2069]/gu, '�').slice(0, 512);
const validReceipt = (value:unknown):value is string => typeof value==='string' && /^[a-zA-Z0-9_.:-]{1,512}$/.test(value);
const reviewPosition = (location:ReviewLocation, receiptId?:string):string =>
  JSON.stringify([location.path,location.basis,location.side,location.line,...(receiptId?[receiptId]:[])]);

export async function createReviewAnchor(location: ReviewLocation, patch: ReviewPatch): Promise<ReviewAnchor> {
  const {root,baselineId,receiptId}=patch;
  if (receiptId!==undefined && (location.basis!=='round' || !validReceipt(receiptId) || !baselineId)) throw 'review_location_unavailable';
  const identity={root,baselineId,...(receiptId?{receiptId}:{}),position:reviewPosition(location,receiptId)};
  if (location.line===null && receiptId) return {...identity,context:'',fingerprint:await reviewFingerprint(location.path)};
  if (location.line===null || !validReviewLine(location.line)) throw 'review_location_unavailable';
  const document = parseUnifiedDiff(patch.text);
  const index = document ? findDiffLine(document, location.side, location.line) : -1;
  if (!document || index < 0) throw 'review_location_unavailable';
  const context = reviewContext(document.rows[index].text);
  return {...identity,fingerprint:await reviewFingerprint(patch.text),context};
}

type ReviewPatchResult = {status: 'current'; text: string; fingerprint: string} | {status: 'stale' | 'unavailable'};
async function readReviewPatch(origin: ReviewOrigin, location: ReviewLocation, anchor: ReviewAnchor, invoke: FilesInvoke): Promise<ReviewPatchResult> {
  const absolutePath = `${origin.cwd.replace(/\/$/, '')}/${location.path}`;
  // Round paths are relative to the session directory. Snapshot IDs and canonical
  // roots below verify their identity even if the session was opened via a symlink.
  const path = relativeProjectFile(location.basis === 'round' ? origin.cwd : anchor.root, absolutePath);
  if (!path) return {status: 'stale'};
  try {
    let text: string;
    if (location.basis === 'round') {
      const controller = new RunChangesController();
      controller.select(origin.sessionId,origin.cwd,0,anchor.receiptId);
      if (anchor.receiptId) {
        // A notification already froze both ends of this comparison.
        await controller.compare(invoke,location.line===null?null:path);
        if (controller.error || !controller.report) return {status:'unavailable'};
        if (controller.baseline?.id!==anchor.baselineId || controller.baseline.root!==anchor.root ||
            !controller.report.rows.some(row=>row.path===path)) return {status:'stale'};
        text=controller.report.patch?.text??'';
        return {status:'current',text,fingerprint:await reviewFingerprint(location.line===null?location.path:text)};
      }
      await controller.load(invoke);
      if (controller.error) return {status: 'unavailable'};
      if (controller.baseline?.id !== anchor.baselineId || controller.baseline?.root !== anchor.root) return {status: 'stale'};
      await controller.compare(invoke, path);
      if (controller.error === 'round_baseline_changed' || controller.error === 'round_comparison_unavailable') return {status: 'stale'};
      if (!controller.report?.patch) return {status: 'unavailable'};
      text = controller.report.patch.text;
    } else {
      const token = crypto.randomUUID();
      const reply = await invoke('get_git_changes', {path: origin.cwd, query_token: token, selected_path: path, side: location.basis});
      if (!isGitChanges(reply) || reply.query_token !== token || reply.path !== origin.cwd || reply.comparison) return {status: 'unavailable'};
      if (reply.root !== anchor.root || reply.patch?.path !== path || reply.patch.side !== location.basis || reply.patch.kind !== 'text' || reply.patch.text === null) return {status: 'stale'};
      text = reply.patch.text;
    }
    return {status: 'current', text, fingerprint: await reviewFingerprint(text)};
  } catch (reason) {
    return {status: reason === 'git_context_changed' ? 'stale' : 'unavailable'};
  }
}

export async function checkReviewLocations(origin: ReviewOrigin, locations: ReviewLocation[], invoke: FilesInvoke, stillCurrent = () => true): Promise<ReviewLocationStatus[]> {
  const results = locations.map(():ReviewLocationStatus => 'unavailable');
  const groups = new Map<string, {index:number; location:ReviewLocation; anchor:ReviewAnchor}[]>();
  if (!stillCurrent()) return results;
  locations.forEach((location,index) => {
    if (location.sessionId !== origin.sessionId) return;
    const anchor = location.anchor;
    if (location.line===null && !anchor) {results[index]='current';return;}
    if (!anchor || (anchor.receiptId!==undefined && (location.basis!=='round' || !validReceipt(anchor.receiptId))) ||
        (location.line===null ? !anchor.receiptId : !validReviewLine(location.line)) ||
        anchor.position!==reviewPosition(location,anchor.receiptId)) {results[index]='stale';return;}
    const key=JSON.stringify([location.path,location.basis,anchor.root,anchor.baselineId,anchor.receiptId,location.line===null]);
    const group = groups.get(key) ?? [];
    group.push({index,location,anchor});
    groups.set(key,group);
  });
  for (const group of groups.values()) {
    if (!stillCurrent()) break;
    const first = group[0];
    const result = await readReviewPatch(origin, first.location, first.anchor, invoke);
    if (!stillCurrent()) break;
    const document = result.status === 'current' ? parseUnifiedDiff(result.text) : null;
    for (const {index,location,anchor} of group) {
      if (result.status !== 'current') {results[index] = result.status; continue;}
      if (location.line===null) {results[index]=result.fingerprint===anchor.fingerprint?'current':'stale';continue;}
      const row = document ? findDiffLine(document,location.side,location.line) : -1;
      results[index] = document && row >= 0 && result.fingerprint === anchor.fingerprint &&
        reviewContext(document.rows[row].text) === anchor.context ? 'current' : 'stale';
    }
  }
  return results;
}

export const REVIEW_DRAFT_KEY = 'yam.reviewFeedback.v1';
export type ReviewDraft = {origin: ReviewOrigin | null; location: ReviewLocation | null; text: string; comments: ReviewComment[]};
export type ReviewStorage = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;
export type ReviewStorageProblem = 'corrupt' | 'unavailable' | 'conflict' | null;
type ReviewVersion = {raw:string|null;source?:{key:string;raw:string}};
export type StoredReviewDraft = {draft:ReviewDraft; problem:ReviewStorageProblem; version:ReviewVersion|null;legacyUnbound?:boolean};
export function reviewDraftKey(origin:ReviewOrigin|null,worktree?:string):string {
  return 'yam.reviewFeedback.v2.' + JSON.stringify(origin ? [origin.cwd,origin.adapter,origin.nativeSessionId] : worktree ? [worktree] : null);
}
export function emptyReviewDraft(): ReviewDraft {
  return {origin: null, location: null, text: '', comments: []};
}

function validSavedLocation(origin: ReviewOrigin, location: ReviewLocation): boolean {
  formatReviewFeedback(origin, location, 'validation');
  const anchor = location.anchor;
  if (location.line===null && !anchor) return true;
  return !!anchor && (anchor.receiptId===undefined || (location.basis==='round' && validReceipt(anchor.receiptId))) &&
    (location.line!==null || !!anchor.receiptId) && safeRoot(anchor.root) && /^[a-f0-9]{64}$/.test(anchor.fingerprint)
    && typeof anchor.context==='string' && (location.line===null ? anchor.context==='' : anchor.context.length>0 && anchor.context.length<=512)
    && typeof anchor.position === 'string' && anchor.position.length > 0 && anchor.position.length <= 8192
    && (location.basis === 'round' ? typeof anchor.baselineId === 'string' && /^[a-zA-Z0-9-]{1,128}$/.test(anchor.baselineId) : anchor.baselineId === null);
}

function validateReviewDraft(draft: ReviewDraft): void {
  const {origin, location, text, comments} = draft;
  if (typeof text !== 'string' || text.length > 16384 || !Array.isArray(comments) || comments.length > 20) throw 'review_storage_invalid';
  if (origin === null) {
    if (location !== null || comments.length) throw 'review_storage_invalid';
  } else {
    if ((origin.adapter!==undefined && !draftAdapters.includes(origin.adapter)) || !id(origin.sessionId) || !id(origin.generation) || !id(origin.nativeSessionId) || !safeRoot(origin.cwd)
      || (location !== null && !validSavedLocation(origin, location))) throw 'review_storage_invalid';
    for (const comment of comments) {
      if ((comment.resolved !== undefined && typeof comment.resolved !== 'boolean') || !validSavedLocation(origin, comment.location)) throw 'review_storage_invalid';
      formatReviewFeedback(origin, comment.location, comment.text);
    }
  }
}

export function loadReviewDraft(storage?:ReviewStorage, origin:ReviewOrigin|null=null, worktree?:string, claimLegacy=false):StoredReviewDraft {
  const key = reviewDraftKey(origin,worktree);
  const keys = [key,REVIEW_DRAFT_KEY];
  if (origin) keys.push(reviewDraftKey(null,worktree));
  if (worktree) keys.push(reviewDraftKey(null));
  let legacy:StoredReviewDraft|undefined;
  for (const candidate of keys) {
    let raw:string|null;
    try { raw=(storage ?? globalThis.localStorage).getItem(candidate); }
    catch { return {draft:emptyReviewDraft(),problem:'unavailable',version:null}; }
    if (raw===null) continue;
    const version = candidate===key ? {raw} : {raw:null,source:{key:candidate,raw}};
    try {
      if (raw.length>131072 || encoder.encode(raw).length>131072) throw 'review_storage_limit';
      const draft:ReviewDraft=JSON.parse(raw);
      validateReviewDraft(draft);
      if (worktree && (candidate===REVIEW_DRAFT_KEY||candidate===reviewDraftKey(null)) && !draft.origin) {
        if (draft.text) legacy??={draft,problem:null,version};
        continue;
      }
      if (candidate===REVIEW_DRAFT_KEY && draft.origin && !draft.origin.adapter && origin &&
          origin.sessionId===draft.origin.sessionId && origin.nativeSessionId===draft.origin.nativeSessionId && origin.cwd===draft.origin.cwd) {
        // Older drafts did not record the adapter; the original YAM session identifies it.
        draft.origin={...draft.origin,adapter:origin.adapter};
      }
      if (reviewDraftKey(draft.origin,worktree)!==key) {
        if (candidate===key) throw 'review_storage_invalid';
        if (draft.origin!==null || !draft.text) continue;
      }
      return {draft,problem:null,version};
    } catch {
      if (!worktree||candidate===key||candidate===reviewDraftKey(null,worktree))
        return {draft:emptyReviewDraft(),problem:'corrupt',version};
    }
  }
  if (legacy && claimLegacy) return legacy;
  return {draft:emptyReviewDraft(),problem:null,version:{raw:null},...(legacy?{legacyUnbound:true}:{})};
}

export function reviewDraftUnchanged(origin:ReviewOrigin|null, version:ReviewVersion, storage?:ReviewStorage, worktree?:string):boolean {
  storage ??= globalThis.localStorage;
  return storage.getItem(reviewDraftKey(origin,worktree))===version.raw &&
    (!version.source || storage.getItem(version.source.key)===version.source.raw);
}

export function saveReviewDraft(draft:ReviewDraft, storage?:ReviewStorage, origin=draft.origin, expected?:ReviewVersion, worktree?:string):ReviewVersion {
  validateReviewDraft(draft);
  const key = reviewDraftKey(origin,worktree);
  if (draft.origin && reviewDraftKey(draft.origin)!==key) throw 'review_storage_invalid';
  const raw = JSON.stringify(draft);
  if (encoder.encode(raw).length>131072) throw 'review_storage_limit';
  storage ??= globalThis.localStorage;
  if (expected && !reviewDraftUnchanged(origin,expected,storage,worktree)) throw 'review_storage_conflict';
  storage.setItem(key,raw);
  // Remove the old slot only after a verified replacement. Failed cleanup leaves both copies readable.
  if (expected?.source) {
    try {
      if (storage.getItem(expected.source.key)===expected.source.raw) storage.removeItem(expected.source.key);
    } catch { /* The scoped copy is already durable and takes precedence. */ }
  }
  return {raw};
}

// Compare, migrate and write the actual draft in one IndexedDB transaction.
function withBrowserReviewDraft<T>(origin:ReviewOrigin|null, action:(storage:ReviewStorage)=>T,
 factory?:IDBFactory, legacy?:ReviewStorage,worktree?:string):Promise<T> {
 return new Promise((resolve,reject)=>{
  const database=(factory??globalThis.indexedDB).open('yam-review-drafts',1);
  let blocked=false;
  database.onerror=()=>reject('review_storage_unavailable');
  database.onblocked=()=>{blocked=true;reject('review_storage_unavailable');};
  database.onupgradeneeded=()=>database.result.createObjectStore('drafts');
  database.onsuccess=()=>{
   const connection=database.result;
   if(blocked){connection.close();return;}
   try{
    const transaction=connection.transaction('drafts','readwrite');
    const store=transaction.objectStore('drafts');
    const keys=new Set([reviewDraftKey(origin,worktree),REVIEW_DRAFT_KEY,reviewDraftKey(null),reviewDraftKey(null,worktree)]);
    const snapshot=new Map<string,string|null>();
    let result:T;
    transaction.oncomplete=()=>{connection.close();resolve(result);};
    transaction.onabort=()=>{connection.close();reject('review_storage_unavailable');};
    for(const key of keys){
     const read=store.get(key);
     read.onsuccess=()=>{
      try{
       // null is a migration tombstone. The old Local Storage record can remain
       // available to a previous build without being imported repeatedly.
       snapshot.set(key,read.result===undefined?(legacy??globalThis.localStorage).getItem(key):read.result);
       if(snapshot.size!==keys.size)return;
       result=action({
        getItem:key=>snapshot.get(key)??null,
        setItem:(key,value)=>{store.put(value,key);snapshot.set(key,value);},
        removeItem:key=>{store.put(null,key);snapshot.set(key,null);},
       });
      }catch(reason){reject(reason);transaction.abort();}
     };
    }
   }catch(reason){connection.close();reject(reason);}
  };
 });
}

export function loadBrowserReviewDraft(origin:ReviewOrigin|null,factory?:IDBFactory,legacy?:ReviewStorage,worktree?:string){
 return withBrowserReviewDraft(origin,storage=>loadReviewDraft(storage,origin,worktree),factory,legacy,worktree).catch(
  ():StoredReviewDraft=>({draft:emptyReviewDraft(),problem:'unavailable',version:null}));
}
export function saveBrowserReviewDraft(draft:ReviewDraft,origin:ReviewOrigin|null,expected:ReviewVersion,factory?:IDBFactory,legacy?:ReviewStorage,worktree?:string){
 return withBrowserReviewDraft(origin,storage=>saveReviewDraft(draft,storage,origin,expected,worktree),factory,legacy,worktree);
}
export function browserReviewDraftUnchanged(origin:ReviewOrigin|null,version:ReviewVersion,worktree?:string){
 return withBrowserReviewDraft(origin,storage=>reviewDraftUnchanged(origin,version,storage,worktree),undefined,undefined,worktree);
}

export function claimLegacyReviewDraft(origin:ReviewOrigin|null,worktree:string,storage?:ReviewStorage){
 const claim=(storage:ReviewStorage):StoredReviewDraft=>{
  const loaded=loadReviewDraft(storage,origin,worktree,true);
  if (loaded.problem||loaded.draft.origin||!loaded.draft.text||
      ![REVIEW_DRAFT_KEY,reviewDraftKey(null)].includes(loaded.version?.source?.key??'')) throw 'review_storage_conflict';
  const draft={...loaded.draft,origin};
  return {draft,problem:null,version:saveReviewDraft(draft,storage,origin,loaded.version??undefined,worktree)};
 };
 return storage?Promise.resolve().then(()=>claim(storage)):
  withBrowserReviewDraft(origin,claim,undefined,undefined,worktree);
}
