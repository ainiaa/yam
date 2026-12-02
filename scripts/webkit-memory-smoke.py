#!/usr/bin/env python3
"""Author: Jeff.Liu. Render the built frontend in native WebKit with fixture IPC.

This checks real browser timer semantics and React startup, not native IPC.
The headless view has fixture visibility; no user window is controlled.
"""
import functools
import http.server
import pathlib
import platform
import socketserver
import subprocess
import tempfile
import threading

SWIFT = r'''import AppKit
import WebKit
let app = NSApplication.shared
app.setActivationPolicy(.prohibited)
let configuration = WKWebViewConfiguration()
configuration.websiteDataStore = .nonPersistent()
let view = WKWebView(frame:NSRect(x:0,y:0,width:1180,height:760), configuration:configuration)
let bootstrap = """
Object.defineProperty(document,'visibilityState',{get:()=>'visible'});window.__YAM_DESKTOP_EPOCH__=1;window.__yamDelayMs=0;window.__yamPending=0;window.__yamErrors=[];window.__yamStartupOnly=false;window.__yamDiagnosticsWithPending=false;window.addEventListener('error',e=>window.__yamErrors.push(e.message));
const fixtureReply=(command,args)=>{
 if(command==='project_backup'&&args?.request?.action==='restored')return [];
 return command==='desktop_window_bootstrap'?{slot:'main',epoch:1,main_epoch:1,owned_ids:[],conflict:false,restore_blocked:false,requested_session:null}:command==='list_session_summaries'||command==='list_unread_receipts'?{revision:'fixture-1',items:[],next_cursor:null}:command==='history_overview'?{total:0,active:0,unread_receipts:0,failed_receipts:0,attention_sessions:0,metadata_bytes:0}:command==='list_pending_notifications'?{items:[],next_key:null}:command==='memory_usage'?{application_bytes:104857600,workload_bytes:52428800,metric:'physical footprint',sampled_at:Date.now()}:command==='health_check'?{app:'YAM',version:'test',platform:'macos',architecture:'arm64',status:'ready'}:command==='get_notification_pause_state'?{paused:false,revision:0,owner_instance:'a'.repeat(64),established:true}:command==='query_terminal_move'?{status:'stale'}:command==='plugin:event|listen'?1:command==='list_sessions'||command==='list_adapters'?[]:null;
};
const seenCommands=new Set();window.__TAURI_EVENT_PLUGIN_INTERNALS__={unregisterListener:()=>{}};window.__TAURI_INTERNALS__={metadata:{currentWebview:{label:'main'},currentWindow:{label:'main'}},transformCallback:()=>1,unregisterCallback:()=>{},invoke:(command,args)=>new Promise(resolve=>{
 const first=!seenCommands.has(command);seenCommands.add(command);
 if(first)window.__yamPending++;
 setTimeout(()=>{
  if(first&&command==='health_check'&&document.querySelector?.('.diagnostics-details'))window.__yamDiagnosticsWithPending=true;
  resolve(fixtureReply(command,args));if(first)window.__yamPending--;
 },window.__yamDelayMs);
})};
"""
view.configuration.userContentController.addUserScript(WKUserScript(source:bootstrap,injectionTime:.atDocumentStart,forMainFrameOnly:true))
view.load(URLRequest(url:URL(string:CommandLine.arguments[1])!))
var lastDiagnostic="No JavaScript snapshot"
func check() {
 view.evaluateJavaScript(#"""
(() => {
 if(!Array.isArray(window.__yamErrors))return JSON.stringify({bootstrap:false});
 const diagnostics=!!document.querySelector('.diagnostics-details');
 const snapshot=()=>JSON.stringify({
  memory:window.__yamStartupOnly?undefined:document.querySelector('.data-settings[open] [data-settings-section="performance"] .memory-usage')?.textContent,
  diagnostics,pending:window.__yamPending,settings_step:window.__yamSettingsStep,settings_verified:window.__yamSettingsStep>=7,
  startup_only:window.__yamStartupOnly,startup_overlap:window.__yamDiagnosticsWithPending,
  errors:window.__yamErrors.concat(Array.from(document.querySelectorAll('.error-banner')).map(node=>node.textContent))
 });
 if(window.__yamStartupOnly)return snapshot();
 const dialog=document.querySelector('.appearance-dialog[open]');
 const step=window.__yamSettingsStep??0;
 const openSettings=()=>{
  const button=document.querySelector('.sidebar-settings');
  if(!button)throw Error('Settings entry is missing');
  button.click();
 };
 try {
  if(step===0&&diagnostics&&window.__yamPending===0){
   window.__yamSavedAppearance=localStorage.getItem('yam.appAppearance.v1');openSettings();window.__yamSettingsStep=1;
  }else if(step===1&&dialog){
   const button=Array.from(dialog.querySelectorAll('.theme-card')).find(node=>node.getAttribute('aria-pressed')==='false');if(!button)throw Error('Editable theme is missing');button.click();window.__yamSettingsStep=2;
  }else if(step===2&&dialog){dialog.querySelector('[data-settings-close]').click();window.__yamSettingsStep=3;
  }else if(step===3){
   if(!dialog)throw Error('Dirty settings closed without confirmation');
   const keep=dialog.querySelector('.settings-discard button');if(keep){keep.click();window.__yamSettingsStep=4;}
  }else if(step===4&&dialog&&!dialog.querySelector('.settings-discard')){dialog.dispatchEvent(new Event('cancel',{cancelable:true}));window.__yamSettingsStep=5;
  }else if(step===5){
   if(!dialog)throw Error('Dirty settings Escape bypassed confirmation');
   const discard=dialog.querySelector('.settings-discard button:last-of-type');if(discard){discard.click();window.__yamSettingsStep=6;}
  }else if(step===6&&!dialog){
   if(localStorage.getItem('yam.appAppearance.v1')!==window.__yamSavedAppearance)throw Error('Discard wrote appearance settings');window.__yamSettingsStep=7;
  }else if(step===7){
   openSettings();window.__yamSettingsStep=8;
  }else if(step===8&&dialog){
   const support=Array.from(dialog.querySelectorAll('.settings-navigation nav button')).find(button=>['Data and diagnostics','数据与诊断'].includes(button.textContent.trim()));
   if(!support)throw Error('Data and diagnostics entry is missing');
   support.click();window.__yamSettingsStep=9;
  }
 }catch(error){window.__yamErrors.push(String(error));}
 return snapshot();
})()
"""#) { result,error in
  if let text=result as? String { lastDiagnostic=text }
  if let text=result as? String,let data=text.data(using:.utf8),let value=try? JSONSerialization.jsonObject(with:data) as? [String:Any] {
   if (value["errors"] as? [String])?.isEmpty == false { print(text); exit(1) }
   let verified = value["startup_only"] as? Bool == true
    ? value["startup_overlap"] as? Bool == true
    : value["settings_verified"] as? Bool == true && (value["memory"] as? String)?.contains("YAM 100.0 MiB") == true
   if value["diagnostics"] as? Bool == true, verified, value["pending"] as? Int == 0 { print(text); exit(0) }
  }
  if let error=error {print(error)}
  DispatchQueue.main.asyncAfter(deadline:.now()+0.2,execute:check)
 }
}
DispatchQueue.main.asyncAfter(deadline:.now()+1,execute:check)
RunLoop.main.run(until:Date(timeIntervalSinceNow:15))
print("Native rendered diagnostics or memory sample did not appear: " + lastDiagnostic)
exit(2)
'''


def main(dist=None):
    if platform.system() != "Darwin":
        raise SystemExit("Native WebKit smoke requires macOS")
    dist = pathlib.Path(dist) if dist is not None else pathlib.Path(__file__).resolve().parent.parent / "apps/desktop/dist"
    if not (dist / "index.html").is_file():
        raise SystemExit("Build the frontend before native WebKit smoke")

    class Quiet(http.server.SimpleHTTPRequestHandler):
        def log_message(self, *_args):
            pass

    server = socketserver.ThreadingTCPServer(
        ("127.0.0.1", 0), functools.partial(Quiet, directory=str(dist))
    )
    server.daemon_threads = True
    threading.Thread(target=server.serve_forever, daemon=True).start()
    try:
        with tempfile.TemporaryDirectory(prefix="yam-webkit-smoke-") as folder:
            script = pathlib.Path(folder) / "render.swift"
            script.write_text(SWIFT, encoding="utf-8")
            binary = pathlib.Path(folder) / "render"
            subprocess.run(["/usr/bin/swiftc", str(script), "-o", str(binary)], check=True, timeout=120)
            subprocess.run(
                [str(binary), f"http://127.0.0.1:{server.server_address[1]}/"],
                check=True, timeout=30,
            )
    finally:
        server.shutdown()
        server.server_close()


if __name__ == "__main__":
    import argparse
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--dist", type=pathlib.Path, help="explicit built frontend directory")
    main(parser.parse_args().dist)
