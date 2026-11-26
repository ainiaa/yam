// Author: Jeff.Liu.
import assert from 'node:assert/strict';
import {existsSync,readFileSync} from 'node:fs';
import {test} from 'node:test';
import ts from 'typescript';

function renderAbout(openProject){
 const path=new URL('../src/AboutDialog.tsx',import.meta.url);
 assert.ok(existsSync(path),'the native menu needs an About panel');
 const source=ts.createSourceFile('AboutDialog.tsx',readFileSync(path,'utf8'),ts.ScriptTarget.Latest,true,ts.ScriptKind.TSX);
 const content=source.statements.filter(node=>!ts.isImportDeclaration(node)).map(node=>node.getText(source).replace(/^export /,'')).join('\n');
 const js=ts.transpileModule(content,{compilerOptions:{target:ts.ScriptTarget.ES2022,jsx:ts.JsxEmit.React}}).outputText;
 const React={createElement:(type,props,...children)=>({type,props,children:children.flat(Infinity)})};
 let state=false,closed=0;
 const ref={current:{close:()=>closed++}};
 const bindings={React,useState:()=>[state,value=>{state=value;}],version:'0.1.13',brand:'/fixture/yam.png',t:value=>value,X:'x',Github:'github',ArrowUpRight:'external'};
 const About=new Function(...Object.keys(bindings),js+';return AboutDialog;')(...Object.values(bindings));
 const view=()=>About({dialogRef:ref,openProject});
 return {view,closed:()=>closed};
}
const flatten=node=>node&&typeof node==='object'?[node,...node.children.flatMap(flatten)]:[];

test('About displays the installed source version, YAM identity and a clickable repository address',async()=>{
 const opened=[],fixture=renderAbout(async url=>opened.push(url));
 const view=fixture.view(),rows=flatten(view);
 assert.equal(view.props['aria-label'],'About YAM');
 assert.ok(rows.some(node=>node.type==='img'&&node.props.src==='/fixture/yam.png'));
 assert.ok(rows.some(node=>node.children.includes('0.1.13')));
 assert.ok(rows.some(node=>node.children.includes('Jeff.Liu')));
 const link=rows.find(node=>node.type==='a');
 assert.equal(link.props.href,'https://github.com/ainiaa/yam');
 assert.ok(flatten(link).some(node=>node.children.includes(link.props.href)));
 let prevented=false;
 await link.props.onClick({preventDefault:()=>{prevented=true;}});
 assert.equal(prevented,true);
 assert.deepEqual(opened,[link.props.href]);
 rows.find(node=>node.type==='button'&&node.props['aria-label']==='Close').props.onClick();
 assert.equal(fixture.closed(),1);
});

test('About displays a local error while retaining the repository address on opener failure',async()=>{
 const fixture=renderAbout(async()=>{throw Error('fixture error');});
 const link=flatten(fixture.view()).find(node=>node.type==='a');
 await link.props.onClick({preventDefault(){}});
 let view=fixture.view();
 assert.ok(flatten(view).some(node=>node.props?.role==='alert'));
 assert.ok(flatten(view).some(node=>node.type==='a'&&node.props.href===link.props.href));
 view.props.onClose();
 view=fixture.view();
 assert.ok(!flatten(view).some(node=>node.props?.role==='alert'));
});
