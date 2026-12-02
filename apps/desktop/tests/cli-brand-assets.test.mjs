// Author: Jeff.Liu. Verify the real Vite output can load CLI marks under Tauri img-src.
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import test from 'node:test';
import {fileURLToPath} from 'node:url';
import {build} from 'vite';

test('production bundles CLI marks as same-origin files for the desktop WebView',async()=>{
 const root=fileURLToPath(new URL('..',import.meta.url));
 const component=fileURLToPath(new URL('../src/SessionCliIcon.tsx',import.meta.url));
 const entry='virtual:cli-brand-assets-test';
 const built=await build({root,logLevel:'silent',publicDir:false,plugins:[{
  name:'cli-brand-assets-test',
  resolveId(id){if(id===entry)return '\0'+entry;},
  load(id){if(id==='\0'+entry)return `import {SessionCliIcon} from ${JSON.stringify(component)}; globalThis.cliBrandFixture=SessionCliIcon;`;},
 }],build:{write:false,rollupOptions:{input:entry}}});
 const output=(Array.isArray(built)?built:[built]).flatMap(result=>result.output);
 const marks=['antigravity.svg','claude.png','codex-dark.png','codex-light.png','dsh.svg','gemini.svg','omp.svg','opencode-dark.svg','opencode-light.svg','pi.svg'];
 const chunk=output.find(asset=>asset.type==='chunk'&&asset.isEntry);
 assert.ok(chunk);
 for(const name of marks){
  const asset=output.find(item=>item.type==='asset'&&item.names.includes(name));
  assert.ok(asset,`${name} must be emitted instead of inlined`);
  assert.ok(chunk.code.includes(asset.fileName),`${name} must be referenced by its emitted URL`);
  assert.deepEqual(Buffer.from(asset.source),readFileSync(new URL(`../src/assets/cli/${name}`,import.meta.url)));
 }
 assert.doesNotMatch(chunk.code,/data:image\/(?:svg\+xml|png)/);
});
