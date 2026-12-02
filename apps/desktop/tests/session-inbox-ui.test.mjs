// Jeff.Liu. Inbox rows and actions exercise the production components without launching the desktop app.
import {readFileSync} from 'node:fs';
import assert from 'node:assert/strict';
import {test} from 'node:test';
import ts from 'typescript';
import React from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import {captureAttention} from '../src/attention-actions.ts';

function component(name, bindings) {
 const source = ts.createSourceFile(name+'.tsx',readFileSync(new URL('../src/'+name+'.tsx',import.meta.url),'utf8'),ts.ScriptTarget.Latest,true,ts.ScriptKind.TSX);
 const declaration = source.statements.find(node=>ts.isFunctionDeclaration(node)&&node.name?.text===name);
 const {outputText} = ts.transpileModule(declaration.getText(source).replace(/^export /,''),{compilerOptions:{jsx:ts.JsxEmit.React}});
 return new Function('React','t',...Object.keys(bindings),outputText+';return '+name)(React,value=>value,...Object.values(bindings));
}
const Icon=()=>null;
const AttentionCard=component('AttentionCard',{captureAttention,ChevronRight:Icon,Check:Icon});
const SessionInbox=component('SessionInbox',{AttentionCard});
const fixture=(id,kind,current=false,read=false,revision=1)=>({
 session:{summary:{session_id:id,title:id,cwd:'/worktree/'+id},status:'running'},
 receipt:{id:id+'-'+revision,turn_id:'turn',revision,kind,read,error:null},current,
});
const elements=element=>React.isValidElement(element)
 ? [element,...React.Children.toArray(element.props.children).flatMap(elements)] : [];
const noAction=()=>assert.fail('rendering the inbox does not perform an action');

test('the list shows every loaded notification directly and keeps an approval visible after reading',()=>{
 const items=[
  fixture('alpha','response_finished'),fixture('alpha','response_finished',false,true,2),
  fixture('waiting','needs_permission',true,true),fixture('historical','needs_permission'),
 ];
 const markup=renderToStaticMarkup(React.createElement(SessionInbox,{items,titleFor:s=>s.title,onOpen:noAction,onMarkRead:noAction}));
 assert.equal((markup.match(/class="inbox-notice"/g)||[]).length,4);
 assert.equal((markup.match(/data-unread="true"/g)||[]).length,2);
 assert.ok(markup.indexOf('Pending approvals')<markup.indexOf('Notifications'));
 assert.doesNotMatch(markup,/<details/);
 assert.match(markup,/\/worktree\/alpha/);
 assert.doesNotMatch(markup,/>Approve<|>Reject</);
});

test('opening a row passes the exact receipt identity and owner proof',()=>{
 const pending=fixture('waiting','needs_permission',true,true);
 const old=fixture('waiting','needs_permission',false,false,2);
 const calls=[];
 const rows=elements(SessionInbox({items:[old,pending],titleFor:s=>s.title,onOpen:(...args)=>calls.push(args),onMarkRead:noAction})).filter(node=>node.type===AttentionCard);
 assert.equal(rows.length,2);
 rows.forEach(row=>elements(AttentionCard(row.props)).find(node=>node.props.className==='inbox-notice-open').props.onClick());
 assert.deepEqual(calls,[[pending.session,pending.receipt,true],[old.session,old.receipt,false]]);
});

test('single read and review are independent actions for the exact row',()=>{
 const response=fixture('completed','response_finished');
 const approval=fixture('approval','needs_permission',true);
 const calls=[];
 const rows=elements(SessionInbox({
  items:[response,approval],titleFor:s=>s.title,onOpen:noAction,
  onMarkRead:(...args)=>calls.push(['read',...args]),onReviewChanges:(...args)=>calls.push(['review',...args]),
 })).filter(node=>node.type===AttentionCard);
 assert.equal(rows[0].props.onReviewChanges,undefined);
 const buttons=elements(AttentionCard(rows[1].props)).filter(node=>node.type==='button');
 buttons.find(node=>node.props['aria-label']==='Mark as read').props.onClick();
 buttons.find(node=>node.props.children==='Review task changes').props.onClick();
 assert.deepEqual(calls,[['read',response.session,response.receipt,false],['review',response.session,response.receipt,false]]);
});
