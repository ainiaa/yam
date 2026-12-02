import {englishUiRead} from './fixtures/english-ui-source.mjs';
import './fixtures/i18n-test-init.mjs';
import {resolveAppShortcut,defaultAppShortcuts,loadAppShortcuts,validateAppShortcuts,saveAppShortcuts} from '../src/app-shortcuts.ts';
import assert from 'node:assert/strict';import {test} from 'node:test';import fs from 'node:fs';import ts from 'typescript';
import {terminalFindShortcut} from '../src/terminal-find.ts';import {terminalZoomShortcut} from '../src/terminal-settings.ts';import {shortcutAction,defaultShortcuts} from '../src/agent-events.ts';import {paletteShortcut} from '../src/command-palette.ts';
const tree=ts.createSourceFile('App.tsx',englishUiRead(fs.readFileSync,new URL('../src/App.tsx',import.meta.url),'utf8'),ts.ScriptTarget.Latest,true,ts.ScriptKind.TSX);
function actual(names,values){const parts=[];function walk(n){if(ts.isFunctionDeclaration(n)&&names.includes(n.name?.text))parts.push(n.getText(tree));ts.forEachChild(n,walk);}walk(tree);return new Function(...Object.keys(values),ts.transpile(parts.join('\n'),{target:ts.ScriptTarget.ES2022})+';return {'+names.map(n=>n+':typeof '+n+'==="function"?'+n+':null').join(',')+'};')(...Object.values(values));}
class Target{constructor(kind){this.kind=kind;}closest(s){if(s==='.xterm-helper-textarea')return this.kind==='terminal'?this:null;if(s==='[data-shortcuts]')return null;return this.kind==='field'&&s.includes('input')?this:null;}}
function keyboard(change={}){const calls=[],view={ready:true,disposed:false,instance:{focus:()=>calls.push('focus')},find:{open:()=>calls.push('find'),close:()=>calls.push('close')}},values={conversationOpenRef:{current:false},Element:Target,resolveAppShortcut,shortcutsRef:{current:defaultAppShortcuts(true)},navigator:{platform:'MacIntel'},document:{querySelector:()=>null},shortcuts:defaultShortcuts,shortcutAction,paletteShortcut,terminalZoomShortcut,terminalFindShortcut,sessionId:{current:'s-a'},terminalViews:{current:{get:()=>view}},terminalHasInputFocus:()=>true,terminalPaneVisible:()=>true,focusTerminalPaneDirection:d=>calls.push(['direction',d]),toggleTerminalPaneZoom:()=>calls.push('panezoom'),terminal:{current:{focus:()=>calls.push('focus')}},...change};const callbacks=actual(['handleShortcut','openTerminalFind','closeTerminalFind'],values);const fire=extra=>callbacks.handleShortcut({key:'f',metaKey:true,ctrlKey:false,shiftKey:false,altKey:false,repeat:false,isComposing:false,keyCode:70,target:new Target('terminal'),preventDefault:()=>calls.push('prevent'),stopPropagation:()=>calls.push('stop'),...extra});return{calls,view,callbacks,fire};}
test('A06 actual App Cmd/Ctrl F opens selected visible ready terminal, fields modal IME retained',()=>{
 const app=keyboard();app.fire();assert.deepEqual(app.calls,['prevent','stop','find']);const linux=keyboard({navigator:{platform:'Linux'}});linux.fire({metaKey:false,ctrlKey:true});assert.deepEqual(linux.calls,['prevent','stop','find']);
 for(const change of [{isComposing:true},{repeat:true},{keyCode:229},{metaKey:false},{altKey:true},{target:new Target('field')}]){const a=keyboard();a.fire(change);assert.deepEqual(a.calls,[]);}
 for(const options of [{document:{querySelector:()=>({})}},{terminalPaneVisible:()=>false},{terminalViews:{current:{get:()=>({ready:false})}}},{sessionId:{current:null}}]){const a=keyboard(options);a.fire();assert.deepEqual(a.calls,[]);}
});
test('A06 close restores input only same visible ready view without claimed modal focus',()=>{
 const a=keyboard();assert.equal(typeof a.callbacks.closeTerminalFind,'function');a.callbacks.closeTerminalFind(a.view,'s-a');assert.deepEqual(a.calls,['close','focus']);
 for(const options of [{document:{querySelector:()=>({})}},{sessionId:{current:'s-other'}},{terminalPaneVisible:()=>false}]){const a=keyboard(options);a.callbacks.closeTerminalFind(a.view,'s-a');assert.deepEqual(a.calls,['close']);}
});

test('A06 actual find component Enter previous Escape composition and separate log search',()=>{
 const text=englishUiRead(fs.readFileSync,new URL('../src/TerminalFind.tsx',import.meta.url),'utf8'),tree=ts.createSourceFile('TerminalFind.tsx',text,ts.ScriptTarget.Latest,true,ts.ScriptKind.TSX);const declaration=tree.statements.find(n=>ts.isFunctionDeclaration(n)&&n.name?.text==='TerminalFindBar');assert.ok(declaration);
 const calls=[],React={createElement:(type,props,...children)=>({type,props:props??{},children})},bindings={React,useState:v=>[v,()=>{}],useRef:v=>({current:v}),useEffect:()=>{}};
 const render=new Function(...Object.keys(bindings),ts.transpile(declaration.getText(tree).replace('export ',''),{target:ts.ScriptTarget.ES2022,jsx:ts.JsxEmit.React})+';return TerminalFindBar;')(...Object.values(bindings));const controller={state:{query:'hello',count:2,index:0,regex:false,caseSensitive:false},setQuery:q=>calls.push(['query',q]),navigate:d=>calls.push(['navigate',d]),setOptions:o=>calls.push(['options',o])};
 const nodes=[];function walk(n){if(n&&typeof n==='object'){nodes.push(n);for(const c of n.children??[])Array.isArray(c)?c.forEach(walk):walk(c);}}walk(render({controller,onClose:()=>calls.push('close'),onLogSearch:()=>calls.push('logs')}));const input=nodes.find(n=>n.type==='input'&&n.props['aria-label']==='Find in terminal');assert.ok(input,'Accessible find field exists');assert.equal(input.props.autoCorrect,'off','terminal queries must not be rewritten by macOS on blur');assert.equal(input.props.autoCapitalize,'none');assert.equal(input.props.spellCheck,false);
 const event={key:'Enter',shiftKey:false,nativeEvent:{isComposing:false},isComposing:false,keyCode:13,repeat:false,preventDefault(){},stopPropagation(){}};input.props.onKeyDown(event);input.props.onKeyDown({...event,shiftKey:true});input.props.onKeyDown({...event,key:'Escape'});input.props.onKeyDown({...event,nativeEvent:{isComposing:true}});assert.deepEqual(calls,[['navigate',1],['navigate',-1],'close']);
 calls.length=0;controller.state.busy=true;input.props.onKeyDown(event);input.props.onKeyDown({...event,shiftKey:true});assert.deepEqual(calls,[],'Pending search Enter and Shift Enter cannot navigate');controller.state.busy=false;input.props.onCompositionStart();input.props.onChange({target:{value:'中'}});assert.deepEqual(calls,[]);input.props.onCompositionEnd({currentTarget:{value:'中文'}});assert.deepEqual(calls,[['query','中文']]);const logs=nodes.find(n=>n.type==='button'&&n.children.includes('Search saved logs'));assert.ok(logs);logs.props.onClick();assert.equal(calls.at(-1),'logs');
});

test('Cmd F and visible Find action work after toolbar focus without loosening zoom focus',()=>{const a=keyboard({terminalHasInputFocus:()=>false});a.fire({target:new Target('toolbar')});assert.deepEqual(a.calls,['prevent','stop','find']);a.calls.length=0;a.callbacks.openTerminalFind();assert.deepEqual(a.calls,['find']);});

test('R3B reader focus prevents opening hidden terminal find',()=>{const a=keyboard({conversationOpenRef:{current:true}});a.callbacks.openTerminalFind();assert.deepEqual(a.calls,[]);});
test('conversation Cmd F has its own target even when the terminal view is hidden',()=>{
 const actions=[],a=keyboard({conversationOpenRef:{current:true},terminalPaneVisible:()=>false,openConversationFind:()=>actions.push('conversation')});
 a.fire({target:new Target('toolbar')});
 assert.deepEqual(a.calls,['prevent','stop']);assert.deepEqual(actions,['conversation']);
});

test('B03b actual shortcuts move spatially and built-in zoom wins configured Enter without stealing TUI keys',()=>{
 const mac=keyboard();mac.fire({key:'ArrowRight',altKey:true});assert.deepEqual(mac.calls,['prevent','stop',['direction','right']]);
 const linux=keyboard({navigator:{platform:'Linux'}});linux.fire({key:'ArrowUp',metaKey:false,ctrlKey:true,altKey:true,shiftKey:true});assert.deepEqual(linux.calls,['prevent','stop',['direction','up']]);
 const zoom=keyboard({shortcuts:{...defaultShortcuts,attention:'Enter'}});zoom.fire({key:'Enter',shiftKey:true});assert.deepEqual(zoom.calls,['prevent','stop','panezoom']);
 for(const extra of [{isComposing:true},{repeat:true},{keyCode:229},{ctrlKey:true},{shiftKey:true},{target:new Target('field')},{metaKey:false}]){const h=keyboard();h.fire({key:'ArrowRight',altKey:true,...extra});assert.deepEqual(h.calls,[]);}
 for(const event of [{key:'ArrowLeft',metaKey:false},{key:'d',metaKey:false,ctrlKey:true},{key:'Enter',shiftKey:true,altKey:true}]){const h=keyboard();h.fire(event);assert.deepEqual(h.calls,[]);}
 const modal=keyboard({document:{querySelector:()=>({})}});modal.fire({key:'Enter',shiftKey:true});assert.deepEqual(modal.calls,[]);
});
