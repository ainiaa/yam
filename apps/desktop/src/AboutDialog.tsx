// Author: Jeff.Liu.
import {useState,type RefObject} from "react";
import {ArrowUpRight,Github,X} from "lucide-react";
import {version} from "../package.json";
import brand from "../src-tauri/icons/128x128.png";
import {t} from "./i18n";

const projectUrl = "https://github.com/ainiaa/yam";

export function AboutDialog({dialogRef,openProject}:{
  dialogRef:RefObject<HTMLDialogElement|null>;
  openProject:(url:string)=>Promise<void>;
}){
  const [failed,setFailed]=useState(false);
  return <dialog ref={dialogRef} className="app-dialog yam-about" aria-label={t("About YAM")} onClose={()=>setFailed(false)}>
    <div className="yam-about-brand">
      <img src={brand} alt="" width={64} height={64}/>
      <div>
        <h2>YAM</h2>
        <p>{t("Agent CLI workspace")}</p>
      </div>
      <button type="button" className="icon-button yam-about-close" aria-label={t("Close")} title={t("Close")} autoFocus onClick={()=>dialogRef.current?.close()}>
        <X size={17} aria-hidden="true"/>
      </button>
    </div>
    <dl className="yam-about-details">
      <div><dt>{t("Version")}</dt><dd><code>{version}</code></dd></div>
      <div><dt>{t("Maintainer")}</dt><dd>Jeff.Liu</dd></div>
      <div className="yam-about-tools"><dt>{t("Supported CLIs")}</dt><dd>Pi · OMP · Codex CLI · Claude Code · Gemini CLI · OpenCode</dd></div>
    </dl>
    <div className="yam-about-project">
      <a href={projectUrl} onClick={async event=>{
        event.preventDefault();
        setFailed(false);
        try{await openProject(projectUrl);}catch{setFailed(true);}
      }}>
        <Github size={20} aria-hidden="true"/>
        <span><strong>GitHub</strong><span>{projectUrl}</span></span>
        <ArrowUpRight size={16} aria-hidden="true"/>
      </a>
      {failed&&<p role="alert">{t("Could not open GitHub in your browser.")}</p>}
    </div>
  </dialog>;
}
