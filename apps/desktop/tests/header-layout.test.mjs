import {sidebarSessions} from '../src/workspaces.ts';
import {canArchiveSession} from '../src/history.ts';
import {sessionRuntimeInfo} from '../src/session-runtime-info.ts';
import {englishUiRead} from './fixtures/english-ui-source.mjs';
const readFileSync=(...args)=>englishUiRead(rawReadFileSync,...args);
import './fixtures/i18n-test-init.mjs';
import {componentFunction,cachedCompilation} from './fixtures/component-function.mjs';
// Author: Jeff.Liu. Browser geometry of the actual header JSX and stylesheet.
import test from 'node:test';
import assert from 'node:assert/strict';
import {existsSync, readFileSync as rawReadFileSync, mkdtempSync, writeFileSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {spawn} from 'node:child_process';
import React from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import * as icons from 'lucide-react';
import ts from 'typescript';
import {agentLabel} from '../src/agent-events.ts';
import * as layoutOperations from '../src/terminal-layout.ts';
import {gitContextLabel} from '../src/git-context.ts';
import {connectionDetails} from '../src/provider-config.ts';
import {installActionMenus} from '../src/action-menus.ts';
import {zh} from '../src/translations.zh.ts';
const transpile=cachedCompilation(text=>ts.transpileModule(text,{compilerOptions:{target:ts.ScriptTarget.ES2022,jsx:ts.JsxEmit.React}}).outputText);

const chrome = process.env.CHROME_BIN ?? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
// Headless Chrome can still display macOS keychain dialogs; installation is not test consent.
const chromeSkip = process.env.YAM_TEST_HEADLESS_CHROME !== '1'
  ? 'Set YAM_TEST_HEADLESS_CHROME=1 to explicitly run isolated local-browser tests'
  : !existsSync(chrome) && 'Set CHROME_BIN to an installed Chromium browser';
const source = ts.createSourceFile('App.tsx', readFileSync(new URL('../src/App.tsx', import.meta.url), 'utf8'), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
let header, sidebar, creation, viewbar;
const sidebarActions=[];
function visit(node) {
  if(ts.isFunctionDeclaration(node)&&["sidebarWorkflowButton","sidebarWorkflowAction"].includes(node.name?.text))sidebarActions.push(node.getText(source));
  if(ts.isVariableDeclaration(node)&&node.name.getText(source)==="newSessionButton")creation=node.initializer;
  if (ts.isJsxElement(node) && node.openingElement.getText(source) === '<header className="topbar">') header = node;
  if (ts.isJsxElement(node) && node.openingElement.tagName.getText(source) === "aside") sidebar = node;
  if (ts.isJsxElement(node) && node.openingElement.getText(source) === '<div className="workspace-viewbar">') viewbar = node;
  ts.forEachChild(node, visit);
}
visit(source);
assert.ok(header, 'actual application header');
const code = transpile('return (' + header.getText(source) + ');');
const connectionSource=ts.createSourceFile('SessionConnection.tsx',readFileSync(new URL('../src/SessionConnection.tsx',import.meta.url),'utf8'),ts.ScriptTarget.Latest,true,ts.ScriptKind.TSX);
const connectionDeclaration=connectionSource.statements.find(node=>ts.isFunctionDeclaration(node)&&node.name?.text==='SessionConnection');
assert.ok(connectionDeclaration,'actual connection disclosure');
const connectionCode=transpile(connectionDeclaration.getText(connectionSource));
const SessionConnection=componentFunction('React','connectionDetails','sessionRuntimeInfo',connectionCode+';return SessionConnection;')(React,connectionDetails,sessionRuntimeInfo);
const css = readFileSync(new URL('../src/App.css', import.meta.url), 'utf8');

const layoutSource=ts.createSourceFile('TerminalLayout.tsx',readFileSync(new URL('../src/TerminalLayout.tsx',import.meta.url),'utf8'),ts.ScriptTarget.Latest,true,ts.ScriptKind.TSX);
const declaration=layoutSource.statements.find(node=>ts.isFunctionDeclaration(node)&&node.name?.text==='TerminalLayout');
const layoutCode=transpile(declaration.getText(layoutSource).replace(/^export /,''));
function layoutElement() {
 const bindings={React,useRef:current=>({current}),useState:value=>[value,()=>{}],useEffect:()=>{},...layoutOperations};
 const component=componentFunction(...Object.keys(bindings),layoutCode+';return TerminalLayout;')(...Object.values(bindings));
 return component({layout:{mode:'single',panes:['fixture'],focused:0,revision:0},labels:['Terminal'],splitPercent:50,swapDisabled:false,canReopen:true,onHost(){},onMode(){},onFocus(){},onClose(){}});
}
const piConnection={integration:'connected',cli_path:'/Users/example-user/.npm-global/bin/pi',agent_session_id:'c349ad0b-9961-410c-aba5-61d4bea0458e',cli_version:'1.4.0'};
function markup(interactive, collapsed, longPath, stopped=false, pi=false, terminalAvailability=null, moving=false, records=null) {
  const bindings = {React, t:(value,args={})=>value.replace(/\{\{(\w+)\}\}/g,(match,key)=>args[key]??match), SessionConnection, installedPiVersion:pi?'1.5.0':null, ...Object.fromEntries(Object.entries(icons).filter(([name]) => /^[A-Z]/.test(name))), gitProjectPath:'/work',sidebarOpen: !collapsed, currentProject: {name: 'YAM'},
    adapters:[{id:'codex',label:'Codex'},{id:'pi',label:'Pi'}],sidebarSessions,searchInput:{current:null},historyQuery:'',statusFilter:'all',unreadTotal:0,inboxOpen:false,inboxEntry:{current:null},compactInboxEntry:{current:null},showInbox(){},shortcutError:null,history:[],historyCursor:null,historyLoading:false,historyResultsCurrent:true,handleHistorySearchKey(){},SessionCliIcon:()=>null,taskMonitor:{current:null},taskMonitorPending:false,awaitingApprovalCount:0,hasSessionRouting:false,capacityOpen:false,capacity:null,capacityError:null,capacityBusy:false,scanCapacity(){},jumpToAttention(){},addProject(){},endProjectDrag(){},
    visibleProjects:[{path:'/work',name:'Project',sessions:records??[{summary:{session_id:'fixture',mode:'command'},status:'stopped',started_at:0}]}],projectKey:path=>path,collapsedProjects:new Set(),normalizedQuery:'',projectColor:()=>'',canRenameProject:()=>true,canMoveProject:()=>false,canArchiveSession,pinnedSessions:[],
    session: {session_id: 'fixture', cwd:'/work', launch: pi ? {mode:'interactive',adapter:'pi'} : interactive ? {mode: 'interactive',adapter:'codex'} : null},
    setLayoutMenuHost(){},hasConversationView:interactive||pi,conversationVisible:false,conversationOpen:false,showConversation(){},openTerminalFind(){},
    starting:false, titleFor: () => 'Codex interactive session', visibleGitContext: longPath ? {kind: 'repository', branch: 'feature/' + 'long-branch-'.repeat(30), dirty: true, root: '/work/' + 'long-directory/'.repeat(30), common_dir: '/repo/.git'} : {kind: 'unavailable'},
    gitContextLabel, isRunning: !stopped, currentAgent: pi ? piConnection : {integration: 'connecting'}, agentLabel,
    agentPhase:"idle",sessionStatus: stopped?'stopped':'running', statusLabels: {running:'Running',stopped:'Stopped',starting:'Starting',failed:'Failed'}, notificationsPaused: false,
    historyOverview: {failed_receipts: 1,attention_sessions:0,total:1,active:1}, canNavigateReportedPrompt: () => false,
    shortcutMac: true, fileBusy: false, filePreview: null, canMoveTerminalTab: () => false,
    moveBusy: false, movePending: false, isMainWindow: true, stopAllBusy:false,reconnecting:false,reconnectBackground(){},
    engineStatus:{label:'Local engine ready',ready:true},updaterSnapshot:null,isMainWindow:true,health:{status:'ready',version:'0.1.0'}, memory:null, memoryLabel:()=> '100 MB', notificationTestBusy:{current:false},notificationTestStatus:null,openCommandPalette(){},diagnosticsExporting:false,diagnosticsMessage:null, notificationError:null,scrollView:terminalAvailability?{ready:true,availability:terminalAvailability,moving}:null, ownerConnectionAvailable:{current:{available:true}},terminalPaneVisible:()=>true,canClearTerminalDisplay:()=>false, shortcuts: {}, shortcutHint: () => '',
    terminalViews: {current: new Map()}, recovery: {canRunAgain: false}, canContinue: false,
    closeEndedView() {}, rerunSelectedSession() {}, resumeSelectedSession() {}};
  assert.ok(creation,'actual shared new-session control');
  const creationCode=transpile('return ('+creation.getText(source)+');');
  bindings.newSessionButton=componentFunction(...Object.keys(bindings),creationCode)(...Object.values(bindings));
  const element = componentFunction(...Object.keys(bindings), code)(...Object.values(bindings));
  const asideCode=transpile(sidebarActions.join('\n')+'\nreturn ('+sidebar.getText(source)+');');
  const aside=componentFunction(...Object.keys(bindings),asideCode)(...Object.values(bindings));
  const viewCode=transpile('return ('+viewbar.getText(source)+');');
  const view=componentFunction(...Object.keys(bindings),viewCode)(...Object.values(bindings));
  return `<div class="app-shell${collapsed ? ' sidebar-collapsed' : ''}">${renderToStaticMarkup(aside)}<main class="main-panel">${renderToStaticMarkup(element)}${renderToStaticMarkup(view)}<section class="terminal-area">${renderToStaticMarkup(layoutElement())}</section></main></div>`;
}

test('production workspace chrome renders shell, Agent, ended and collapsed states without a browser',()=>{
 for(const options of [[false,false,false],[true,false,false],[true,true,true],[true,false,true,true]]){
  const html=markup(...options);
  assert.match(html,/class="sidebar-footer"/);assert.match(html,/class="workspace-viewbar"/);
  assert.match(html,/aria-label="Session view"/);assert.doesNotMatch(html,/<time\b/);
 }
});

test('terminal copy and Finder actions require a ready terminal',()=>{
 for(const [availability,disabled] of [[null,true],["terminal_unavailable",true],["available",false]]){
  const html=markup(true,false,false,false,false,availability);
  for(const label of ['Copy terminal output','Show selected file in Finder…']){
   const button=[...html.matchAll(/<button[^>]*>/g)].find(([tag])=>tag.includes('aria-label="'+label+'"'))?.[0];
   assert.ok(button);
   assert.equal(button.includes('disabled=""'),disabled,label);
  }
 }
});

test('Finder action is disabled while the ready terminal is moving',()=>{
 const html=markup(true,false,false,false,false,'available',true);
 const button=[...html.matchAll(/<button[^>]*>/g)].find(([tag])=>tag.includes('aria-label="Show selected file in Finder…"'))?.[0];
 assert.ok(button);
 assert.match(button,/disabled=""/);
});

test('More actions has no built-in browser entry',()=>{
 const html=markup(true,false,false);
 assert.match(html,/aria-label="More actions"/);
 assert.doesNotMatch(html,/aria-label="Browser"/);
});

test('expanding session connection keeps its parent menu open and exposes the launch version',()=>{
 const element=SessionConnection({launch:{adapter:'pi',mode:'interactive'},agent:{cli_version:'1.4.0'},installedPiVersion:'1.5.0'});
 const parent={open:true},listeners=new Map();
 const connection={open:true,matches:selector=>selector==='details.toolbar-more'&&element.props.className.split(' ').includes('toolbar-more')};
 const cleanup=installActionMenus({
  querySelectorAll:()=>[parent,...(connection.matches('details.toolbar-more')?[connection]:[])].filter(details=>details.open),
  addEventListener:(name,listener)=>listeners.set(name,listener),
  removeEventListener:name=>listeners.delete(name),
 });
 listeners.get('toggle')({target:connection});
 assert.equal(parent.open,true);
 const markup=renderToStaticMarkup(element);
 assert.match(markup,/<dt>Local Pi version<\/dt><dd>1\.5\.0<\/dd>/);
 assert.match(markup,/<dt>CLI version at launch<\/dt><dd>1\.4\.0<\/dd>/);
 assert.ok(markup.indexOf('CLI version at launch')<markup.indexOf('CLI executable at launch'),'version is visible before long fields');
 let handled=0,focused=0;
 const currentTarget={open:true,querySelector:()=>({focus:()=>focused++})};
 const escape={key:'Escape',currentTarget,preventDefault(){},stopPropagation:()=>handled++};
 element.props.onKeyDown(escape);
 assert.equal(currentTarget.open,false);
 assert.equal(focused,1);
 element.props.onKeyDown(escape);
 assert.equal(handled,1,'Escape bubbles to the parent once the connection is closed');
 cleanup();
});

test('actual header keeps Git readable, terminal space, and actions reachable', {skip: chromeSkip}, async () => {
  const cases = [
    {name: 'normal shell', width: 1000, interactive: false},
    {name: 'awaiting trusted hook', width: 1180, interactive: true},
    {name: 'narrow agent', width: 800, interactive: true},
    {name: 'stopped session', width: 1000, stopped:true},
    {name: 'stopped Pi session in Chinese', width: 800, stopped:true, pi:true},
    {name: 'narrow sidebar agent', width: 540, interactive: true},
    {name: 'collapsed narrow agent with long Git paths', width: 400, interactive: true, collapsed: true, longPath: true},
  ];
  const directory = mkdtempSync(join(tmpdir(), 'yam-header-layout-'));
  try {
    const fixtures = cases.map(item => {
      let html=markup(item.interactive,item.collapsed,item.longPath,item.stopped,item.pi);
      if(item.pi)html=html.replace(/<dt>([^<]+)<\/dt>/g,(_match,label)=>'<dt>'+(zh[label]??label)+'</dt>');
      return {...item,html:`<style>${css}</style>${html}`};
    });
    const script = `Promise.all(${JSON.stringify(fixtures)}.map(item => new Promise(resolve => {
      const frame = document.createElement('iframe'); frame.style.cssText = 'border:0;width:' + item.width + 'px;height:760px';
      frame.onload = () => { const doc = frame.contentDocument, header = doc.querySelector('.topbar'), box = header.getBoundingClientRect();
        const git = doc.querySelector('.topbar > .git-context > span')?.getBoundingClientRect();
        const visible = node => !node.closest('details:not([open])') && node.getBoundingClientRect().height > 0;
        const defaultLayoutButtons=[...doc.querySelectorAll('.terminal-layout-toolbar button, .terminal-pane-header select')].filter(visible).length;
        const secondary = [...doc.querySelectorAll('.toolbar button')].filter(node => visible(node) && ['Export session log','Terminal settings','Rename session','Stop all tasks and quit YAM','Take control','Updates','System entry'].includes(node.getAttribute('aria-label') || node.textContent)).map(node => node.getAttribute('aria-label') || node.textContent);
        const controls = [...doc.querySelectorAll('.toolbar > button, .toolbar > details > summary')].filter(node => !node.disabled);
        const inaccessible = controls.filter(node => { const r = node.getBoundingClientRect(); return !r.width || !r.height || r.left < box.left || r.right > box.right + 1 || r.bottom > box.bottom + 1; }).map(node => node.getAttribute('aria-label') || node.textContent);
        resolve({name:item.name,height:box.height,gitHeight:git?.height ?? 0,gitWidth:git?.width ?? 0,secondary,inaccessible,defaultLayoutButtons,layoutHeight:doc.querySelector('.terminal-layout-toolbar').getBoundingClientRect().height,
          menus:[...doc.querySelectorAll('details.toolbar-more')].filter(menu=>!menu.closest('[inert]')).map(menu=>{menu.open=true;menu.querySelectorAll('details').forEach(child=>child.open=true);const panel=menu.querySelector('.toolbar-more-actions');const rect=panel.getBoundingClientRect();const controls=[...panel.querySelectorAll('button,select')];const textFailures=[], textButtons=[];
            const accessible=controls.every(control=>{control.scrollIntoView({block:'nearest'});const r=control.getBoundingClientRect();return r.width>0&&r.height>0&&r.left>=-1&&r.right<=item.width+1;});
            for(const button of controls.filter(control=>control.tagName==='BUTTON')) {
              button.scrollIntoView({block:'nearest'});
              const box=button.getBoundingClientRect(),next=button.nextElementSibling?.getBoundingClientRect(),label=button.getAttribute('aria-label')||button.textContent.trim();
              const walker=doc.createTreeWalker(button,4);let node;
              while(node=walker.nextNode())if(node.textContent.trim()) {
                const range=doc.createRange();range.selectNodeContents(node);
                for(const text of range.getClientRects())if(text.left<box.left-1||text.right>box.right+1||text.top<box.top-1||text.bottom>box.bottom+1||(next&&text.bottom>next.top+1))textFailures.push(label);
              }
              if(['Copy terminal output','Clear terminal display'].includes(label))textButtons.push({label,width:box.width,height:box.height});
            }
            const connection=panel.querySelector('.session-connection dl');
            const connectionSummary=panel.querySelector('.session-connection > summary');
            const diagnosticsSummary=panel.querySelector('.session-diagnostics > summary');
            const nativeConnectionMarker=!connectionSummary||(!connectionSummary.querySelector('svg')&&
              doc.defaultView.getComputedStyle(connectionSummary).display===doc.defaultView.getComputedStyle(diagnosticsSummary).display);
            const connectionLines=item.pi&&connection?[...connection.querySelectorAll('dd')].filter(node=>node.textContent.startsWith('/Users/')||node.textContent==='${piConnection.agent_session_id}').map(node=>{
              const range=doc.createRange();range.selectNodeContents(node);return range.getClientRects().length;
            }):[];
            menu.open=false;return {accessible,textFailures:[...new Set(textFailures)],textButtons,nativeConnectionMarker,connectionLines,width:rect.width,height:rect.height,left:rect.left,right:rect.right};})}); };
      frame.srcdoc = item.html; document.body.append(frame);
    }))).then(results => { document.getElementById('result').textContent = JSON.stringify(results); });`;
    const file = join(directory, 'header.html');
    writeFileSync(file, `<pre id="result"></pre><script>${script}</script>`);
    const results = await new Promise((resolve, reject) => {
      const child = spawn(chrome, ['--headless', '--disable-gpu', '--disable-background-networking','--use-mock-keychain','--disable-features=DialMediaRouteProvider', '--no-first-run', '--no-default-browser-check', '--user-data-dir=' + join(directory, 'profile'), '--dump-dom', '--virtual-time-budget=1000', pathToFileURL(file).href], {stdio: ['ignore', 'pipe', 'pipe']});
      let output = '', completed, failure;
      const timeout = setTimeout(() => { failure = new Error('Chrome layout completion timed out'); child.kill('SIGKILL'); }, 15000);
      child.stdout.on('data', chunk => {
        output += chunk;
        if (output.length > 4 * 1024 * 1024) { failure = new Error('Chrome output exceeded limit'); child.kill('SIGKILL'); return; }
        if (!completed && output.includes('</html>')) {
          try {
            completed = JSON.parse(output.match(/<pre id="result">([^<]+)<\/pre>/)?.[1] ?? 'null');
            if (completed?.length !== cases.length) throw new Error('Incomplete browser layout results');
          } catch (error) { failure = error; }
          // The fixture owns this headless process; close only after a complete DOM report.
          child.kill('SIGTERM');
        }
      });
      child.stderr.resume();
      child.on('error', error => { clearTimeout(timeout); reject(error); });
      child.on('close', () => { clearTimeout(timeout); if (failure || !completed) reject(failure ?? new Error('Chrome exited without layout results')); else resolve(completed); });
    });
    assert.equal(results?.length, cases.length, 'all browser fixtures rendered');
    console.log(JSON.stringify(results));
    for (const value of results) {
      assert.equal(value.defaultLayoutButtons,0,`${value.name}: no default layout button strip`);
      assert.ok(value.layoutHeight<=36,`${value.name}: compact layout summary`);
      assert.ok(value.menus.every(menu=>menu.accessible && menu.height<=560 && menu.left>=0 && menu.right<=cases.find(item=>item.name===value.name).width+1),`${value.name}: bounded menus ${JSON.stringify(value.menus)}`);
      if(cases.find(item=>item.name===value.name).pi){
        const lines=value.menus.flatMap(menu=>menu.connectionLines);
        assert.equal(lines.length,2,'both long Pi fields are present');
        assert.ok(lines.every(count=>count>=1&&count<=4),`Pi path and ID should wrap to at most four lines, got ${lines}`);
        assert.ok(value.menus.every(menu=>menu.nativeConnectionMarker),'connection and diagnostics use the same native disclosure marker');
      }
      assert.deepEqual(value.menus.flatMap(menu=>menu.textFailures),[],`${value.name}: menu text stays inside its button and clear of the next item`);
      const textButtons=value.menus.flatMap(menu=>menu.textButtons);
      assert.equal(textButtons.length,2,`${value.name}: both formerly small icon controls rendered`);
      assert.ok(textButtons.every(button=>button.width>=140),`${value.name}: text actions use menu width ${JSON.stringify(textButtons)}`);
      assert.deepEqual(value.secondary, [], `${value.name}: secondary actions belong in a closed menu`);
      assert.ok(value.height <= 120, `${value.name}: header takes ${value.height}px of 760px`);
      assert.ok(value.gitHeight <= 20 && (value.gitWidth === 0 || value.gitWidth >= 100), `${value.name}: Git collapsed to ${value.gitWidth} x ${value.gitHeight}`);
      assert.deepEqual(value.inaccessible, [], `${value.name}: controls remain visible inside header`);
    }
  } finally { rmSync(directory, {recursive: true, force: true}); }
});

test('the workspace Git lookup follows the actual local session directory and excludes SSH',()=>{
 const text=source.getFullText();
 const path=text.match(/const gitProjectPath = ([^;]+);/)?.[1];
 assert.ok(path);
 const getPath=new Function('session','currentProject','activeProject','return '+path);
 assert.equal(getPath({cwd:'/repo/worktree'},{path:'/repo'},'/last'),'/repo/worktree');
 assert.equal(getPath({cwd:'/repo/remote',ssh:{}},{path:'/repo'},'/last'),'');
 assert.equal(getPath(null,{path:'/repo'},'/last'),'/repo');
 assert.match(viewbar.getText(source),/workspace-branch[^>]*>[\s\S]*visibleGitContext\.branch/);
 const scopedPath=text.match(/const requestedProjectToolsPath=([^;]+);/)?.[1];
 assert.ok(scopedPath);
 const getRequestedPath=new Function('projectToolsRequest','gitProjectPath','gitOwner','return '+scopedPath);
 assert.equal(getRequestedPath({directory:'/repo/one',owner:2,path:'/repo/one'},'/repo/two',2),'');
 assert.equal(getRequestedPath({directory:'/repo/two',owner:1,path:'/repo/two'},'/repo/two',2),'');
 assert.equal(getRequestedPath({directory:'/repo/two',owner:2,path:'/repo/two'},'/repo/two',2),'/repo/two');
});

test('sidebar shows the current Agent phase in text and keeps ended phases historical',()=>{
 const render=(status,phase='working',integration='connected')=>markup(true,false,false,false,false,null,false,[{summary:{session_id:'fixture',mode:'interactive',adapter:'codex'},status,agent:{phase,integration,unread_count:2},started_at:0}]);
 for(const [status,phase,label] of [['running','working','Working'],['starting','idle','Starting'],['running','needs_permission','Permission required'],['needs_attention','needs_attention','Response ready · may continue']]){
  const html=render(status,phase);assert.match(html,new RegExp('<small[^>]*>'+label+'</small>'));assert.match(html,/2 unread/);
 }
 assert.match(render('running','working','connecting'),/<small[^>]*>Awaiting trusted hook<\/small>/);
 assert.match(render('running','working','unavailable'),/<small[^>]*>Integration unavailable<\/small>/);
 assert.doesNotMatch(render('running','unknown'),/<small[^>]*>Round status unknown<\/small>/);
 for(const status of ['stopped','failed','succeeded'])assert.doesNotMatch(render(status),/<small[^>]*>Working<\/small>/);
});

test('both native windows admit a 720 by 600 side-by-side workspace',()=>{
 const config=JSON.parse(rawReadFileSync(new URL('../src-tauri/tauri.conf.json',import.meta.url),'utf8'));assert.equal(config.app.windows[0].minWidth,720);assert.equal(config.app.windows[0].minHeight,600);
 const windows=rawReadFileSync(new URL('../src-tauri/src/desktop_windows.rs',import.meta.url),'utf8');assert.match(windows,/\.min_inner_size\(720\.0, 600\.0\)/);
});
