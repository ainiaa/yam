// Author: Jeff.Liu.
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {piUsesNativeCodexQuota,quotaWindowLabel,usesNativeCodexQuota} from '../src/subscription-quota.ts';

test('subscription quota stays bound to the local official Codex connection',()=>{
 const direct={adapter:'codex',extra_args:''};
 const pi={adapter:'pi',extra_args:''};
 const routed={...direct,codex:{route:{}}};
 assert.equal(usesNativeCodexQuota(direct,false),true);
 assert.equal(usesNativeCodexQuota({...direct,provider:{}},false),false);
 assert.equal(usesNativeCodexQuota({...direct,extra_args:'--oss'},false),false);
 assert.equal(usesNativeCodexQuota({...direct,env_refs:{CODEX_HOME:'other'}},false),false);
 assert.equal(usesNativeCodexQuota(routed,false),false);
 assert.equal(usesNativeCodexQuota(pi,false),false);
 assert.equal(usesNativeCodexQuota(pi,true),true);
 assert.equal(usesNativeCodexQuota({adapter:'omp'},true),false);
});

test('quota presentation handles returned periods without assuming two fixed windows',()=>{
 assert.equal(quotaWindowLabel(300),'5 hours');
 assert.equal(quotaWindowLabel(10080),'7 days');
 assert.equal(quotaWindowLabel(90),'90 minutes');
 assert.equal(quotaWindowLabel(null),'Usage window');
});

test('Pi prefers the selected or observed channel over mixed routing defaults',()=>{
 const native='yam-codex/sol',paid='company/sol';
 const state={mode:{enabled:true,nativeModel:null},preferences:{model:'auto'},config:{small:native,strong:paid},target:null,actual:null};
 assert.equal(piUsesNativeCodexQuota(state),true);
 assert.equal(piUsesNativeCodexQuota({...state,actual:{model:paid}}),false);
 assert.equal(piUsesNativeCodexQuota({...state,preferences:{model:paid},actual:{model:native}}),false);
 assert.equal(piUsesNativeCodexQuota({...state,mode:{enabled:false,nativeModel:native}}),true);
 assert.equal(piUsesNativeCodexQuota({...state,mode:{enabled:false,nativeModel:'openai-codex/sol'}}),false);
 assert.equal(piUsesNativeCodexQuota(null),false);
});
