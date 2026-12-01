/** Real-browser IndexedDB/WebCrypto regression checks. npm install --no-save playwright, then node tests/offline_client.mjs. */
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {readFile} from 'node:fs/promises';
import {resolve,dirname} from 'node:path';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {createRequire} from 'node:module';
const require=createRequire(import.meta.url);
let playwright;if(!process.argv.includes('--node')){try{playwright=require(process.env.PLAYWRIGHT_MODULE || 'playwright');}catch{playwright=require('/opt/codex/cua_node/lib/node_modules/playwright');}}
const root=resolve(dirname(fileURLToPath(import.meta.url)),'..');
const server=createServer(async(req,res)=>{if(/^\/[a-z][a-z0-9-]*\.js$/.test(req.url)){res.setHeader('Content-Type','application/javascript');res.end(await readFile(resolve(root,'public/assets/ppms'+req.url)));}else{res.setHeader('Content-Type','text/html');res.end('<!doctype html><title>PPMS offline regression</title>');}});
await new Promise(r=>server.listen(0,'127.0.0.1',r));
let browser;
try{
  const executablePath=process.env.CHROMIUM_PATH || undefined;
  let page;
  if(process.argv.includes('--node')) {
    const fake=require(process.env.FAKE_INDEXEDDB_MODULE || 'fake-indexeddb');
    globalThis.indexedDB=fake.indexedDB;globalThis.IDBKeyRange=fake.IDBKeyRange;
  } else {
    browser=await playwright.chromium.launch({headless:true,executablePath,args:['--no-sandbox','--no-proxy-server','--host-resolver-rules=MAP ppms-uuid.test 127.0.0.1']});
    page=await browser.newPage();await page.goto(`http://127.0.0.1:${server.address().port}`);
  }
  const run=async(moduleUrl)=>{
    // Exercise the full durable queue with the compatibility path. The separate
    // UUID suite and unmodified application contexts also verify native support.
    Object.defineProperty(crypto,'randomUUID',{configurable:true,value:undefined});
    const {OfflineStore,SyncEngine,mergeProjection,isUnattemptedReconciliation}=await import(moduleUrl);
    const tests=[];const check=(name,value)=>{if(!value)throw new Error(name);tests.push(name);};
    const rejects=async(name,work,code)=>{try{await work();throw new Error(name+' did not reject');}catch(e){if(e.code!==code)throw e;tests.push(name);}};
    const uuidV4=/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
    check('UUID compatibility is exercised with native randomUUID unavailable',typeof crypto.randomUUID==='undefined' && typeof crypto.getRandomValues==='function');
    const grantFor=context=>({kind:'author',userId:context.userId,ppmFormId:context.ppmFormId,deviceId:context.deviceId,leaseVersion:context.leaseVersion,issuedAt:Math.floor(Date.now()/1000),expiresAt:Math.floor(Date.now()/1000)+3600,authorProof:'fixture-signed-grant'});
    const authorize=async(store,context)=>{context.grant=grantFor(context);await store.put('grants',context.ppmFormId,context.grant);};
    // A real version-1 vault with an eight-character passphrase must upgrade without losing work.
    const legacyUser='legacy-vault',legacySecret='oldeight',legacyEncoder=new TextEncoder(),legacySalt=crypto.getRandomValues(new Uint8Array(16));
    const legacyMaterial=await crypto.subtle.importKey('raw',legacyEncoder.encode(legacySecret),'PBKDF2',false,['deriveKey']);
    const legacyKey=await crypto.subtle.deriveKey({name:'PBKDF2',hash:'SHA-256',salt:legacySalt,iterations:600000},legacyMaterial,{name:'AES-GCM',length:256},false,['encrypt','decrypt']);
    const base64=value=>btoa(String.fromCharCode(...new Uint8Array(value)));
    const legacyEncrypt=async(value,aad)=>{const iv=crypto.getRandomValues(new Uint8Array(12));return{iv:base64(iv),data:base64(await crypto.subtle.encrypt({name:'AES-GCM',iv,additionalData:legacyEncoder.encode(aad)},legacyKey,legacyEncoder.encode(JSON.stringify(value))))};};
    const legacyRecordKey=legacyUser+':records:legacy-record';
    const legacyMeta={userId:legacyUser,salt:base64(legacySalt),iterations:600000,check:await legacyEncrypt({value:'PPMS_VAULT_V1'},'vault:'+legacyUser),version:0};
    const legacyRecord={key:legacyRecordKey,userId:legacyUser,scope:legacyUser+':records',...await legacyEncrypt({id:'legacy-record',ppmFormId:'private-legacy-form',status:'SAVED_LOCALLY',dataJson:{value:'legacy private work'}},legacyRecordKey)};
    const legacyDb=await new Promise((resolve,reject)=>{const request=indexedDB.open('ppms-offline-v1',1);request.onupgradeneeded=()=>{const db=request.result;db.createObjectStore('vaults',{keyPath:'userId'});const entries=db.createObjectStore('entries',{keyPath:'key'});entries.createIndex('scope','scope');entries.createIndex('userId','userId');};request.onsuccess=()=>resolve(request.result);request.onerror=()=>reject(request.error);});
    await new Promise((resolve,reject)=>{const tx=legacyDb.transaction(['vaults','entries'],'readwrite');tx.objectStore('vaults').add(legacyMeta);tx.objectStore('entries').add(legacyRecord);tx.oncomplete=resolve;tx.onerror=()=>reject(tx.error);});legacyDb.close();
    const legacy=await OfflineStore.open({userId:legacyUser,passphrase:legacySecret});
    check('Existing shorter passphrases still unlock a version-1 vault',(await legacy.get('records','legacy-record')).dataJson.value==='legacy private work');
    check('Legacy encrypted rows are indexed without changing their contents',(await legacy.listRecords('private-legacy-form')).length===1 && (await legacy.exportVault()).vault.indexVersion===1);
    check('Lookup indexes do not expose form identity or content',!JSON.stringify(await legacy.exportVault()).includes('private-legacy-form') && !JSON.stringify(await legacy.exportVault()).includes('legacy private work'));
    await legacy.lock();
    const c={user:{id:'test-offline-user'},userId:'test-offline-user',deviceId:'device-1',leaseVersion:1,ppmFormId:'form-1',deviceToken:'device-secret',authorProof:'author-proof',plantTimezone:'Asia/Manila',editorSessionId:'editor-main'};
    let store=await OfflineStore.open({userId:c.user.id,passphrase:'offline test passphrase'});
    await authorize(store,c);
    await store.saveDraft({id:'record-a',ppmFormId:c.ppmFormId,editorSessionId:c.editorSessionId,dataJson:{secret:'production-private'}});
    const a=await store.queueMutation(c,{recordId:'record-a',operationType:'CREATE_DRAFT',baseRevisionNo:0,templateVersionId:'version-1',dataJson:{secret:'production-private'}});
    check('Offline queue generates a secure v4 mutation ID without randomUUID',uuidV4.test(a.mutationId));
    await store.saveDraft({id:'record-a',ppmFormId:c.ppmFormId,editorSessionId:c.editorSessionId,dataJson:{secret:'production-edited'}});
    const a2=await store.queueMutation(c,{recordId:'record-a',operationType:'CREATE_DRAFT',baseRevisionNo:0,dataJson:{secret:'production-edited'}});
    check('Repeated unsent create is coalesced',a.mutationId===a2.mutationId && (await store.list('queue')).length===1);
    check('Coalesced create retains original schema', (await store.get('queue',a.mutationId)).mutation.templateVersionId==='version-1');
    const backup=await store.exportVault();const raw=JSON.stringify(backup);
    check('Vault export encrypts production values and device secrets',!raw.includes('production-private')&&!raw.includes('production-edited')&&!raw.includes('device-secret'));
    await rejects('Unsynchronized drafts cannot be removed',()=>store.removeDraft('record-a'),'UNSYNCHRONIZED_RECORD_PROTECTED');
    await rejects('Vault rejects wrong unlock passphrase',()=>OfflineStore.open({userId:c.user.id,passphrase:'incorrect passphrase'}),'OFFLINE_UNLOCK_FAILED');
    await store.lock();await rejects('Locked vault denies data reads',()=>store.get('records','record-a'),'OFFLINE_VAULT_LOCKED');
    store=await OfflineStore.open({userId:c.user.id,passphrase:'offline test passphrase'});
    check('Draft and queue survive vault reopening',(await store.get('records','record-a')).dataJson.secret==='production-edited' && (await store.list('queue')).length===1);
    const engine=new SyncEngine({store,request:async()=>{throw new Error('Unexpected network');}});await engine.configure(c);
    check('Encrypted vault does not persist plaintext device credential',!JSON.stringify(await store.exportVault()).includes('device-secret'));
    const sealed=await engine.sealBatch();const before=JSON.stringify(sealed.request);
    check('Sealed batch gets a distinct secure v4 identity without randomUUID',uuidV4.test(sealed.id) && sealed.id!==a.mutationId);
    await store.saveDraft({id:'record-a',ppmFormId:c.ppmFormId,editorSessionId:c.editorSessionId,dataJson:{secret:'newer-local-edit'}});
    const a3=await store.queueMutation(c,{recordId:'record-a',operationType:'CREATE_DRAFT',baseRevisionNo:0,dataJson:{secret:'newer-local-edit'}});
    const follow=await store.get('queue',a3.mutationId);
    check('Sealed batch remains immutable',JSON.stringify((await store.get('batches',sealed.id)).request)===before);
    check('Later edit has guarded predecessor and predicted base',follow.mutation.dependsOnMutationId===a.mutationId && follow.mutation.baseRevisionNo===1 && follow.mutation.operationType==='UPDATE_DRAFT');
    await engine.applyBatch(sealed,{id:sealed.id,results:[{clientMutationId:a.mutationId,status:'APPLIED',receiptId:'durable-r1',recordId:'record-a',revisionNo:1}]});
    check('Earlier receipt cannot mark newer edit synced',(await store.get('records','record-a')).status==='PENDING_SYNC' && (await store.get('records','record-a')).dataJson.secret==='newer-local-edit');
    const lostStore=await OfflineStore.open({userId:'lost-response',passphrase:'another safe passphrase'});
    const lc={...c,user:{id:'lost-response'},userId:'lost-response'};await authorize(lostStore,lc);
    await lostStore.saveDraft({id:'lost-record',ppmFormId:c.ppmFormId,dataJson:{count:5}});
    await lostStore.queueMutation(lc,{recordId:'lost-record',operationType:'CREATE_DRAFT',baseRevisionNo:0,dataJson:{count:5}});
    const received=[];let committed=0;let response;let lose=true;const statuses=[];
    const lostEngine=new SyncEngine({store:lostStore,onStatus:event=>statuses.push(event.status),request:async(path,{body})=>{
      if(path==='/sync/grants')return grantFor(lc);
      if(path==='/sync/batches'){
        received.push(JSON.stringify(body));if(!response){committed++;response={id:body.id,results:body.mutations.map(m=>({clientMutationId:m.clientMutationId,status:'APPLIED',receiptId:'server-receipt',recordId:m.recordId,revisionNo:1}))};}
        if(lose){lose=false;throw new TypeError('Network response lost');}return response;
      }throw new Error(path);
    }});await lostEngine.configure(lc);
    try{await lostEngine.sync();}catch{}
    check('Lost HTTP response never marks draft synced',(await lostStore.get('records','lost-record')).status==='PENDING_SYNC');
    await lostEngine.retry();
    check('Retry sends the same batch and does not duplicate commit',committed===1 && received.length===2 && received[0]===received[1]);
    check('Durable receipt marks the exact record synced',(await lostStore.get('records','lost-record')).status==='SYNCED');
    const local={id:'x',ppmFormId:'form-1',serverRevisionNo:3,lastEventSequence:'30',status:'SYNCED',dataJson:{value:3}};
    const projection={record:{id:'x',ppmFormId:'form-1',currentRevisionNo:2},revision:{revisionNo:2,dataJson:{value:2}}};
    check('Older projection cannot roll back newer revision',mergeProjection(local,projection,'40').dataJson.value===3);
    const same={record:{id:'x',ppmFormId:'form-1',currentRevisionNo:3},revision:{revisionNo:3,dataJson:{value:3}},reviewReference:{version:2,status:'APPROVED'}};
    check('Equal revision with newer event updates review metadata',mergeProjection(local,same,'31').reviewReference.status==='APPROVED');
    const pending={...local,status:'SAVED_LOCALLY',dataJson:{value:99}};const deleted={...same,deleted:true};
    const merged=mergeProjection(pending,deleted,'32');
    check('Remote deletion preserves local work as conflict',merged.dataJson.value===99 && merged.status==='CONFLICT' && merged.remoteDeleted===true);
    const bases=await OfflineStore.open({userId:'base-lineage',passphrase:'base lineage passphrase'});
    const ac={...c,user:{id:'base-lineage'},userId:'base-lineage',editorSessionId:'tab-a'};await authorize(bases,ac);
    const ae=new SyncEngine({store:bases,request:async()=>{throw new Error('Unexpected network');}});await ae.configure(ac);
    const original=(id,form='form-1',revision=1,value='original')=>({record:{id,ppmFormId:form,currentRevisionNo:revision},revision:{revisionNo:revision,dataJson:{value}}});
    await bases.put('records','remote-race',mergeProjection(null,original('remote-race'),'1'));
    await bases.saveDraft({id:'remote-race',ppmFormId:ac.ppmFormId,editorSessionId:'tab-a',localBaseRevisionNo:1,dataJson:{value:'local edit'}});
    await bases.put('records','remote-race',mergeProjection(await bases.get('records','remote-race'),original('remote-race','form-1',2,'remote edit'),'2'));
    const rq=await bases.queueMutation(ac,{recordId:'remote-race',operationType:'UPDATE_DRAFT',dataJson:{value:'local edit'}});
    check('Remote feed never rebases an existing dirty draft',(await bases.get('queue',rq.mutationId)).mutation.baseRevisionNo===1 && (await bases.get('records','remote-race')).serverRevisionNo===2);
    const rbatch=await ae.sealBatch();await ae.applyBatch(rbatch,{id:rbatch.id,results:[{clientMutationId:rq.mutationId,status:'CONFLICT',conflictId:'remote-conflict'}]});
    await bases.put('records','tab-race',mergeProjection(null,original('tab-race'),'3'));
    await bases.saveDraft({id:'tab-race',ppmFormId:ac.ppmFormId,editorSessionId:'tab-a',localBaseRevisionNo:1,dataJson:{value:'tab A'}});
    const aq=await bases.queueMutation(ac,{recordId:'tab-race',operationType:'UPDATE_DRAFT',baseRevisionNo:1,dataJson:{value:'tab A'}});
    const ab=await ae.sealBatch();
    await bases.saveDraft({id:'tab-race',ppmFormId:ac.ppmFormId,editorSessionId:'tab-b',localBaseRevisionNo:1,dataJson:{value:'tab B'}});
    const bq=await bases.queueMutation({...ac,editorSessionId:'tab-b'},{recordId:'tab-race',operationType:'UPDATE_DRAFT',dataJson:{value:'tab B'}});
    check('Different editor never inherits another pending mutation base',(await bases.get('queue',bq.mutationId)).mutation.baseRevisionNo===1 && !(await bases.get('queue',bq.mutationId)).mutation.dependsOnMutationId);
    await ae.applyBatch(ab,{id:ab.id,results:[{clientMutationId:aq.mutationId,status:'APPLIED',receiptId:'tab-a-receipt',recordId:'tab-race',revisionNo:2}]});
    const afterA=await bases.get('records','tab-race');
    check('Own receipt does not rebase another tabs stale draft',afterA.localBaseRevisionNo===1 && afterA.serverRevisionNo===2 && afterA.dataJson.value==='tab B' && afterA.status==='PENDING_SYNC');
    const cc={...ac,ppmFormId:'form-lineage',editorSessionId:'tab-c'};await authorize(bases,cc);await ae.configure(cc);
    await bases.put('records','own-lineage',mergeProjection(null,original('own-lineage','form-lineage'),'4'));
    await bases.saveDraft({id:'own-lineage',ppmFormId:cc.ppmFormId,editorSessionId:'tab-c',localBaseRevisionNo:1,dataJson:{value:'first local'}});
    const cq=await bases.queueMutation(cc,{recordId:'own-lineage',operationType:'UPDATE_DRAFT',dataJson:{value:'first local'}});const cb=await ae.sealBatch();
    await bases.saveDraft({id:'own-lineage',ppmFormId:cc.ppmFormId,editorSessionId:'tab-c',localBaseRevisionNo:1,dataJson:{value:'later same editor'}});
    await ae.applyBatch(cb,{id:cb.id,results:[{clientMutationId:cq.mutationId,status:'APPLIED',receiptId:'own-receipt',recordId:'own-lineage',revisionNo:2}]});
    check('Own receipt advances a proven same-editor descendant safely',(await bases.get('records','own-lineage')).localBaseRevisionNo===2 && (await bases.get('records','own-lineage')).status==='SAVED_LOCALLY');
    const dc={...ac,ppmFormId:'form-direct'};await authorize(bases,dc);await ae.configure(dc);
    await bases.put('records','direct-tab',mergeProjection(null,original('direct-tab','form-direct'),'5'));
    const dq=await bases.queueMutation(dc,{recordId:'direct-tab',operationType:'UPDATE_DRAFT',baseRevisionNo:1,dataJson:{value:'direct A'}});const dbatch=await ae.sealBatch();
    await bases.queueMutation({...dc,editorSessionId:'tab-b'},{recordId:'direct-tab',operationType:'UPDATE_DRAFT',baseRevisionNo:1,dataJson:{value:'direct B'}});
    await ae.applyBatch(dbatch,{id:dbatch.id,results:[{clientMutationId:dq.mutationId,status:'APPLIED',receiptId:'direct-a-receipt',recordId:'direct-tab',revisionNo:2}]});
    check('Queue-only edits have distinct generations across tabs',(await bases.get('records','direct-tab')).localBaseRevisionNo===1 && (await bases.get('records','direct-tab')).dataJson.value==='direct B');
    const protectedDraft=await bases.saveDraft({id:'unqueued-draft',ppmFormId:ac.ppmFormId,editorSessionId:'tab-a',expectedLocalEditVersion:0,localBaseRevisionNo:1,dataJson:{value:'first unsent draft'}});
    await rejects('Stale cross-tab autosave cannot replace unqueued local work',()=>bases.saveDraft({id:'unqueued-draft',ppmFormId:ac.ppmFormId,editorSessionId:'tab-b',expectedLocalEditVersion:0,localBaseRevisionNo:1,dataJson:{value:'stale other draft'}}),'LOCAL_DRAFT_CHANGED');
    await rejects('Stale cross-tab queue cannot replace unqueued local work',()=>bases.queueMutation({...ac,editorSessionId:'tab-b',expectedLocalEditVersion:0},{recordId:'unqueued-draft',operationType:'UPDATE_DRAFT',baseRevisionNo:1,dataJson:{value:'stale other draft'}}),'LOCAL_DRAFT_CHANGED');
    check('Stale-save rejection retains original draft and strips guard metadata',(await bases.get('records','unqueued-draft')).dataJson.value==='first unsent draft' && !('expectedLocalEditVersion' in protectedDraft));
    const resumed=await bases.saveDraft({id:'unqueued-draft',ppmFormId:ac.ppmFormId,editorSessionId:'tab-b',expectedLocalEditVersion:protectedDraft.localEditVersion,localBaseRevisionNo:1,dataJson:{value:'explicitly resumed draft'}});
    check('Freshly loaded draft can continue in a new editor session',resumed.editorSessionId==='tab-b' && resumed.localEditVersion>protectedDraft.localEditVersion);
    await bases.lock();
    const limits=await OfflineStore.open({userId:'batch-limits',passphrase:'batch size passphrase'});
    const limitContext={...c,user:{id:'batch-limits'},userId:'batch-limits',maxBatchSize:2};await authorize(limits,limitContext);const limitRequests=[];
    const limitEngine=new SyncEngine({store:limits,request:async(path,{body})=>{
      if(path==='/sync/grants')return {...grantFor(limitContext),maxBatchSize:2};
      if(path==='/sync/batches'){
        limitRequests.push(structuredClone(body));
        if(body.mutations.length>1)throw Object.assign(new Error('INVALID_BATCH_SIZE'),{error:'INVALID_BATCH_SIZE',status:422,details:{accepted:false,maxBatchSize:1}});
        return {id:body.id,results:body.mutations.map(m=>({clientMutationId:m.clientMutationId,status:'APPLIED',receiptId:'limit-'+m.recordId,recordId:m.recordId,revisionNo:1}))};
      }throw new Error(path);
    }});await limitEngine.configure(limitContext);
    for(const id of ['limit-a','limit-b'])await limits.queueMutation(limitContext,{recordId:id,operationType:'CREATE_DRAFT',baseRevisionNo:0,dataJson:{value:id}});
    const immutable=await limitEngine.sealBatch();await limitEngine.sync();
    check('Definitive pre-acceptance rejection safely repartitions batches',limitRequests.length===3 && limitRequests[0].mutations.length===2 && limitRequests.slice(1).every(b=>b.mutations.length===1));
    check('Repartition retains original immutable request and mutation identities',JSON.stringify((await limits.get('batches',immutable.id)).request)===JSON.stringify(immutable.request) && new Set(limitRequests.flatMap(b=>b.mutations.map(m=>m.clientMutationId))).size===2);
    check('Repartition marks synced only after durable individual receipts',(await limits.listRecords()).every(r=>r.status==='SYNCED'));
    await limitEngine.configure({...limitContext,maxBatchSize:1});
    for(const id of ['limit-c','limit-d'])await limits.queueMutation(limitContext,{recordId:id,operationType:'CREATE_DRAFT',baseRevisionNo:0,dataJson:{value:id}});
    check('Client honors current advertised batch size before sealing',(await limitEngine.sealBatch()).request.mutations.length===1);
    await limits.lock();
    const bs=await OfflineStore.open({userId:'bootstrap-user',passphrase:'bootstrap passphrase'});
    let pages=0,acks=0,ackSawDurable=false;
    const bc={...c,user:{id:'bootstrap-user'},userId:'bootstrap-user'};await authorize(bs,bc);
    const snapshot={record:{id:'snapshot-record',ppmFormId:'form-1',currentRevisionNo:1},revision:{revisionNo:1,dataJson:{value:9}}};
    const be=new SyncEngine({store:bs,request:async(path,{body})=>{
      if(path==='/sync/bootstrap'){check('Every bootstrap page requests paged reference metadata',body.referencePaging===true);pages++;check('Partial bootstrap did not acknowledge prematurely',acks===0);return {form:{id:'form-1'},areaAssignments:[{id:'area-page-'+pages}],personnel:[{id:'person-page-'+pages}],connections:[],templates:[],records:pages===1?[snapshot]:[],hasMore:pages===1,pageToken:pages===1?'page-two':null,sources:[{sourcePpmFormId:'form-1',sequence:'10',outputs:[],...(pages===2?{cursorToken:'proof-10'}:{})}]};}
      if(path==='/sync/ack'){acks++;ackSawDurable=(await bs.get('records','snapshot-record'))?.dataJson.value===9;return {lastEventSequence:body.cursorToken==='proof-10'?'10':'11'};}
      if(path==='/sync/pull')return {events:[{eventType:'RECORD_REVISION',sequence:'11',payloadJson:{...snapshot,reviewReference:{version:1,status:'APPROVED'}}}],hasMore:false,nextSequence:'11',cursorToken:'proof-11'};
      throw new Error(path);
    }});await be.configure(bc);await be.bootstrap();
    check('Bootstrap acknowledges only durable complete snapshot',pages===2 && acks===2 && ackSawDurable);
    check('Bootstrap retains assignments and personnel from every metadata page',(await bs.get('forms','form-1')).areaAssignments.length===2 && (await bs.get('forms','form-1')).personnel.length===2);
    check('Pull atomically applies current review reference',(await bs.get('records','snapshot-record')).reviewReference.status==='APPROVED');
    const large='x'.repeat(250000);await bs.put('settings','large',{large});check('Encrypted values support large form payloads',(await bs.get('settings','large')).large.length===250000);
    const beforeQueue=(await bs.list('queue')).length;const write=bs.write.bind(bs);bs.write=async()=>{throw new Error('QuotaExceededError');};
    try{await bs.queueMutation(bc,{recordId:'quota-record',operationType:'CREATE_DRAFT',baseRevisionNo:0,dataJson:{a:1}});}catch{}
    bs.write=write;check('Failed local transaction cannot pretend queued success',(await bs.list('queue')).length===beforeQueue && await bs.get('records','quota-record')===null);
    const rejectedStore=await OfflineStore.open({userId:'reject-user',passphrase:'rejection test passphrase'});
    const rc={...c,user:{id:'reject-user'},userId:'reject-user'};await authorize(rejectedStore,rc);
    const re=new SyncEngine({store:rejectedStore,request:async()=>{throw new Error('Unexpected network');}});await re.configure(rc);
    await rejectedStore.saveDraft({id:'rejected-record',ppmFormId:c.ppmFormId,dataJson:{value:'local'}});
    const qr=await rejectedStore.queueMutation(rc,{recordId:'rejected-record',operationType:'CREATE_DRAFT',baseRevisionNo:0,dataJson:{value:'local'}});
    const rb=await re.sealBatch();await re.applyBatch(rb,{id:rb.id,results:[{clientMutationId:qr.mutationId,status:'REJECTED',error:'RECOVERY_NOT_PROCESSED'}]});
    await rejects('Rejected work requires explicit reconciliation',()=>re.requeueRejected(qr.mutationId,{baseRevisionNo:0,reason:'reviewed'}),'EXPLICIT_RECONCILIATION_REQUIRED');
    const renewed=await re.requeueRejected(qr.mutationId,{baseRevisionNo:0,dataJson:{value:'reviewed local'},reason:'Compared current server state',reviewed:true});
    check('Reconciliation uses new identity and keeps rejected history',renewed.id!==qr.mutationId && (await rejectedStore.get('queue',qr.mutationId)).outcome.error==='RECOVERY_NOT_PROCESSED');
    check('Reconciliation records server-verifiable original batch reference',renewed.mutation.recoveryOfBatchId===rb.id && renewed.mutation.recoveryOfMutationId===qr.mutationId);
    await rejects('Completed reconciliation cannot enqueue twice',()=>re.requeueRejected(qr.mutationId,{baseRevisionNo:0,reason:'again',reviewed:true}),'MUTATION_NOT_RECONCILABLE');
    const multi=await OfflineStore.open({userId:'multi-user',passphrase:'multi form passphrase'});
    const mc={...c,user:{id:'multi-user'},userId:'multi-user'};const mc2={...mc,ppmFormId:'form-2'};const sent=[];
    const me=new SyncEngine({store:multi,request:async(path,{body})=>{if(path==='/sync/grants')return grantFor(me.context);if(path==='/sync/batches'){sent.push(body.ppmFormId);return{id:body.id,results:body.mutations.map(m=>({clientMutationId:m.clientMutationId,status:'APPLIED',receiptId:'receipt-'+m.recordId,recordId:m.recordId,revisionNo:1}))};}throw new Error(path);}});
    for(const context of [mc,mc2]){await authorize(multi,context);await multi.put('forms',context.ppmFormId,{id:context.ppmFormId});await me.configure(context);await multi.saveDraft({id:'record-'+context.ppmFormId,ppmFormId:context.ppmFormId,dataJson:{value:1}});await multi.queueMutation(context,{recordId:'record-'+context.ppmFormId,operationType:'CREATE_DRAFT',baseRevisionNo:0,dataJson:{value:1}});}
    await me.configure(mc);await me.sync();
    check('Reconnect synchronizes pending records across form contexts',new Set(sent).size===2 && (await multi.listRecords()).every(r=>r.status==='SYNCED'));
    check('Multi-form synchronization restores active editor context',me.context.ppmFormId===mc.ppmFormId);
    const second=await OfflineStore.open({userId:'multi-user',passphrase:'multi form passphrase'});const version=(await multi.exportVault()).vault.version || 0;
    multi.writeVersion=version;second.writeVersion=version;
    const raced=await Promise.allSettled([multi.write([{kind:'settings',id:'race-a',value:1}]),second.write([{kind:'settings',id:'race-b',value:2}])]);
    check('Local compare-and-swap prevents silent cross-tab overwrite',raced.filter(r=>r.status==='fulfilled').length===1 && raced.some(r=>r.status==='rejected'&&r.reason.code==='LOCAL_CONCURRENT_CHANGE'));
    await second.lock();
    const recovery=await OfflineStore.open({userId:'restore-target',passphrase:'restore safe passphrase'});await recovery.put('settings','sample',{value:'recovery-private'});await recovery.put('records','recovery-record',{id:'recovery-record',ppmFormId:'recovery-form',status:'SAVED_LOCALLY',dataJson:{value:'recoverable'}});const recoveryCopy=await recovery.exportVault();await recovery.lock();
    // Remove only this synthetic test vault to simulate a fresh replacement browser.
    const db=await new Promise((resolve,reject)=>{const r=indexedDB.open('ppms-offline-v1');r.onsuccess=()=>resolve(r.result);r.onerror=()=>reject(r.error);});
    await new Promise((resolve,reject)=>{const tx=db.transaction(['vaults','entries'],'readwrite');tx.objectStore('vaults').delete('restore-target');for(const entry of recoveryCopy.entries)tx.objectStore('entries').delete(entry.key);tx.oncomplete=resolve;tx.onerror=()=>reject(tx.error);});db.close();
    const tampered=structuredClone(recoveryCopy);tampered.entries[0].data=(tampered.entries[0].data[0]==='A'?'B':'A')+tampered.entries[0].data.slice(1);
    await rejects('Recovery rejects modified ciphertext',()=>OfflineStore.restore(tampered,'restore safe passphrase'),'OFFLINE_BACKUP_INTEGRITY_FAILED');
    for(const entry of recoveryCopy.entries)entry.lookup=[['untrusted-lookup',entry.key]];
    const restored=await OfflineStore.restore(recoveryCopy,'restore safe passphrase');
    check('Recovery reconstructs lookups from authenticated data instead of backup metadata',(await restored.listRecords('recovery-form')).length===1);
    check('Encrypted recovery restores original durable contents',(await restored.get('settings','sample')).value==='recovery-private');
    await rejects('Recovery refuses to overwrite existing local work',()=>OfflineStore.restore(recoveryCopy,'restore safe passphrase'),'EXISTING_VAULT_MUST_NOT_BE_OVERWRITTEN');
    const indexed=await OfflineStore.open({userId:'index-user',passphrase:'encrypted lookup test phrase'});
    const indexedPuts=[];
    for(let i=0;i<300;i++){const id='entry-'+String(i).padStart(3,'0');indexedPuts.push({kind:'records',id,value:{id,ppmFormId:i<140?'private-index-form':'other-index-form',status:'SYNCED',dataJson:{privateValue:i}}});indexedPuts.push({kind:'queue',id,value:{id,context:{ppmFormId:'private-index-form'},mutation:{recordId:id},status:i===299?'PENDING_SYNC':'SYNCED',order:i}});}
    await indexed.exclusive(()=>indexed.write(indexedPuts));
    const decryptMethod=crypto.subtle.decrypt;let decryptions=0;
    Object.defineProperty(crypto.subtle,'decrypt',{configurable:true,value:function(...args){decryptions++;return decryptMethod.apply(this,args);}});
    const pendingIndexed=await indexed.pendingQueue({formId:'private-index-form'});
    check('Queue lookup skips completed history before decrypting',pendingIndexed.length===1 && decryptions===1);
    let after=null;const pageIds=[];do{const page=await indexed.listPage('records',{formId:'private-index-form',limit:40,after});pageIds.push(...page.items.map(row=>row.id));after=page.nextCursor;}while(after);
    check('Local keyset pages cover one form without duplicates or unrelated records',pageIds.length===140 && new Set(pageIds).size===140 && pageIds.every(id=>Number(id.slice(6))<140));
    await rejects('A local page cursor cannot change collection scope',()=>indexed.listPage('records',{after:'different-user:records:x'}),'INVALID_LOCAL_CURSOR');
    const largeRows=Array.from({length:10},(_,i)=>({kind:'records',id:'large-'+i,value:{id:'large-'+i,ppmFormId:'large-form',status:'SYNCED',dataJson:{text:'x'.repeat(300000)}}}));
    await indexed.exclusive(()=>indexed.write(largeRows));decryptions=0;
    const bounded=indexed.scan('records',{formId:'large-form'});await bounded.next();await bounded.return();
    check('Large-payload scans stop a page at the ciphertext byte budget',decryptions<=4 && decryptions>0);
    Object.defineProperty(crypto.subtle,'decrypt',{configurable:true,value:decryptMethod});
    check('Compound lookup tags do not expose form or queue state',!JSON.stringify(await indexed.exportVault()).includes('private-index-form') && !JSON.stringify(await indexed.exportVault()).includes('PENDING_SYNC'));
    await indexed.lock();
    const scheduling=await OfflineStore.open({userId:'schedule-user',passphrase:'queue scheduling passphrase'});
    const sc={...c,userId:'schedule-user',user:{id:'schedule-user'},ppmFormId:'schedule-form'};await authorize(scheduling,sc);
    const se=new SyncEngine({store:scheduling,request:async()=>{throw new Error('Unexpected network');}});await se.configure(sc);
    const blockedMutation=await scheduling.queueMutation(sc,{recordId:'blocked-record',operationType:'CREATE_DRAFT',baseRevisionNo:0,dataJson:{value:'original'}});
    const blockedBatch=await se.sealBatch();
    const descendant=await scheduling.queueMutation(sc,{recordId:'blocked-record',operationType:'UPDATE_DRAFT',dataJson:{value:'descendant'}});
    await scheduling.put('batches',blockedBatch.id,{...blockedBatch,state:'BLOCKED',nextAttemptAt:Number.MAX_SAFE_INTEGER});
    await scheduling.put('queue',blockedMutation.mutationId,{...await scheduling.get('queue',blockedMutation.mutationId),status:'FAILED'});
    const independent=await scheduling.queueMutation(sc,{recordId:'independent-record',operationType:'CREATE_DRAFT',baseRevisionNo:0,dataJson:{value:'independent'}});
    const next=await se.sealBatch();
    check('Blocked batches do not starve independent records',next.mutationIds.length===1 && next.mutationIds[0]===independent.mutationId);
    await se.applyBatch(next,{id:next.id,results:[{clientMutationId:independent.mutationId,status:'APPLIED',receiptId:'independent-receipt',recordId:'independent-record',revisionNo:1}]});
    check('Unresolved predecessors retain their dependent queued edits',await se.sealBatch()===null && (await scheduling.get('queue',descendant.mutationId)).batchId===null);
    await scheduling.put('batches',blockedBatch.id,{...blockedBatch,state:'PENDING',nextAttemptAt:Date.now()+60000});
    await scheduling.queueMutation(sc,{recordId:'backoff-independent',operationType:'CREATE_DRAFT',baseRevisionNo:0,dataJson:{value:'still ready'}});
    check('Retry backoff applies to its records rather than the whole form',(await se.sealBatch()).request.mutations.every(m=>m.recordId==='backoff-independent'));
    await scheduling.put('batches',blockedBatch.id,{...blockedBatch,state:'PENDING',nextAttemptAt:0});
    check('Explicit retry retains the original immutable blocked request',JSON.stringify((await se.sealBatch()).request)===JSON.stringify(blockedBatch.request));
    const conflictContext={...sc,ppmFormId:'resolution-form'};await authorize(scheduling,conflictContext);
    const conflictEngine=new SyncEngine({store:scheduling,request:async(path,{body})=>{
      if(path==='/sync/grants')return grantFor(conflictContext);
      if(path==='/sync/batches')return{id:body.id,results:body.mutations.map(m=>({clientMutationId:m.clientMutationId,status:'APPLIED',receiptId:'resolved-durable-receipt',recordId:m.recordId,revisionNo:2}))};
      throw new Error(path);
    }});await conflictEngine.configure(conflictContext);
    const originalConflict=await scheduling.queueMutation(conflictContext,{recordId:'conflicted-record',operationType:'UPDATE_DRAFT',baseRevisionNo:1,dataJson:{value:'retained local'}});
    const conflictBatch=await conflictEngine.sealBatch();
    await conflictEngine.applyBatch(conflictBatch,{id:conflictBatch.id,results:[{clientMutationId:originalConflict.mutationId,status:'CONFLICT',conflictId:'conflict-to-resolve'}]});
    await scheduling.put('records','conflicted-record',mergeProjection(await scheduling.get('records','conflicted-record'),{record:{id:'conflicted-record',ppmFormId:'resolution-form',currentRevisionNo:2},revision:{revisionNo:2,dataJson:{value:'current server'}}},'2'));
    const resolution=await scheduling.queueMutation(conflictContext,{recordId:'conflicted-record',operationType:'CONFLICT_RESOLUTION',conflictId:'conflict-to-resolve',resolutionType:'KEEP_SERVER',baseRevisionNo:2,reason:'Compared the two versions'});
    // Simulate an imported uncertain same-record envelope: resolution cannot jump over an unknown server outcome.
    const uncertain={id:'uncertain-resolution-barrier',state:'BLOCKED',createdAt:new Date().toISOString(),nextAttemptAt:Number.MAX_SAFE_INTEGER,mutationIds:['uncertain-mutation'],request:{id:'uncertain-resolution-barrier',ppmFormId:conflictContext.ppmFormId,deviceId:conflictContext.deviceId,leaseVersion:conflictContext.leaseVersion,mutations:[{clientMutationId:'uncertain-mutation',recordId:'conflicted-record'}]}};
    await scheduling.put('batches',uncertain.id,uncertain);
    check('Explicit resolution cannot bypass an uncertain same-record batch',await conflictEngine.sealBatch()===null);
    await scheduling.put('batches',uncertain.id,{...uncertain,state:'COMPLETE',completedAt:new Date().toISOString()});
    const resolutionBatch=await conflictEngine.sealBatch();
    check('A matching explicit conflict resolution can clear its terminal conflict',resolutionBatch?.mutationIds.length===1 && resolutionBatch.mutationIds[0]===resolution.mutationId);
    await conflictEngine.sync();
    const resolvedOriginal=await scheduling.get('queue',originalConflict.mutationId);
    check('Conflict resolution receives a durable receipt and preserves the original conflict evidence',(await scheduling.get('queue',resolution.mutationId)).outcome?.receiptId==='resolved-durable-receipt' && resolvedOriginal.status==='RESOLVED' && resolvedOriginal.resolved===true && resolvedOriginal.outcome.conflictId==='conflict-to-resolve');
    check('Keep-server resolution installs the reviewed server data after confirmation',(await scheduling.get('records','conflicted-record')).status==='SYNCED' && (await scheduling.get('records','conflicted-record')).dataJson.value==='current server');
    const dependencyContext={...sc,ppmFormId:'terminal-dependencies'};await authorize(scheduling,dependencyContext);
    const dependencyEngine=new SyncEngine({store:scheduling,request:async()=>{throw new Error('Unexpected network');}});await dependencyEngine.configure(dependencyContext);
    const predecessor=await scheduling.queueMutation(dependencyContext,{recordId:'dependency-record',operationType:'UPDATE_DRAFT',baseRevisionNo:1,dataJson:{value:'predecessor'}});
    const predecessorBatch=await dependencyEngine.sealBatch();
    const dependent=await scheduling.queueMutation(dependencyContext,{recordId:'dependency-record',operationType:'UPDATE_DRAFT',dataJson:{value:'retain descendant'}});
    const grandchild=await scheduling.queueMutation(dependencyContext,{recordId:'dependency-record',operationType:'QUEUE_SUBMIT'});
    const retainedDependent=JSON.stringify((await scheduling.get('queue',dependent.mutationId)).mutation);
    const retainedGrandchild=JSON.stringify((await scheduling.get('queue',grandchild.mutationId)).mutation);
    await dependencyEngine.applyBatch(predecessorBatch,{id:predecessorBatch.id,results:[{clientMutationId:predecessor.mutationId,status:'CONFLICT',conflictId:'dependency-conflict'}]});
    check('Terminal predecessors do not cause automatic submission of descendants',await dependencyEngine.sealBatch()===null);
    const failedDependent=await scheduling.get('queue',dependent.mutationId),failedGrandchild=await scheduling.get('queue',grandchild.mutationId);
    check('Unattempted terminal dependencies become reviewable failures transitively',isUnattemptedReconciliation(failedDependent) && isUnattemptedReconciliation(failedGrandchild) && failedDependent.error.error==='DEPENDENCY_RECONCILIATION_REQUIRED' && !failedDependent.batchId && !failedGrandchild.batchId);
    check('Dependency failure preserves original identities payloads and local draft',JSON.stringify(failedDependent.mutation)===retainedDependent && JSON.stringify(failedGrandchild.mutation)===retainedGrandchild && (await scheduling.get('records','dependency-record')).dataJson.value==='retain descendant');
    await rejects('Unattempted dependency recovery requires explicit review',()=>dependencyEngine.requeueRejected(dependent.mutationId,{baseRevisionNo:2,reason:'not reviewed'}),'EXPLICIT_RECONCILIATION_REQUIRED');
    check('Recovery eligibility normalizes legacy string and structured errors',isUnattemptedReconciliation({...failedDependent,error:'DEVICE_ASSIGNMENT_CHANGED_RECONCILIATION_REQUIRED'}) && isUnattemptedReconciliation({...failedDependent,error:{error:'DEVICE_ASSIGNMENT_CHANGED_RECONCILIATION_REQUIRED'}}) && !isUnattemptedReconciliation({...failedDependent,batchId:'attempted-batch'}));
    const reviewed=await dependencyEngine.requeueRejected(dependent.mutationId,{baseRevisionNo:2,dataJson:{value:'explicitly reviewed against current revision'},reason:'Compared current server state with retained descendant',reviewed:true});
    check('Reviewed dependency recovery creates a fresh explicitly unattempted operation',reviewed.id!==dependent.mutationId && reviewed.mutation.recoveryOfMutationId===dependent.mutationId && reviewed.mutation.recoverySource==='LOCAL_UNATTEMPTED' && !reviewed.mutation.dependsOnMutationId && !reviewed.mutation.recoveryOfBatchId && reviewed.mutation.baseRevisionNo===2);
    const reviewedBatch=await dependencyEngine.sealBatch();
    check('Reviewed recovery proceeds while unrelated terminal evidence remains',reviewedBatch?.mutationIds.length===1 && reviewedBatch.mutationIds[0]===reviewed.id && (await scheduling.get('queue',grandchild.mutationId)).status==='FAILED' && (await scheduling.get('queue',predecessor.mutationId)).status==='CONFLICT');
    const reviewedBody=JSON.stringify(reviewedBatch.request);
    await rejects('An attempted envelope cannot be treated as local unattempted recovery',()=>dependencyEngine.requeueRejected(reviewed.id,{baseRevisionNo:2,reason:'Cannot reidentify attempted work',reviewed:true}),'DURABLE_REJECTION_REQUIRED');
    check('Attempted recovery envelope remains byte-for-byte immutable',JSON.stringify((await scheduling.get('batches',reviewedBatch.id)).request)===reviewedBody);
    await dependencyEngine.applyBatch(reviewedBatch,{id:reviewedBatch.id,results:[{clientMutationId:reviewed.id,status:'APPLIED',receiptId:'reviewed-dependency-receipt',recordId:'dependency-record',revisionNo:3}]});
    check('Applied reviewed recovery retains predecessor and descendant evidence',(await scheduling.get('queue',dependent.mutationId)).requeuedAs===reviewed.id && (await scheduling.get('queue',dependent.mutationId)).mutation.dependsOnMutationId===predecessor.mutationId && (await scheduling.get('queue',grandchild.mutationId)).mutation.dependsOnMutationId===dependent.mutationId && (await scheduling.get('queue',reviewed.id)).outcome.receiptId==='reviewed-dependency-receipt');
    const liveContext={...sc,ppmFormId:'live-scheduling',maxBatchSize:1};await authorize(scheduling,liveContext);
    const liveRequests=[];const liveEngine=new SyncEngine({store:scheduling,request:async(path,{body})=>{
      if(path==='/sync/grants')return{...grantFor(liveContext),maxBatchSize:1};
      if(path==='/sync/batches'){liveRequests.push(body.mutations[0].recordId);if(body.mutations[0].recordId==='terminal-record')throw Object.assign(new Error('BATCH_PAYLOAD_MISMATCH'),{error:'BATCH_PAYLOAD_MISMATCH',status:409});return{id:body.id,results:body.mutations.map(m=>({clientMutationId:m.clientMutationId,status:'APPLIED',receiptId:'independent-live-receipt',recordId:m.recordId,revisionNo:1}))};}
      if(path.startsWith('/sync/batches/'))return{};throw new Error(path);
    }});await liveEngine.configure(liveContext);
    for(const id of ['terminal-record','ready-record'])await scheduling.queueMutation(liveContext,{recordId:id,operationType:'CREATE_DRAFT',baseRevisionNo:0,dataJson:{value:id}});
    try{await liveEngine.sync();}catch(error){if(error.error!=='BATCH_PAYLOAD_MISMATCH')throw error;}
    check('A terminal batch failure still synchronizes unrelated work in the same run',liveRequests.join(',')==='terminal-record,ready-record' && (await scheduling.get('records','ready-record')).status==='SYNCED' && (await scheduling.get('records','terminal-record')).status==='FAILED');
    const cancelContext={...sc,ppmFormId:'cancel-form'};await authorize(scheduling,cancelContext);
    let reportStarted;const batchStarted=new Promise(resolve=>{reportStarted=resolve;});let hanging=true;const attemptedRequests=[];
    const cancelEngine=new SyncEngine({store:scheduling,request:async(path,{body,signal,scope})=>{
      if(path==='/sync/grants')return grantFor(cancelContext);
      if(path==='/sync/batches'){
        attemptedRequests.push(JSON.stringify(body));check('Synchronization requests carry an isolated cancellation scope',scope==='sync');
        if(hanging){reportStarted();return new Promise((_,reject)=>signal.addEventListener('abort',()=>reject(Object.assign(new Error('REQUEST_CANCELLED'),{error:'REQUEST_CANCELLED',status:408,ambiguous:true})),{once:true}));}
        return{id:body.id,results:body.mutations.map(m=>({clientMutationId:m.clientMutationId,status:'APPLIED',receiptId:'cancel-receipt',recordId:m.recordId,revisionNo:1}))};
      }throw new Error(path);
    }});await cancelEngine.configure(cancelContext);
    await scheduling.queueMutation(cancelContext,{recordId:'cancel-record',operationType:'CREATE_DRAFT',baseRevisionNo:0,dataJson:{value:'preserve uncertain attempt'}});
    const runningCancel=cancelEngine.sync().catch(()=>{});await batchStarted;await cancelEngine.stopAndWait({cancelAfterMs:20});await runningCancel;
    check('A hung request is cancelled without losing its sealed retry identity',(await scheduling.get('records','cancel-record')).status==='PENDING_SYNC' && (await scheduling.incompleteBatches('cancel-form')).length===1);
    hanging=false;await cancelEngine.retry();
    check('Cancelled requests retry unchanged and require a durable receipt',attemptedRequests.length===2 && attemptedRequests[0]===attemptedRequests[1] && (await scheduling.get('records','cancel-record')).status==='SYNCED');
    const graceContext={...sc,ppmFormId:'grace-form'};await authorize(scheduling,graceContext);
    let graceStarted,graceResponse;const startedGrace=new Promise(resolve=>{graceStarted=resolve;});
    const graceEngine=new SyncEngine({store:scheduling,request:async(path,{body})=>{if(path==='/sync/grants')return grantFor(graceContext);if(path==='/sync/batches'){graceStarted();return new Promise(resolve=>{graceResponse=()=>resolve({id:body.id,results:body.mutations.map(m=>({clientMutationId:m.clientMutationId,status:'APPLIED',receiptId:'grace-receipt',recordId:m.recordId,revisionNo:1}))});});}throw new Error(path);}});
    await graceEngine.configure(graceContext);await scheduling.queueMutation(graceContext,{recordId:'grace-record',operationType:'CREATE_DRAFT',baseRevisionNo:0,dataJson:{value:'already returning'}});
    const graceRun=graceEngine.sync();await startedGrace;const graceStop=graceEngine.stopAndWait();setTimeout(graceResponse,20);await graceStop;await graceRun;
    check('Shutdown grace preserves a promptly returned durable receipt',(await scheduling.get('records','grace-record')).status==='SYNCED');
    await scheduling.lock();
    const renewal=await OfflineStore.open({userId:'renewal-user',passphrase:'cursor renewal passphrase'});
    const nc={...c,userId:'renewal-user',user:{id:'renewal-user'},ppmFormId:'renewal-form'};await authorize(renewal,nc);
    await renewal.put('settings','sources:renewal-form',['renewal-form']);
    await renewal.put('cursors','renewal-form:renewal-form',{sourcePpmFormId:'renewal-form',sequence:'5',cursorToken:'expired-proof',needsAck:true});
    await renewal.saveDraft({id:'renewal-record',ppmFormId:'renewal-form',dataJson:{value:'unsent survives'}});
    let renewedSnapshots=0,expiredAcks=0;
    const ne=new SyncEngine({store:renewal,request:async(path,{body})=>{
      if(path==='/sync/ack'){if(body.cursorToken==='expired-proof'){expiredAcks++;throw Object.assign(new Error('expired'),{error:'PROOF_EXPIRED_OR_INVALID',status:403});}return{lastEventSequence:'8'};}
      if(path==='/sync/bootstrap'){renewedSnapshots++;return{form:{id:'renewal-form'},areaAssignments:[],personnel:[],connections:[],templates:[],records:[{record:{id:'renewal-record',ppmFormId:'renewal-form',currentRevisionNo:1},revision:{revisionNo:1,dataJson:{value:'remote'}}}],hasMore:false,sources:[{sourcePpmFormId:'renewal-form',sequence:'8',cursorToken:'renewed-proof',outputs:[]}]};}
      if(path==='/sync/pull')return{events:[],hasMore:false,nextSequence:'8',cursorToken:'renewed-proof'};
      throw new Error(path);
    }});await ne.configure(nc);await ne.acknowledgePending();
    check('Expired cursor proof renews through one acknowledged fresh snapshot',expiredAcks===1 && renewedSnapshots===1 && (await renewal.get('cursors','renewal-form:renewal-form')).needsAck===false);
    check('Cursor recovery cannot overwrite a pending local draft',(await renewal.get('records','renewal-record')).dataJson.value==='unsent survives');
    await renewal.put('templates','template-old',{id:'template-old',ppmFormId:'renewal-form',publishedAt:'2026-11-01',isActive:1});
    let templateEvents=[{eventType:'TEMPLATE_PUBLISHED',sequence:'9',payloadJson:{id:'template-new',ppmFormId:'renewal-form',publishedAt:'2026-11-02',isActive:1}}];
    ne.request=async(path,{body})=>path==='/sync/ack'?{lastEventSequence:'12'}:{events:templateEvents,hasMore:false,nextSequence:'12',cursorToken:'template-proof'};
    await ne.pull();
    check('Publication feed deactivates the previous cached template',(await renewal.get('templates','template-old')).isActive===0 && (await renewal.get('templates','template-new')).isActive===1);
    templateEvents=[{eventType:'TEMPLATE_PUBLISHED',sequence:'10',payloadJson:{id:'template-older-snapshot',ppmFormId:'renewal-form',publishedAt:'2026-11-01',isActive:1}}];await ne.pull();
    check('Older publication replay cannot supersede a newer bootstrap template',(await renewal.get('templates','template-new')).isActive===1 && (await renewal.get('templates','template-older-snapshot')).isActive===0);
    ne.request=async()=>{throw Object.assign(new Error('DEVICE_LEASE_INVALID'),{error:'DEVICE_LEASE_INVALID',status:403});};
    try{await ne.call('/sync/grants',{});}catch{}
    await rejects('An observed server revocation invalidates cached offline access',()=>renewal.assertFormAccess(nc.ppmFormId),'OFFLINE_ACCESS_REVOKED');
    await authorize(renewal,nc);ne.request=async()=>{throw new TypeError('Network unavailable');};
    try{await ne.call('/sync/grants',{});}catch{}
    check('A temporary network failure does not revoke a valid offline grant',(await renewal.assertFormAccess(nc.ppmFormId)).allowed);
    let releaseSync;ne.running=new Promise(resolve=>{releaseSync=resolve;});let stopped=false;
    const waiting=ne.stopAndWait().then(()=>{stopped=true;});await Promise.resolve();
    check('Vault shutdown waits for in-flight synchronization',!stopped && ne.stopped);releaseSync();await waiting;
    await renewal.lock();
    const accessStore=await OfflineStore.open({userId:'access-user',passphrase:'access policy test phrase'});
    const accessContext={...c,userId:'access-user',user:{id:'access-user'},ppmFormId:'access-form'};
    await accessStore.saveDraft({id:'expiry-draft',ppmFormId:accessContext.ppmFormId,dataJson:{work:'must survive expiry'}});
    await rejects('Legacy cache without grant requires online renewal',()=>accessStore.assertFormAccess(accessContext.ppmFormId),'OFFLINE_GRANT_REQUIRED');
    await authorize(accessStore,accessContext);
    check('A current grant allows its assigned user and form',(await accessStore.assertFormAccess(accessContext.ppmFormId,{context:accessContext})).allowed);
    await rejects('A grant cannot authorize a different device lease',()=>accessStore.assertFormAccess(accessContext.ppmFormId,{context:{...accessContext,leaseVersion:2}}),'OFFLINE_ACCESS_SCOPE_CHANGED');
    const expired={...accessContext.grant,issuedAt:Math.floor(Date.now()/1000)-7200,expiresAt:Math.floor(Date.now()/1000)-1};
    await accessStore.put('grants',accessContext.ppmFormId,expired);
    await rejects('Expired access blocks new mutations',()=>accessStore.queueMutation(accessContext,{recordId:'expiry-draft',operationType:'CREATE_DRAFT',baseRevisionNo:0,dataJson:{work:'must survive expiry'}}),'OFFLINE_ACCESS_EXPIRED');
    check('Expired access retains encrypted recovery and unsent work',(await accessStore.exportVault()).entries.length>0 && (await accessStore.get('records','expiry-draft')).dataJson.work==='must survive expiry' && (await accessStore.list('queue')).length===0);
    await authorize(accessStore,accessContext);
    await accessStore.queueMutation(accessContext,{recordId:'expiry-draft',operationType:'CREATE_DRAFT',baseRevisionNo:0,dataJson:{work:'must survive expiry'}});
    check('Online renewal permits the preserved draft to queue',(await accessStore.list('queue')).length===1);
    await accessStore.put('grants',accessContext.ppmFormId,{revoked:true});
    await rejects('An observed revocation overrides cached context grants',()=>accessStore.assertFormAccess(accessContext.ppmFormId,{context:accessContext}),'OFFLINE_ACCESS_REVOKED');
    await rejects('New vaults require a longer unlock passphrase',()=>OfflineStore.open({userId:'short-new',passphrase:'old-eight'}),'NEW_OFFLINE_PASSPHRASE_MINIMUM_12_CHARACTERS');
    await accessStore.lock();
    await restored.lock();await rejectedStore.lock();await multi.lock();
    await store.lock();await lostStore.lock();await bs.lock();
    return {passed:tests.length,tests};
  };
  const outcome=process.argv.includes('--node') ? await run(pathToFileURL(resolve(root,'public/assets/ppms/offline.js')).href) : await page.evaluate(run,'/offline.js');
  if(browser) {
    const insecure=await browser.newPage();
    await insecure.goto(`http://ppms-uuid.test:${server.address().port}`);
    const compatibility=await insecure.evaluate(async()=>{
      const {createUuid}=await import('/uuid.js');
      const ids=Array.from({length:256},()=>createUuid());
      return {secure:isSecureContext,native:typeof crypto.randomUUID,randomBytes:typeof crypto.getRandomValues,ids};
    });
    assert.equal(compatibility.secure,false);
    assert.equal(compatibility.native,'undefined');
    assert.equal(compatibility.randomBytes,'function');
    assert.ok(compatibility.ids.every(id=>/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(id)));
    assert.equal(new Set(compatibility.ids).size,compatibility.ids.length);
    outcome.tests.push('Non-localhost HTTP origin generates secure UUIDs when randomUUID is naturally unavailable');
    outcome.passed++;
    await insecure.close();
  }
  outcome.environment=process.argv.includes('--node')?'Node WebCrypto with emulated IndexedDB':'Chromium with native IndexedDB/WebCrypto';
  assert.ok(outcome.passed>=20);console.log(JSON.stringify(outcome,null,2));
}finally{if(browser)await browser.close();await new Promise(r=>server.close(r));}
