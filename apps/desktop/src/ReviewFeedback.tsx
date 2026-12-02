// Author: Jeff.Liu. Explicit original-session input, with a preview and no Enter key.
import {useEffect,useRef,useState} from 'react';
import {t} from './i18n';
import {
  combineReviewComments,emptyReviewDraft,formatReviewFeedback,loadReviewDraft,sameReviewOrigin,saveReviewDraft,reviewDraftKey,reviewDraftUnchanged,
  loadBrowserReviewDraft,saveBrowserReviewDraft,browserReviewDraftUnchanged,claimLegacyReviewDraft,
  type ReviewDraft,type StoredReviewDraft,type ReviewLocation,type ReviewLocationStatus,type ReviewOrigin,type ReviewStorage,
} from './review-feedback';

type Props = {
  active: boolean;
  origin: ReviewOrigin | null;
  worktree?: string;
  ready: boolean;
  location: ReviewLocation | null;
  locationRevision?: number | null;
  storage?: ReviewStorage;
  onCheck: (origin: ReviewOrigin, locations: ReviewLocation[], stillCurrent: () => boolean) => Promise<ReviewLocationStatus[]>;
  onFill: (origin: ReviewOrigin, location: ReviewLocation, text: string, locations: ReviewLocation[]) => Promise<void>;
};

export function ReviewFeedback({active,origin,worktree,ready,location,locationRevision,storage,onCheck,onFill}: Props) {
  const mounted = useRef(false), flight = useRef(false);
  const field = useRef<HTMLTextAreaElement | null>(null), seen = useRef<ReviewLocation | null>(null);
  const key = reviewDraftKey(origin,worktree);
  const unsaved = useRef(new Map<string,StoredReviewDraft>());
  type WriteVersion=Awaited<ReturnType<typeof saveBrowserReviewDraft>>;
  const pendingWrites=useRef(new Map<string,{promise:Promise<WriteVersion>;committed:{version:WriteVersion}}>());
  const [hydrated,setHydrated]=useState(storage?key:null);
  const empty:StoredReviewDraft={draft:emptyReviewDraft(),version:null,problem:null};
  const [loaded,setLoaded] = useState(() => ({key,value:storage?loadReviewDraft(storage,origin,worktree):empty}));
  const loading=!storage&&(hydrated!==key||loaded.key!==key);
  const unboundKey = reviewDraftKey(null,worktree);
  const unbound = unsaved.current.get(unboundKey);
  function visibleDraft(value:StoredReviewDraft) {
    const unbound = unsaved.current.get(unboundKey);
    if (!origin || !unbound?.draft.text || value.draft.origin || value.problem==='corrupt' || value.version?.raw) return value;
    const source=value.version?.source;
    const sameSource=source && ((source.key===unboundKey && source.raw===unbound.version?.raw) ||
      (source.key===unbound.version?.source?.key && source.raw===unbound.version?.source?.raw));
    return {draft:unbound.draft,problem:unbound.problem,version:sameSource?value.version:{raw:null}};
  }
  let stored=loaded.value;
  if(loaded.key!==key){
    stored=unsaved.current.get(key)??(storage?visibleDraft(loadReviewDraft(storage,origin,worktree)):empty);
    setLoaded({key,value:stored});
  }
  const {draft,problem} = stored;
  const borrowingUnbound = !!origin && draft.origin === null && !!draft.text;
  const borrowingUnsaved = borrowingUnbound && draft === unbound?.draft;
  const selection = useRef(origin);
  selection.current=origin;
  const selectedWorktree=useRef(worktree);
  selectedWorktree.current=worktree;
  const current = () => mounted.current && selectedWorktree.current===worktree && (origin===null ? selection.current===null : sameReviewOrigin(origin,selection.current));
  const [busy,setBusy] = useState(false), [message,setMessage] = useState<string | null>(null);
  const [filled,setFilled] = useState<string | null>(null);
  const [discard,setDiscard] = useState(false);
  const [revision,setRevision] = useState(0);
  const [checked,setChecked] = useState<{key:string;statuses:ReviewLocationStatus[]} | null>(null);
  useEffect(() => {mounted.current = true; return () => {mounted.current = false;};}, []);
  useEffect(()=>{
    if(storage||!active)return;
    let cancelled=false;
    const local=unsaved.current.get(key);
    if(local){
      setLoaded({key,value:local});setHydrated(key);
    }else{
      setHydrated(null);
      const pendingSource=origin?pendingWrites.current.get(unboundKey):undefined;
      const read=()=>cancelled?empty:loadBrowserReviewDraft(origin,undefined,undefined,worktree);
      void (pendingSource?pendingSource.promise.then(read,read):Promise.resolve(read())).then(value=>{
        if(!cancelled){setLoaded({key,value:unsaved.current.get(key)??visibleDraft(value)});setHydrated(key);}
      });
    }
    return ()=>{cancelled=true;};
  },[key,storage,active,worktree]);
  useEffect(() => {setMessage(null);setDiscard(false);setFilled(null);}, [key,origin?.sessionId,origin?.generation]);
  useEffect(() => {
    if (!active || !location || seen.current === location) return;
    seen.current = location;
    field.current?.scrollIntoView({block:'nearest'});
    field.current?.focus();
  }, [location,active]);

  const {comments} = draft;
  const same = sameReviewOrigin(draft.origin,origin);
  const currentLocation = location && origin && location.sessionId === origin.sessionId ? location : null;
  const pending = comments.filter(comment => !comment.resolved);
  const target = draft.text.trim() ? draft.location ?? pending[0]?.location : pending[0]?.location;
  const locations = [...comments.map(comment => comment.location), ...(target && draft.text.trim() ? [target] : [])];
  const roundRevision = locations.some(point => point.basis === 'round' && !point.anchor?.receiptId) ? locationRevision : undefined;
  const checkKey = active && same && locations.length && roundRevision !== null ? JSON.stringify([draft.origin, locations, revision, roundRevision]) : '';
  const activeCheck = useRef(checkKey);
  activeCheck.current = checkKey;
  useEffect(() => {
    setChecked(null);
    if (!checkKey || !draft.origin) return;
    let cancelled = false;
    const current = () => !cancelled && activeCheck.current === checkKey;
    const complete = (statuses:ReviewLocationStatus[]) => {if (current()) setChecked({key:checkKey,statuses});};
    void onCheck(draft.origin, locations, current).then(complete, () => complete(locations.map(() => 'unavailable')));
    return () => {cancelled = true;};
  }, [checkKey,onCheck]);
  const statuses = checked?.key === checkKey ? checked.statuses : null;

  function save(next: ReviewDraft, reset = false) {
    if (flight.current || !current()) return;
    if(loading)return;
    if(!storage&&(problem!=='corrupt'||reset)){
      const previous=pendingWrites.current.get(key);
      if(reset&&previous)return;
      const exclusive=reset||borrowingUnbound;
      if(exclusive){flight.current=true;setBusy(true);}
      const optimistic:StoredReviewDraft=reset||borrowingUnbound?stored:{draft:next,problem,version:stored.version};
      unsaved.current.set(key,optimistic);
      setLoaded({key,value:optimistic});
      setFilled(null);setMessage(null);setDiscard(false);
      const committed=previous?.committed??{version:stored.version??{raw:null}};
      const write=async(version:WriteVersion)=>{
        const saved=await saveBrowserReviewDraft(next,origin,version,undefined,undefined,worktree);
        committed.version=saved;
        return saved;
      };
      const promise=previous?previous.promise.then(write):write(committed.version);
      const pending={promise,committed};
      pendingWrites.current.set(key,pending);
      const visible=()=>mounted.current&&selectedWorktree.current===worktree&&reviewDraftKey(selection.current,worktree)===key;
      void promise.then(version=>{
        if(pendingWrites.current.get(key)!==pending)return;
        pendingWrites.current.delete(key);
        unsaved.current.delete(key);
        if(borrowingUnsaved&&unsaved.current.get(unboundKey)===unbound)unsaved.current.delete(unboundKey);
        if(visible())setLoaded({key,value:{draft:next,problem:null,version}});
      },reason=>{
        if(pendingWrites.current.get(key)!==pending)return;
        pendingWrites.current.delete(key);
        const value:StoredReviewDraft={...optimistic,version:committed.version,problem:reason==='review_storage_conflict'?'conflict':'unavailable'};
        unsaved.current.set(key,value);
        if(visible())setLoaded({key,value});
      }).finally(()=>{
        if(exclusive){flight.current=false;if(mounted.current)setBusy(false);}
      });
      return;
    }
    let nextProblem = problem, version = stored.version;
    if (problem !== 'corrupt' || reset) {
      try {
        version = saveReviewDraft(next,storage,origin,version ?? {raw:null},worktree);
        nextProblem = null;
      } catch (reason) {
        if (reset) {
          setMessage('Could not discard saved feedback. The batch was kept.');
          return;
        }
        nextProblem = reason === 'review_storage_conflict' ? 'conflict' : problem === 'corrupt' ? 'corrupt' : 'unavailable';
      }
    }
    if (borrowingUnbound && nextProblem) {
      setLoaded({key,value:{...stored,problem:nextProblem}});
      return;
    }
    const value={draft:next,problem:nextProblem,version};
    if(nextProblem)unsaved.current.set(key,value);else {
      unsaved.current.delete(key);
      if (borrowingUnsaved) unsaved.current.delete(unboundKey);
    }
    setLoaded({key,value});
    setFilled(null);
    setMessage(null);
    setDiscard(false);
  }

  let preview: string | null = null, body = draft.text, canAdd = false;
  if (draft.origin && target) {
    try {
      if (pending.length) body = combineReviewComments(draft.origin, [...pending, ...(draft.text.trim() ? [{location:target,text:draft.text}] : [])]);
      preview = formatReviewFeedback(draft.origin,target,body);
      if (draft.text.trim() && comments.length < 20) {
        combineReviewComments(draft.origin, [...pending,{location:target,text:draft.text}]);
        canAdd = true;
      }
    } catch { /* Invalid or incomplete drafts remain editable. */ }
  }
  const canFill = !!preview && same && ready && !busy && filled !== preview
    && !loading && !pendingWrites.current.has(key)
    && problem !== 'conflict' && statuses?.length === locations.length
    && statuses.every((status,index) => comments[index]?.resolved || status === 'current');
  async function copyDraft(){
    if(!preview||flight.current)return;
    try{
      await navigator.clipboard.writeText(preview);
      if(current())setMessage('Feedback copied. Confirm the target in the terminal before pasting.');
    }catch{if(current())setMessage('Could not copy feedback. The draft was kept.');}
  }
  async function fill() {
    if (!canFill || flight.current || !draft.origin || !target || !current()) return;
    flight.current = true;
    setBusy(true);
    setMessage(null);
    try {
      if(stored.version){
        let unchanged:boolean;
        try{
          unchanged=storage?reviewDraftUnchanged(origin,stored.version,storage,worktree):await browserReviewDraftUnchanged(origin,stored.version,worktree);
        }catch{
          if(current())setMessage('Could not check saved feedback. The draft was kept.');
          return;
        }
        if(!current())return;
        if(!unchanged){
          const value:StoredReviewDraft={...stored,problem:'conflict'};
          unsaved.current.set(key,value);setLoaded({key,value});
          return;
        }
      }
      await onFill(draft.origin,target,body,locations.filter((_,index)=>!comments[index]?.resolved));
      if (current()) {
        setFilled(preview);
        setMessage('Feedback was filled into the original CLI. Check the input and press Enter there to submit.');
      }
    } catch (reason) {
      if (!current()) return;
      if (reason === 'review_location_stale' || reason === 'review_location_unavailable') {
        setRevision(value => value + 1);
        setMessage(reason === 'review_location_stale' ? 'A diff location changed. Nothing was filled.' : 'A diff location could not be verified. Nothing was filled.');
      } else if (reason === 'review_target_unavailable') {
        setMessage('The original CLI cannot receive this feedback now. Nothing was filled.');
      } else if (reason === 'review_invalid_feedback') {
        setMessage('Choose a diff location and use up to 16 KiB of text without terminal controls.');
      } else {
        setMessage('Delivery could not be confirmed. Check the original terminal before retrying.');
      }
    } finally {
      flight.current = false;
      if (mounted.current) setBusy(false);
    }
  }

  async function claimLegacy(){
    if(!worktree||flight.current||!current()||pendingWrites.current.has(key))return;
    flight.current=true;setBusy(true);setMessage(null);
    try{
      const value=await claimLegacyReviewDraft(origin,worktree,storage);
      if(current())setLoaded({key,value});
    }catch{
      if(current())setMessage('Could not import the older unassigned review draft.');
    }finally{flight.current=false;if(mounted.current)setBusy(false);}
  }

  function locationDetails(point: ReviewLocation, status?: ReviewLocationStatus) {
    return <>
      <strong>{point.path} · {point.basis} · {point.side} · {point.line ?? t('Whole file')}</strong>
      {point.anchor?.context && <p><code>{point.anchor.context}</code></p>}
      {status === 'stale' && <p role="status">{t('Original diff location is stale. Select a new location to use this comment.')}</p>}
      {status === 'unavailable' && <p role="status">{t('Could not verify this diff location. Check again before filling.')}</p>}
    </>;
  }
  if (!active) return null;
  if(loading)return <section className="review-feedback" aria-label={t('Review feedback')}><p role="status">{t('Loading saved feedback…')}</p></section>;
  return <section className="review-feedback" aria-label={t('Review feedback')}>
    <h3>{t('Review feedback')}</h3>
    <p>{t('This review batch is saved on this device. Record a fresh baseline to compare the next round separately.')}</p>
    {problem && <p role="alert">{t(problem === 'corrupt'
      ? 'Saved feedback could not be read. It is kept until you explicitly discard the batch.'
      : problem === 'conflict' ? 'Saved feedback changed in another window. Your edits are kept in this window.'
      : 'Feedback could not be saved. The current edits are available in this window.')}</p>}
    {problem === 'conflict' && <button type="button" disabled={busy} onClick={async()=>{
      if(flight.current||pendingWrites.current.has(key)||!current())return;
      flight.current=true;setBusy(true);
      try{
        const value=storage?loadReviewDraft(storage,origin,worktree):await loadBrowserReviewDraft(origin,undefined,undefined,worktree);
        if(!current())return;
        if(value.problem){setMessage('Could not check saved feedback. The draft was kept.');return;}
        unsaved.current.delete(key);setLoaded({key,value});setFilled(null);setDiscard(false);setMessage(null);
      }finally{flight.current=false;if(mounted.current)setBusy(false);}
    }}>{t('Load saved feedback')}</button>}
    {draft.origin && <p>{t('Original native session')}: <code>{draft.origin.nativeSessionId}</code></p>}
    {!same && (draft.text || comments.length > 0) && <p role="status">{t('The native target changed or is not bound. The draft is kept; binding requires an explicit action.')}</p>}
    {!ready && <p role="status">{t('Filling requires a connected, idle native CLI in the selected local session.')}</p>}
    <div className="project-files-controls">
      {stored.legacyUnbound&&<button type="button" disabled={busy} onClick={claimLegacy}>{t('Import older unassigned review draft here')}</button>}
      {origin && !same && <button type="button" disabled={busy || comments.length > 0} onClick={() => save({...draft,origin,location:currentLocation})}>{t('Bind current native session')}</button>}
      {currentLocation && <button type="button" disabled={busy || !same} onClick={() => save({...draft,location:currentLocation})}>{t('Use selected diff location')}</button>}
      <button type="button" disabled={busy} onClick={() => {
        if (draft.text || comments.length || problem === 'corrupt') setDiscard(true);
        else save({...emptyReviewDraft(),origin,location:currentLocation});
      }}>{t('New feedback')}</button>
      {discard && <>
        <button type="button" disabled={busy} onClick={() => save({...emptyReviewDraft(),origin,location:currentLocation},true)}>{t('Discard saved review batch')}</button>
        <button type="button" onClick={() => setDiscard(false)}>{t('Keep review batch')}</button>
      </>}
      {!!checkKey && <button type="button" disabled={busy || !statuses} onClick={() => setRevision(value => value + 1)}>{t('Check review locations')}</button>}
    </div>
    {checkKey && !statuses && <p role="status">{t('Checking original diff locations…')}</p>}
    {draft.location && locationDetails(draft.location, draft.text.trim() ? statuses?.[comments.length] : undefined)}
    <textarea ref={field} aria-label={t('Review comment')} rows={5} maxLength={16384} disabled={busy} readOnly={borrowingUnbound} value={draft.text} onChange={event => {
      if (borrowingUnbound) return;
      const bound = draft.origin ?? origin;
      save({...draft,text:event.target.value,origin:bound,location:draft.location ?? (sameReviewOrigin(bound,origin) ? currentLocation : null)});
    }}/>
    <div className="project-files-controls">
      <button type="button" disabled={busy || !same || !canAdd} onClick={() => {
        if (canAdd && target) save({...draft,text:'',comments:[...comments,{location:target,text:draft.text}]});
      }}>{t('Add comment')}</button>
      <span>{comments.length} / 20 {t('Saved review comments')}</span>
    </div>
    {((draft.text && !canAdd) || (pending.length > 0 && !preview)) && <p role="status">{t('Choose a diff location and keep comments within 16 KiB total, including file context.')}</p>}
    {!same && comments.length > 0 && <p role="status">{t('Queued comments stay bound to their original session. Return to that session, or remove the queued comments before rebinding.')}</p>}
    {comments.length > 0 && <ol>{comments.map((item,index) => <li key={index}>
      <strong>{t(item.resolved?'Resolved':'Pending review')}</strong>
      {locationDetails(item.location,statuses?.[index])}<p>{item.text}</p>
      <button type="button" disabled={busy} onClick={() => save({...draft,comments:comments.map((comment,i)=>i===index?{...comment,resolved:!comment.resolved}:comment)})}>
        {t(item.resolved?'Reopen comment':'Mark resolved')}
      </button>
      {same && !item.resolved && currentLocation && statuses?.[index] === 'stale' && <button type="button" disabled={busy} onClick={() => {
        save({...draft,comments:comments.map((comment,i) => i === index ? {...comment,location:currentLocation} : comment)});
      }}>{t('Relocate comment to selected diff location')}</button>}
      <button type="button" disabled={busy} onClick={() => save({...draft,comments:comments.filter((_,i) => i !== index)})}>{t('Remove comment')}</button>
    </li>)}</ol>}
    {preview && <details><summary>{t('Preview exact CLI input')}</summary><pre>{preview}</pre></details>}
    {preview&&!ready&&<p role="status">{t('The original CLI is not ready to receive feedback. You can copy the draft and review it in the terminal.')}</p>}
    {preview&&<button type="button" disabled={busy} onClick={copyDraft}>{t('Copy feedback draft')}</button>}
    <button type="button" disabled={!canFill} onClick={() => void fill()}>{busy ? t('Filling…') : t('Fill original CLI input')}</button>
    {message && <p role="status">{t(message)}</p>}
  </section>;
}
