import {watchProjectRefresh} from "./project-refresh";
import {t} from "./i18n";
import {Select} from "./Select";
// Author: Jeff.Liu. Read-only Git operations; file contents require a separate action.
import {useCallback, useEffect, useMemo, useRef, useState} from "react";
import {invoke} from "@tauri-apps/api/core";
import {GitChangesController,validGitBaseline, type GitChangesRequest, type GitChangesState, type GitPatch} from "./git-context";
import {parseUnifiedDiff, findDiffLine,type DiffTarget,type ReviewPatch} from "./git-diff-navigation";
import {FilePreview} from "./FilePreview";
import type {PreviewTarget} from "./file-preview";

export function GitPatchView({patch,description,onEditLine,onReviewLine}: {patch: GitPatch;description?:string;onEditLine?:(line:number)=>void;onReviewLine?:(side:"old"|"new",line:number)=>void}) {
  const document = useMemo(() => parseUnifiedDiff(patch.text ?? ""), [patch.text]);
  const root = useRef<HTMLDivElement | null>(null);
  const [hunk, setHunk] = useState(0);
  const [line, setLine] = useState("");
  const [side, setSide] = useState<"old" | "new">("new");
  const [notice, setNotice] = useState("");
  const [selection,setSelection]=useState<{path:string;side:string;text:string|null;index:number}|null>(null);
  const selected=selection&&selection.path===patch.path&&selection.side===patch.side&&selection.text===patch.text?document?.rows[selection.index]:undefined;
  function focusRow(index: number) {
    if (!document || index < 0 || index >= document.rows.length) return;
    setHunk(document.rows[index].hunk ?? 0);
    const row = root.current?.querySelector<HTMLElement>(`[data-diff-row="${index}"]`);
    row?.focus({preventScroll: true});
    row?.scrollIntoView({block: "nearest", inline: "nearest"});
    setSelection({path:patch.path,side:patch.side,text:patch.text,index});
    setNotice("");
  }
  function move(delta: number) {
    if (document?.hunks.length) focusRow(document.hunks[Math.max(0, Math.min(document.hunks.length - 1, hunk + delta))].row);
  }
  function jump() {
    if (!document) return;
    const index = /^\d+$/.test(line) ? findDiffLine(document, side, Number(line)) : -1;
    if (index < 0) setNotice("Line is not included in this diff.");
    else focusRow(index);
  }
  return <div className="git-patch-view" ref={root}>
    <p>{description ?? (patch.side === "committed" ? t("Committed changes · old: baseline commit · new: HEAD commit.") : patch.side === "staged" ? t("Staged changes · old: HEAD · new: index.") : t("Working tree changes · old: index · new: working tree."))} {t("Line numbers refer to these diff sides.")}</p>
    {selected&&(selected.newLine!==null||selected.oldLine!==null)&&(onEditLine||onReviewLine)&&<div className="git-diff-navigation">
      <span>{t("Selected snapshot line")}: {selected.newLine??selected.oldLine}</span>
      {onEditLine&&patch.side==="worktree"&&selected.newLine!==null&&<button type="button" onClick={()=>onEditLine(selected.newLine!)}>{t("Edit current line")}</button>}
      {onReviewLine&&<button type="button" onClick={()=>onReviewLine(selected.newLine!==null?"new":"old",(selected.newLine??selected.oldLine)!)}>{t("Use line for feedback")}</button>}
    </div>}
    {!document ? <><p role="status">{t("Line navigation unavailable for this patch. Showing literal diff text.")}</p><pre>{patch.text}</pre></> : <>
      {document.hunks.length === 0 ? <p>{t("No change blocks in this patch.")}</p> : <>
        <div className="git-diff-navigation">
          <button type="button" disabled={hunk === 0} onClick={() => move(-1)}>{t("Previous change")}</button>
          <span aria-live="polite">{t("Change")+" "}{hunk + 1} {t("of")+" "}{document.hunks.length}</span>
          <button type="button" disabled={hunk >= document.hunks.length - 1} onClick={() => move(1)}>{t("Next change")}</button>
          <label>{t("Side")+" "}<Select aria-label={t("Diff line side")} value={side} onChange={event => setSide(event.target.value as "old" | "new")}><option value="old">{t("Old")}</option><option value="new">{t("New")}</option></Select></label>
          <label>{t("Line")+" "}<input aria-label={t("Diff line number")} type="number" min="1" step="1" value={line} onChange={event => setLine(event.target.value)} onKeyDown={event => { if (event.key === "Enter") { event.preventDefault(); jump(); } }}/></label>
          <button type="button" onClick={jump}>{t("Go to line")}</button>
        </div>
        {notice && <p role="status">{t(notice)}</p>}
      </>}
      <div className="git-diff-lines" role="region" aria-label={t("Diff old and new line numbers")} tabIndex={0}>
        <div className="git-diff-line git-diff-column-labels"><span>{t("Old")}</span><span>{t("New")}</span><span>{t("Diff")}</span></div>
        {document.rows.map((row, index) => <div key={index} data-diff-row={index} data-kind={row.kind} data-active={row.kind === "hunk" && row.hunk === hunk} data-selected={selected===row} className="git-diff-line" tabIndex={-1} onClick={()=>setSelection({path:patch.path,side:patch.side,text:patch.text,index})}>
          <span className="git-diff-number">{row.oldLine ?? ""}</span><span className="git-diff-number">{row.newLine ?? ""}</span><code>{row.text || " "}</code>
        </div>)}
      </div>
    </>}
  </div>;
}

export function GitChanges({path, owner, sessionId = null,active=true,openRequest,onOpenFile,onReview}: {path: string; owner: number; active?:boolean; openRequest?:number; sessionId?:string|null;onOpenFile?:(target:DiffTarget)=>void;onReview?:(target:DiffTarget)=>void}) {
  const [panel,setPanel]=useState({open:openRequest!==undefined,request:openRequest});
  const open=panel.open||panel.request!==openRequest;
  const [comparison,setComparison]=useState<{scope:string;baseline:string}|null>(null);
  const [baselineDraft,setBaselineDraft]=useState("");
  const scope=JSON.stringify([path,owner,openRequest]);
  const baseline=comparison?.scope===scope?comparison.baseline:undefined;
  const previewScope=JSON.stringify([scope,sessionId,open,baseline]);
  const [preview,setPreview]=useState<{scope:string;id:number;target?:PreviewTarget}|null>(null);
  const previewSequence=useRef(0);
  useEffect(()=>{setPreview(null);},[previewScope]);
  const [snapshot, setState] = useState<(GitChangesState & {scope:string;baseline?:string}) | null>(null);
  // Hide stale data during render, before passive effects can cancel the old query.
  const state = open&&snapshot?.scope===scope&&snapshot.baseline===baseline?snapshot:null;
  const controller = useRef(new GitChangesController());
  const context = useRef({scope,open,sessionId,baseline,active});
  context.current = {scope,open,sessionId,baseline,active};
  const load = useCallback((selection?: {path: string; side: "staged" | "worktree"|"committed"}, root?: string,background=false) => {
    if(baseline===""||context.current.baseline!==baseline||context.current.scope!==scope||!context.current.active||!context.current.open)return Promise.resolve();
    return controller.current.load(
      (args: GitChangesRequest) => invoke("get_git_changes", args),
      token => invoke("cancel_git_changes", {query_token: token}),
      next => {
        const current = context.current;
        if(current.open&&current.active&&current.scope===scope&&current.baseline===baseline&&!(background&&next.kind==="loading"))setState({...next,scope,baseline});
      },
      selection,
      root,
    );
  }, [scope,baseline]);
  function selectComparison(next:string|undefined){if(next===baseline){void load();return;}context.current.baseline=next;controller.current.cancel();setState(null);setPreview(null);setComparison(next===undefined?null:{scope,baseline:next});}
  useEffect(() => {
    context.current = {...context.current,scope,open,sessionId,baseline};
    controller.current.select(path, String(owner),baseline);
    setState(null);
    return () => {
      context.current.open = false;
      controller.current.cancel();
    };
  }, [open, path, owner,baseline, load]);
  useEffect(()=>{
    controller.current.select(path,String(owner),baseline);
    if(open&&active){
      const latest=refreshState.current,value=latest?.kind==="ready"?latest.value:null,patch=value?.patch;
      void load(patch?{path:patch.path,side:patch.side}:undefined,value?.root??undefined,!!value);
    }
    return()=>controller.current.cancel();
  },[open,active,path,owner,baseline,load]);
  const close = () => {
    context.current.open = false;
    controller.current.cancel();
    setState(null);
    setPreview(null);
    setPanel({open:false,request:openRequest});
  };
  const value = state?.kind === "ready" ? state.value : null;
  const refreshState=useRef(state);refreshState.current=state;
  useEffect(()=>{
    if(!open||!active)return;
    return watchProjectRefresh(async()=>{
      const latest=refreshState.current;if(latest?.kind!=="ready")return;
      const patch=latest.value.patch;
      await load(patch?{path:patch.path,side:patch.side}:undefined,latest.value.root??undefined,true);
    });
  },[open,active,load]);
  function act(file:string,line:number|null,side:"old"|"new",basis:"staged"|"worktree",action:((target:DiffTarget)=>void)|undefined,reviewPatch?:ReviewPatch){
    const current=context.current;if(!action||!value?.root||!sessionId||!current.open||current.scope!==scope||current.sessionId!==sessionId||current.baseline!==baseline)return;
    action({sessionId,absolutePath:`${value.root.replace(/\/$/,"")}/${file}`,line,side,basis,...(reviewPatch?{reviewPatch}:{})});
  }
  function reviewLine(side:"old"|"new",line:number) {
    const patch=value?.patch;
    if(value?.root&&patch?.kind==="text"&&patch.text!==null&&patch.side!=="committed"){
      act(patch.path,line,side,patch.side,onReview,{root:value.root,baselineId:null,text:patch.text});
    }
  }
  return <section className="git-changes">
    {!open ? <button type="button" onClick={()=>setPanel({open:true,request:openRequest})} disabled={!path}>{t("Git changes")}</button> : <>
      <div className="git-changes-heading">
        <h3>{t("Git changes")}</h3><button type="button" onClick={close}>{t("Close Git changes")}</button>
      </div>
      <div role="group" aria-label={t("Comparison scope")}>
        <button type="button" aria-pressed={baseline===undefined} onClick={()=>selectComparison(undefined)}>{t("Uncommitted changes")}</button>
        <button type="button" aria-pressed={baseline!==undefined} onClick={()=>selectComparison("")}>{t("Committed changes")}</button>
      </div>
      {baseline!==undefined&&<div className="project-files-controls"><label>{t("Comparison baseline")}<input aria-label={t("Comparison baseline")} value={baselineDraft} maxLength={256} placeholder="refs/heads/main" onChange={event=>setBaselineDraft(event.target.value)}/></label><button type="button" disabled={!validGitBaseline(baselineDraft.trim())} onClick={()=>selectComparison(baselineDraft.trim())}>{t("Compare with HEAD")}</button><p>{t("Compare the selected local commit directly with HEAD. No fetch or merge-base inference.")}</p></div>}
      <p>{t("Read only. Untracked files show names only until explicitly previewed. Preview reads the current working tree, including for staged rows.")}</p>
      {state?.kind === "loading" && <p role="status">{t("Reading Git changes…")}</p>}
      {state?.kind === "unavailable" && <div role="alert">
        <p>{t("Git changes unavailable (")}{state.code}).</p>
        <button type="button" onClick={() => load()}>{t("Retry")}</button>
      </div>}
      {value && <>
        {value.comparison&&<p>{t("Baseline commit")}: <code>{value.comparison.base}</code> → HEAD: <code>{value.comparison.head}</code> ({value.comparison.reference})</p>}
        <p>{value.root === null ? t("Not a Git repository") : value.rows.length === 0 ? t("No changes") : value.root}</p>
        <ul>{value.rows.map(row => <li key={row.path}>
          <span>{row.path}</span>
          {row.untracked ? <span>{t("Untracked · names only")}</span> : <>
            {row.committed&&<button type="button" aria-label={t("Committed changes for {{value0}}",{value0:row.path})} onClick={()=>load({path:row.path,side:"committed"},value.root??undefined)}>{t("Committed changes")} ({row.committed})</button>}
            {row.staged !== " " && <button type="button" aria-label={t("Staged changes for {{value0}}", {value0:row.path})}
              onClick={() => load({path: row.path, side: "staged"}, value.root ?? undefined)}>{t("Staged (")}{row.staged})</button>}
            {row.worktree !== " " && <button type="button" aria-label={t("Worktree changes for {{value0}}", {value0:row.path})}
              onClick={() => load({path: row.path, side: "worktree"}, value.root ?? undefined)}>{t("Worktree (")}{row.worktree})</button>}
          </>}
          {sessionId&&onOpenFile&&<button type="button" disabled={row.unsupported} onClick={()=>act(row.path,null,"new","worktree",onOpenFile)}>{t("Edit current file")}</button>}
          {baseline===undefined&&sessionId&&onReview&&<button type="button" onClick={()=>act(row.path,null,"new","worktree",onReview)}>{t("Review this file")}</button>}
          <button type="button" aria-label={t("Preview current file {{value0}}", {value0:row.path})} disabled={row.unsupported} onClick={()=>{
            const current=context.current;if(!current.open||current.scope!==scope||current.sessionId!==sessionId||current.baseline!==baseline)return;
            setPreview({scope:previewScope,id:++previewSequence.current,target:sessionId&&value.root?{sessionId,path:`${value.root.replace(/\/$/,"")}/${row.path}`}:undefined});
          }}>{t("Preview current file")}</button>
        </li>)}</ul>
        {value.patch && <div className="git-patch">
          <h4>{value.patch.side} · {value.patch.path}</h4>
          {value.patch.kind === "text" ? <GitPatchView key={JSON.stringify([path,owner,value.patch.path,value.patch.side,value.comparison])} patch={value.patch} onEditLine={value.patch.side==="worktree"&&onOpenFile?line=>act(value.patch!.path,line,"new","worktree",onOpenFile):undefined} onReviewLine={onReview&&value.patch.side!=="committed"?reviewLine:undefined}/> : <p>{value.patch.kind === "binary"
            ? t("Binary changes cannot be shown as text.") : t("This change type has no text comparison.")}</p>}
        </div>}
      </>}
    </>}
    <FilePreview scope={previewScope} invoke={invoke} request={preview?.scope===previewScope?preview:undefined}/>
  </section>;
}
