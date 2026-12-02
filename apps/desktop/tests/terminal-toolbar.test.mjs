import {englishUiRead} from './fixtures/english-ui-source.mjs';
import './fixtures/i18n-test-init.mjs';
// Author: Jeff.Liu. Execute actual App JSX and callbacks.
import {test} from 'node:test';import assert from 'node:assert/strict';import fs from 'node:fs';import ts from 'typescript';
const file=ts.createSourceFile('App.tsx',englishUiRead(fs.readFileSync,new URL('../src/App.tsx',import.meta.url),'utf8'),ts.ScriptTarget.Latest,true,ts.ScriptKind.TSX);
function find(predicate){let result;function visit(n){if(!result&&predicate(n))result=n;ts.forEachChild(n,visit);}visit(file);assert.ok(result,'Actual JSX required');return result;}
const attr=(node,name)=>node.attributes?.properties?.find(a=>ts.isJsxAttribute(a)&&a.name.text===name)?.initializer;
function element(className){return find(n=>ts.isJsxElement(n)&&attr(n.openingElement,'className')?.text===className);}
const React={Fragment:'fragment',createElement:(type,props,...children)=>({type,props:{...props,children:children.flat(Infinity)}})};
function render(node,extra={}){const base={Date,t:globalThis.t,conversationOpen:false,conversationVisible:false,hasConversationView:false,React,Object,session:null,isRunning:false,recovery:{canRunAgain:false},historyOverview:{failed_receipts:0},notificationsPaused:false,notificationError:null,shortcuts:{},terminalViews:{current:{get:()=>null}},canContinue:false,showScrollControl:false,scrollView:null,agentPhase:'idle',...extra};const values=new Proxy(base,{has:()=>true,get:(o,k)=>k===Symbol.unscopables?undefined:k in o?o[k]:String(k)[0]===String(k)[0].toUpperCase()?String(k):()=>{}});const js=ts.transpileModule('const value='+node.getText(file),{compilerOptions:{target:ts.ScriptTarget.ESNext,jsx:ts.JsxEmit.React}}).outputText;return new Function('values','with(values){'+js+';return value;}')(values);}
const nodes=n=>[n,...(n?.props?.children??[]).flatMap(c=>c&&typeof c==='object'?nodes(c):[])];
test('More actions contains log search and command palette and closes on action and Escape',()=>{const calls=[];const tree=render(element('toolbar'),{setLogSearchOpen:v=>calls.push(['logs',v]),openCommandPalette:()=>calls.push('palette')});const menu=nodes(tree).find(n=>n.type==='details');assert.ok(menu,'Native More actions menu');const summary=nodes(menu).find(n=>n.type==='summary');assert.equal(summary.props['aria-label'],'More actions');
 for(const label of ['Search session logs','Command palette']){assert.ok(!tree.props.children.some(n=>n?.props?.['aria-label']===label),'Action is not a direct toolbar child');const button=nodes(menu).find(n=>n.props?.['aria-label']===label);assert.ok(button);const details={open:true};button.props.onClick({currentTarget:{closest:()=>details}});assert.equal(details.open,false);}
 assert.deepEqual(calls,[['logs',true],'palette']);const details={open:true};let focused=0;details.querySelector=()=>({focus:()=>focused++});menu.props.onKeyDown({key:'Escape',currentTarget:details,preventDefault(){},stopPropagation(){}});assert.equal(details.open,false);assert.equal(focused,1);
});
test('visible Find button dispatches and respects ready current view',()=>{for(const view of [null,{ready:false},{ready:true,disposed:true},{ready:true,disposed:false}]){const calls=[];const tree=render(element('terminal-tools'),{session:{launch:{}},scrollView:view,openTerminalFind:()=>calls.push('find')});const button=nodes(tree).find(n=>n.props?.['aria-label']==='Find in terminal');assert.ok(button);assert.equal(button.props.disabled,!view?.ready||!!view?.disposed);button.props.onClick();assert.deepEqual(calls,['find']);}});
test('visible Find searches conversation even when the terminal is unavailable',()=>{
 const calls=[];
 const tree=render(element('terminal-tools'),{session:{launch:{}},conversationVisible:true,hasConversationView:true,scrollView:null,openConversationFind:()=>calls.push('messages'),openTerminalFind:()=>calls.push('terminal')});
 const button=nodes(tree).find(n=>n.props?.['aria-label']==='Find in conversation');
 assert.ok(button);assert.equal(button.props.disabled,false);button.props.onClick();assert.deepEqual(calls,['messages']);
});
test('project icon tracks the same expanded state as accessibility',()=>{for(const expanded of [false,true]){const tree=render(element('project-toggle'),{expanded,project:{path:'/p',name:'P',sessions:[]}});assert.equal(tree.props['aria-expanded'],expanded);assert.ok(nodes(tree).some(n=>n.type===(expanded?'FolderOpen':'Folder')));assert.ok(!nodes(tree).some(n=>n.type===(expanded?'Folder':'FolderOpen')));}});
