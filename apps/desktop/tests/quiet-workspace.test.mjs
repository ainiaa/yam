// Jeff.Liu. Workspace actions stay keyboard reachable.
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import ts from 'typescript';
const source=readFileSync(new URL('../src/App.tsx',import.meta.url),'utf8'),css=readFileSync(new URL('../src/App.css',import.meta.url),'utf8');
test('session ellipsis is keyboard reachable and uses the existing menu with two group separators',()=>{
 const ast=ts.createSourceFile('App.tsx',source,ts.ScriptTarget.Latest,true,ts.ScriptKind.TSX);let menu;function visit(n){if(ts.isJsxElement(n)&&n.openingElement.tagName.getText(ast)==='details'&&n.openingElement.getText(ast).includes('session-context-menu'))menu=n;ts.forEachChild(n,visit);}visit(ast);assert.ok(menu);const raw=menu.getText(ast);assert.match(raw,/session-menu-trigger/);assert.match(raw,/Actions for session/);assert.doesNotMatch(raw,/tabIndex=\{-1\}/);assert.match(raw,/desktop-menu/);assert.equal((raw.match(/role="separator"/g)||[]).length,2);assert.match(raw,/beginSessionDeletion\(record\)/);assert.match(css,/session-item:focus-within/);assert.match(css,/session-menu-trigger[^}]*opacity/);
});
test('project and session confirmations share structure and deletion recovery is collapsed',()=>{
 assert.equal((source.match(/confirmation-dialog/g)||[]).length,2);assert.match(source,/aria-describedby="project-delete-description"/);assert.match(source,/<details className="confirmation-details">/);assert.match(css,/\.confirmation-dialog \.dialog-actions/);
});
