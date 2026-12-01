/** Durable original-author synchronization. Public exports remain compatible with existing clients. */
import { createUuid as uuid } from './uuid.js';
import { SyncStatus, dirty, clone, message, bytes, logicalContext, scopeKey, batchLimit, businessDate, localReconciliationCode, isUnattemptedReconciliation } from './offline-common.js';
export { SyncStatus, isUnattemptedReconciliation } from './offline-common.js';
export { OfflineStore } from './offline-vault.js';
export { NEW_PASSPHRASE_MIN_LENGTH } from './offline-access.js';

/** Applying an older feed page must never roll back a newer data revision or pending local edits. */
export function mergeProjection(local, projection, sequence='0') {
  const id=projection?.record?.id;if(!id)return local;
  const incoming=Number(projection.record.currentRevisionNo || projection.revision?.revisionNo || 0);
  const known=Number(local?.serverRevisionNo || local?.server?.record?.currentRevisionNo || 0);
  const oldSequence=BigInt(local?.lastEventSequence || '0'),nextSequence=BigInt(sequence || '0');
  if(incoming<known || (incoming===known && nextSequence<oldSequence)) return local;
  const isDeleted=Boolean(projection.deleted || projection.record.archivedAt);
  const value={...local,id,ppmFormId:projection.record.ppmFormId,server:clone(projection),serverRevisionNo:incoming,
    lastEventSequence:String(nextSequence>oldSequence?nextSequence:oldSequence),record:clone(projection.record),revision:clone(projection.revision),
    reviewReference:clone(projection.reviewReference || null),traceLinks:clone(projection.traceLinks || []),revalidations:clone(projection.revalidations || [])};
  if(dirty(local)) {
    value.localBaseRevisionNo=Number(local.localBaseRevisionNo ?? 0);
    if(isDeleted){value.remoteDeleted=true;value.status=SyncStatus.CONFLICT;value.error='RECORD_DELETED_ON_SERVER';}
  } else {value.dataJson=clone(projection.revision?.dataJson || {});value.localBaseRevisionNo=incoming;value.traceSelections=(projection.traceLinks || []).map(link=>({connectionId:link.connectionId,sourceTraceOutputId:link.sourceTraceOutputId,inputPath:link.downstreamInputKey}));value.status=SyncStatus.SYNCED;value.deleted=isDeleted;value.remoteDeleted=false;}
  return value;
}

export class SyncEngine {
  constructor({store,request,onStatus=()=>{}}) {this.store=store;this.request=request;this.onStatus=onStatus;this.context=null;this.running=null;this.timer=null;this.stopped=true;this.shutdown=false;this.runController=null;this.requests=new Set();this.online=()=>this.sync().catch(()=>{});}
  async configure(context) {
    if(context.user?.id && context.user.id!==this.store.userId) throw message('ORIGINAL_AUTHOR_MISMATCH');
    this.context={...context,userId:context.userId || context.user?.id || this.store.userId};
    await this.store.exclusive(async()=>{
      const old=await this.store.get('settings',`context:${context.ppmFormId}`);
      const puts=[{kind:'settings',id:`context:${context.ppmFormId}`,value:this.context}];
      if(context.grant)puts.push({kind:'grants',id:context.ppmFormId,value:context.grant});
      if(old && scopeKey(old)!==scopeKey(this.context))puts.push({kind:'settings',id:`needsBootstrap:${context.ppmFormId}`,value:true});
      await this.store.write(puts);
    });
    return this.context;
  }
  requireContext(){if(!this.context)throw message('SYNC_CONTEXT_REQUIRED');return this.context;}
  async call(path,body,method='POST') {
    const c=this.requireContext();
    if(this.shutdown || this.runController?.signal.aborted)throw message('SYNC_STOPPED');
    const controller=new AbortController();const runSignal=this.runController?.signal;
    const abort=()=>controller.abort();runSignal?.addEventListener('abort',abort,{once:true});this.requests.add(controller);
    try{return await this.request(path,{method,body,deviceToken:c.deviceToken,signal:controller.signal,scope:'sync'});}
    catch(error){
      if(['USER_ACCESS_REVOKED','FORM_UNAVAILABLE','FORM_PERMISSION_DENIED','DEVICE_REVOKED','DEVICE_UNAVAILABLE',
        'DEVICE_AUTHENTICATION_REQUIRED','DEVICE_LEASE_INVALID','OFFLINE_ACCESS_DISABLED','AUTHOR_ACCESS_REVOKED'].includes(error.error || error.code)){
        await this.store.put('grants',c.ppmFormId,{revoked:true,reason:error.error || error.code,observedAt:new Date().toISOString()});
      }
      throw error;
    }finally{runSignal?.removeEventListener('abort',abort);this.requests.delete(controller);}
  }
  notify(status,details={}){this.onStatus({status,ppmFormId:this.context?.ppmFormId,...details});}
  start(){this.stopped=false;this.shutdown=false;globalThis.addEventListener?.('online',this.online);this.schedule(1000);}
  stop(){this.stopped=true;this.shutdown=true;clearTimeout(this.timer);globalThis.removeEventListener?.('online',this.online);}
  async stopAndWait({cancelAfterMs=1000}={}){
    this.stop();const abort=()=>{this.runController?.abort();for(const controller of this.requests)controller.abort();};
    if(!this.running){abort();return;}
    // Give a promptly returning response time to commit its receipt before cancelling a hung request.
    const timer=setTimeout(abort,Math.max(0,Math.min(10000,cancelAfterMs)));
    try{await this.running.catch(()=>{});}finally{clearTimeout(timer);}
  }
  schedule(delay=15000){clearTimeout(this.timer);if(!this.stopped)this.timer=setTimeout(()=>this.sync().catch(()=>{}),delay);}
  async bootstrap({recoverAcknowledgement=true}={}) {
    const c=this.requireContext();let pageToken;const snapshotId=uuid();
    const assignments=new Map(),personnel=new Map();
    do {
      const page=await this.call('/sync/bootstrap',{...logicalContext(c),referencePaging:true,...(pageToken?{pageToken}:{})});
      if(page.maxBatchSize!==undefined)this.context={...this.context,maxBatchSize:batchLimit(page.maxBatchSize)};
      if(page.plantTimezone)this.context={...this.context,plantTimezone:page.plantTimezone};
      for(const assignment of page.areaAssignments || [])assignments.set(assignment.id,assignment);
      for(const person of page.personnel || [])personnel.set(person.id,person);
      await this.store.exclusive(async()=>{
        const puts=[];
        const cachedForm=await this.store.get('forms',c.ppmFormId);
        puts.push({kind:'forms',id:c.ppmFormId,value:{...cachedForm,...page.form,plantTimezone:page.plantTimezone,
          ...(!page.hasMore?{areaAssignments:[...assignments.values()],personnel:[...personnel.values()]}:{})}});
        puts.push({kind:'connections',id:c.ppmFormId,value:page.connections});
        for(const template of page.templates)puts.push({kind:'templates',id:template.id,value:template});
        const own=page.sources.find(source=>source.sourcePpmFormId===c.ppmFormId);
        for(const projection of page.records){const old=await this.store.get('records',projection.record.id);const value=mergeProjection(old,projection,own?.sequence || '0');puts.push({kind:'records',id:projection.record.id,value:{...value,snapshotId}});}
        for(const source of page.sources)for(const output of source.outputs)puts.push({kind:'outputs',id:`${c.ppmFormId}:${output.id}`,value:{...output,targetPpmFormId:c.ppmFormId,sourcePpmFormId:source.sourcePpmFormId,snapshotId}});
        puts.push({kind:'settings',id:`bootstrap:${c.ppmFormId}`,value:{snapshotId,pageToken:page.pageToken,complete:!page.hasMore}});
        if(!page.hasMore){
          // Persist the complete snapshot and its ack proofs atomically before acknowledging any boundary.
          for(const source of page.sources)puts.push({kind:'cursors',id:`${c.ppmFormId}:${source.sourcePpmFormId}`,value:{sourcePpmFormId:source.sourcePpmFormId,sequence:source.sequence,cursorToken:source.cursorToken,needsAck:true}});
          puts.push({kind:'settings',id:`sources:${c.ppmFormId}`,value:page.sources.map(source=>source.sourcePpmFormId)});
          puts.push({kind:'settings',id:`needsBootstrap:${c.ppmFormId}`,value:false});
        }
        const removes=[];
        if(!page.hasMore){
          const written=new Set(puts.map(p=>`${p.kind}:${p.id}`));
          for(const output of await this.store.list('outputs',{formId:c.ppmFormId}))if(output.targetPpmFormId===c.ppmFormId && output.snapshotId!==snapshotId && !written.has(`outputs:${c.ppmFormId}:${output.id}`))removes.push({kind:'outputs',id:`${c.ppmFormId}:${output.id}`});
          // Evict only synchronized cache entries absent from the complete current cache window.
          for(const record of await this.store.list('records',{formId:c.ppmFormId}))if(record.ppmFormId===c.ppmFormId && !dirty(record) && record.snapshotId!==snapshotId && !written.has(`records:${record.id}`))removes.push({kind:'records',id:record.id});
        }
        await this.store.write(puts,removes);
      });
      pageToken=page.pageToken;
      if(!page.hasMore)break;
      if(!pageToken)throw message('INVALID_BOOTSTRAP_PAGE');
    } while(true);
    await this.acknowledgePending({recover:recoverAcknowledgement});
    await this.pull({recoverAcknowledgement});
    this.notify('READY');
  }
  async acknowledgePending({recover=true}={}) {
    const c=this.requireContext();
    const sources=await this.store.get('settings',`sources:${c.ppmFormId}`) || [];
    for(const source of sources){
      const id=`${c.ppmFormId}:${source}`;const cursor=await this.store.get('cursors',id);if(!cursor?.needsAck)continue;
      let acknowledged;
      try{acknowledged=await this.call('/sync/ack',{...logicalContext(c),cursorToken:cursor.cursorToken});}
      catch(error){
        if(!recover || (error.error || error.code)!=='PROOF_EXPIRED_OR_INVALID')throw error;
        // Never invent an acknowledgement or skip events. Obtain a fresh bounded snapshot
        // and proof; bootstrap preserves every dirty record while replacing clean cache data.
        await this.store.put('settings',`needsBootstrap:${c.ppmFormId}`,true);
        await this.bootstrap({recoverAcknowledgement:false});return;
      }
      if(BigInt(acknowledged.lastEventSequence)<BigInt(cursor.sequence))throw message('CURSOR_ACKNOWLEDGEMENT_INCOMPLETE');
      await this.store.put('cursors',id,{...cursor,needsAck:false});
    }
  }
  async pull({recoverAcknowledgement=true}={}) {
    const c=this.requireContext();await this.acknowledgePending({recover:recoverAcknowledgement});
    const sources=await this.store.get('settings',`sources:${c.ppmFormId}`) || [];
    for(const source of sources){
      let more=true;
      while(more){
        const cursorId=`${c.ppmFormId}:${source}`;const cursor=await this.store.get('cursors',cursorId);
        const page=await this.call('/sync/pull',{...logicalContext(c),sourcePpmFormId:source,afterSequence:cursor?.sequence || '0',limit:100});
        await this.store.exclusive(async()=>{
          const puts=[];const staged=new Map();const templates=new Map();
          for(const event of page.events){
            const projection=event.payloadJson;
            if(projection?.record?.id){
              const id=projection.record.id;const old=staged.get(id) || await this.store.get('records',id);
              staged.set(id,mergeProjection(old,projection,event.sequence));
            } else if(event.eventType==='TEMPLATE_PUBLISHED' && projection?.id){
              if(!templates.size)for(const template of await this.store.list('templates',{formId:c.ppmFormId}))if(template.ppmFormId===c.ppmFormId)templates.set(template.id,template);
              let active=true;
              for(const [id,template] of templates){
                if(id===projection.id || !Number(template.isActive))continue;
                const newer=String(template.publishedAt || '').localeCompare(String(projection.publishedAt || ''))>0
                  || (template.publishedAt===projection.publishedAt && BigInt(template.lastPublicationSequence || '0')>BigInt(event.sequence));
                if(newer)active=false;else templates.set(id,{...template,isActive:0});
              }
              templates.set(projection.id,{...projection,isActive:active?1:0,lastPublicationSequence:event.sequence});
            }
            else if(['TRACE_OUTPUT_PUBLISHED','TRACE_OUTPUT_RETIRED'].includes(event.eventType) && projection?.id){
              const id=`${c.ppmFormId}:${projection.id}`;const old=await this.store.get('outputs',id);
              puts.push({kind:'outputs',id,value:{...old,...projection,sourcePpmFormId:source,targetPpmFormId:c.ppmFormId,lastEventSequence:event.sequence}});
            }
          }
          staged.forEach((value,id)=>puts.push({kind:'records',id,value}));
          templates.forEach((value,id)=>puts.push({kind:'templates',id,value}));
          puts.push({kind:'cursors',id:cursorId,value:{sourcePpmFormId:source,sequence:page.nextSequence,cursorToken:page.cursorToken,needsAck:true}});
          await this.store.write(puts);
        });
        await this.acknowledgePending({recover:recoverAcknowledgement});more=page.hasMore;
      }
    }
  }
  async sealBatch() {
    const c=this.requireContext();
    return this.store.exclusive(async()=>{
      const batches=(await this.store.incompleteBatches(c.ppmFormId)).filter(b=>scopeKey(b.request)===scopeKey(c)).sort((a,b)=>a.createdAt.localeCompare(b.createdAt)||a.id.localeCompare(b.id));
      const all=(await this.store.pendingQueue({formId:c.ppmFormId})).filter(q=>scopeKey(q.context)===scopeKey(c)).sort((a,b)=>a.order-b.order);
      const byId=new Map(all.map(q=>[q.id,q]));const occupied=new Set();
      for(const mutation of [...all.map(q=>q.mutation),...batches.flatMap(b=>b.request.mutations)]){
        for(const id of [mutation.dependsOnMutationId,mutation.recoveryOfMutationId])if(id && !byId.has(id))byId.set(id,await this.store.get('queue',id));
      }
      const dependencyPuts=[],failedRecords=new Map(),knownBatches=new Map(batches.map(batch=>[batch.id,batch]));
      for(const entry of all){
        if(entry.batchId || entry.status!==SyncStatus.PENDING_SYNC || !entry.mutation.dependsOnMutationId)continue;
        const prior=byId.get(entry.mutation.dependsOnMutationId);if(!prior)continue;
        let terminal=false;
        if(['CONFLICT','REJECTED'].includes(prior.outcome?.status) && prior.batchId){
          if(!knownBatches.has(prior.batchId))knownBatches.set(prior.batchId,await this.store.get('batches',prior.batchId));
          terminal=knownBatches.get(prior.batchId)?.state==='COMPLETE';
        }else if(!prior.batchId && ['FAILED','RESOLVED'].includes(prior.status)){
          terminal=['DEVICE_ASSIGNMENT_CHANGED_RECONCILIATION_REQUIRED','DEPENDENCY_RECONCILIATION_REQUIRED'].includes(localReconciliationCode(prior));
        }
        if(!terminal)continue;
        const error={error:'DEPENDENCY_RECONCILIATION_REQUIRED',details:{dependsOnMutationId:prior.id,predecessorStatus:prior.outcome?.status || prior.status}};
        Object.assign(entry,{status:SyncStatus.FAILED,error,failedLocallyAt:new Date().toISOString()});
        dependencyPuts.push({kind:'queue',id:entry.id,value:entry});
        const local=failedRecords.get(entry.mutation.recordId) || await this.store.get('records',entry.mutation.recordId);
        // Keep a conflict comparison visible until it is explicitly resolved. No draft content or identity changes.
        if(local && local.status!==SyncStatus.CONFLICT)failedRecords.set(local.id,{...local,status:SyncStatus.FAILED,error});
      }
      failedRecords.forEach((value,id)=>dependencyPuts.push({kind:'records',id,value}));
      if(dependencyPuts.length)await this.store.write(dependencyPuts);
      for(const batch of batches){
        const ids=new Set(batch.mutationIds);
        const records=batch.request.mutations.map(m=>m.recordId);
        const ready=batch.state!=='BLOCKED' && (batch.nextAttemptAt || 0)<=Date.now()
          && records.every(id=>!occupied.has(id))
          && batch.request.mutations.every(m=>!m.dependsOnMutationId || ids.has(m.dependsOnMutationId)
            || byId.get(m.dependsOnMutationId)?.outcome?.status==='APPLIED');
        if(ready)return batch;
        records.forEach(id=>occupied.add(id));
      }
      // A retained terminal conflict must allow the explicit action that resolves it.
      // Keep uncertain batch reservations separate: a resolution cannot jump over them.
      const terminal=new Set(),conflicts=new Map();
      for(const entry of all){
        if(!['FAILED','CONFLICT'].includes(entry.status))continue;
        const recordId=entry.mutation.recordId;terminal.add(recordId);
        if(entry.status===SyncStatus.CONFLICT && entry.outcome?.conflictId){
          if(!conflicts.has(recordId))conflicts.set(recordId,new Set());
          conflicts.get(recordId).add(entry.outcome.conflictId);
        }
      }
      const reviewedRecovery=entry=>{
        const prior=byId.get(entry.mutation.recoveryOfMutationId);
        return prior?.resolved && prior.requeuedAs===entry.id && prior.mutation.recordId===entry.mutation.recordId
          && prior.mutation.userId===entry.mutation.userId && prior.context.ppmFormId===entry.context.ppmFormId;
      };
      const queue=all.filter(q=>q.status===SyncStatus.PENDING_SYNC && !q.batchId && !occupied.has(q.mutation.recordId)
        && (!terminal.has(q.mutation.recordId) || reviewedRecovery(q) || (q.mutation.operationType==='CONFLICT_RESOLUTION'
          && conflicts.get(q.mutation.recordId)?.has(q.mutation.conflictId))));
      if(!queue.length)return null;
      const id=uuid();const selected=[];const body={id,...logicalContext(c),businessDate:businessDate(c.plantTimezone),mutations:[]};
      for(const entry of queue){
        if(selected.length>=batchLimit(c.maxBatchSize))break;
        const predecessor=entry.mutation.dependsOnMutationId;
        if(predecessor && byId.get(predecessor)?.outcome?.status!=='APPLIED' && !selected.some(q=>q.id===predecessor))continue;
        const mutation=clone(entry.mutation);
        if(c.authorProof && mutation.userId===c.userId)mutation.authorProof=c.authorProof;
        const candidate={...body,mutations:[...body.mutations,mutation]};
        if(bytes(candidate)>1900000){if(!selected.length)throw message('OFFLINE_MUTATION_TOO_LARGE');break;}
        body.mutations.push(mutation);selected.push(entry);
      }
      if(!selected.length)return null;
      const batch={id,request:body,mutationIds:selected.map(q=>q.id),state:'PENDING',createdAt:new Date().toISOString(),attempts:0,nextAttemptAt:0};
      const puts=[{kind:'batches',id,value:batch}];
      for(const entry of selected)puts.push({kind:'queue',id:entry.id,value:{...entry,batchId:id}});
      await this.store.write(puts);return batch;
    });
  }
  async applyBatch(batch,response) {
    if(response?.id!==batch.id || !Array.isArray(response.results))throw message('INVALID_SYNC_RESPONSE');
    const byId=new Map(response.results.filter(r=>r.clientMutationId).map(r=>[r.clientMutationId,r]));
    for(const mutation of batch.request.mutations){
      const outcome=byId.get(mutation.clientMutationId);
      if(!outcome){if(response.recovered===true)continue;throw message('INVALID_SYNC_RESPONSE');}
      if(!['APPLIED','CONFLICT','REJECTED'].includes(outcome.status))throw message('INVALID_SYNC_RESPONSE');
      if(outcome.status==='APPLIED' && (typeof outcome.receiptId!=='string' || !outcome.receiptId || outcome.recordId!==mutation.recordId || !Number.isInteger(outcome.revisionNo) || outcome.revisionNo<1))throw message('INVALID_SYNC_RESPONSE');
      if(outcome.status==='CONFLICT' && typeof outcome.conflictId!=='string')throw message('INVALID_SYNC_RESPONSE');
    }
    await this.store.exclusive(async()=>{
      const puts=[];const queue=await this.store.pendingQueue({formId:batch.request.ppmFormId});const records=new Map();
      const included=new Set(queue.map(entry=>entry.id));
      for(const id of batch.mutationIds)if(!included.has(id)){const entry=await this.store.get('queue',id);if(entry)queue.push(entry);}
      for(const id of batch.mutationIds){
        const entry=queue.find(q=>q.id===id);if(!entry)throw message('LOCAL_MUTATION_MISSING');
        const outcome=byId.get(id);
        const validApplied=outcome?.status==='APPLIED' && typeof outcome.receiptId==='string' && outcome.recordId===entry.mutation.recordId && Number.isInteger(outcome.revisionNo);
        const status=validApplied?SyncStatus.SYNCED:outcome?.status==='CONFLICT'?SyncStatus.CONFLICT:SyncStatus.FAILED;
        const value={...entry,status,outcome:clone(outcome || {error:'SERVER_OUTCOME_MISSING'}),finishedAt:new Date().toISOString()};
        puts.push({kind:'queue',id,value});Object.assign(entry,value);
        const recordId=entry.mutation.recordId;const local=records.get(recordId)||await this.store.get('records',recordId)||{id:recordId,ppmFormId:entry.context.ppmFormId};
        if(validApplied){
          if(entry.mutation.operationType==='CONFLICT_RESOLUTION'){
            for(const old of queue)if(old.status===SyncStatus.CONFLICT && old.outcome?.conflictId===entry.mutation.conflictId){old.status='RESOLVED';old.resolved=true;puts.push({kind:'queue',id:old.id,value:old});}
          }
          local.serverRevisionNo=Math.max(local.serverRevisionNo || 0,outcome.revisionNo);
          // Storage ordering alone does not prove that another tab's newer draft descends from this edit.
          // Promote the edit base only for this exact snapshot or a proven same-editor descendant.
          if((local.localEditVersion||0)<=(entry.localEditVersion||0)
              || (entry.editorSessionId && entry.editorSessionId===local.editorSessionId)){
            local.localBaseRevisionNo=Math.max(local.localBaseRevisionNo ?? entry.mutation.baseRevisionNo,outcome.revisionNo);
          }
          if(entry.mutation.operationType==='CONFLICT_RESOLUTION' && entry.mutation.resolutionType==='KEEP_SERVER'
              && Number(local.server?.record?.currentRevisionNo)===outcome.revisionNo && (local.localEditVersion||0)<=(entry.localEditVersion||0)){
            local.dataJson=clone(local.server.revision?.dataJson || {});
            local.traceSelections=(local.server.traceLinks || []).map(link=>({connectionId:link.connectionId,sourceTraceOutputId:link.sourceTraceOutputId,inputPath:link.downstreamInputKey}));
          }
          local.record={...local.record,id:recordId,currentRevisionNo:local.serverRevisionNo};
          local.lastReceiptId=outcome.receiptId;
          if(entry.mutation.operationType==='DELETE_RECORD'){local.deleted=true;local.pendingDeletion=false;}
          // A newer unsent edit stays local even when an earlier immutable batch has committed.
          local.status=(local.localEditVersion||0)>(entry.localEditVersion||0)?SyncStatus.SAVED_LOCALLY:SyncStatus.SYNCED;
          local.error=null;
        }else{local.status=status;local.error=outcome?.status==='CONFLICT'?{error:'REVISION_CONFLICT',...clone(outcome)}:outcome?.error || 'SERVER_OUTCOME_MISSING';if(outcome?.conflictId){local.conflictId=outcome.conflictId;local.conflict=clone(outcome);}}
        records.set(recordId,local);
      }
      for(const [id,local] of records){
        const outstanding=queue.filter(q=>q.mutation.recordId===id && !q.resolved && ['PENDING_SYNC','SYNCING','FAILED','CONFLICT'].includes(q.status));
        if(outstanding.some(q=>q.status==='CONFLICT'))local.status=SyncStatus.CONFLICT;
        else if(outstanding.some(q=>q.status==='FAILED'))local.status=SyncStatus.FAILED;
        else if(outstanding.length)local.status=SyncStatus.PENDING_SYNC;
        puts.push({kind:'records',id,value:local});
      }
      puts.push({kind:'batches',id:batch.id,value:{...batch,state:'COMPLETE',response:clone(response),completedAt:new Date().toISOString()}});
      await this.store.write(puts);
    });
  }
  async reconcileChangedContexts() {
    const c=this.requireContext();
    const stale=(await this.store.incompleteBatches(c.ppmFormId)).filter(b=>scopeKey(b.request)!==scopeKey(c));
    for(const batch of stale){
      try{const saved=await this.call(`/sync/batches/${encodeURIComponent(batch.id)}`,undefined,'GET');if(saved.resultJson)await this.applyBatch(batch,saved.resultJson);}catch{}
    }
    await this.store.exclusive(async()=>{
      const puts=[];
      for(const entry of await this.store.pendingQueue({formId:c.ppmFormId})){
        if(entry.resolved || !['PENDING_SYNC','SYNCING'].includes(entry.status) || entry.context.ppmFormId!==c.ppmFormId || scopeKey(entry.context)===scopeKey(c))continue;
        const error='DEVICE_ASSIGNMENT_CHANGED_RECONCILIATION_REQUIRED';
        puts.push({kind:'queue',id:entry.id,value:{...entry,status:SyncStatus.FAILED,error}});
        const local=await this.store.get('records',entry.mutation.recordId);if(local)puts.push({kind:'records',id:local.id,value:{...local,status:SyncStatus.FAILED,error}});
      }
      if(puts.length)await this.store.write(puts);
    });
  }
  async synchronize() {
    const c=this.requireContext();if(globalThis.navigator?.onLine===false){this.notify('OFFLINE');return;}
    this.notify('SYNCING');
    if(await this.store.get('settings',`needsBootstrap:${c.ppmFormId}`))await this.bootstrap();
    await this.reconcileChangedContexts();
    await this.acknowledgePending();
    // Refresh only this authenticated author's grant. Never substitute another user's proof.
    const grant=await this.call('/sync/grants',logicalContext(c));
    if(grant.userId!==this.store.userId)throw message('ORIGINAL_AUTHOR_MISMATCH');
    this.context={...this.context,grant,authorProof:grant.authorProof,maxBatchSize:batchLimit(grant.maxBatchSize ?? this.context.maxBatchSize)};await this.store.put('grants',c.ppmFormId,grant);
    await this.store.put('settings',`context:${c.ppmFormId}`,this.context);
    let firstError=null;
    for(let count=0;count<100;count++){
      if(this.shutdown)break;
      let batch=await this.sealBatch();if(!batch)break;
      if(batch.nextAttemptAt>Date.now())break;
      batch={...batch,state:'SYNCING',attempts:batch.attempts+1};
      await this.store.exclusive(async()=>{
        const puts=[{kind:'batches',id:batch.id,value:batch}];
        for(const id of batch.mutationIds){const q=await this.store.get('queue',id);puts.push({kind:'queue',id,value:{...q,status:SyncStatus.SYNCING}});const r=await this.store.get('records',q.mutation.recordId);if(r)puts.push({kind:'records',id:r.id,value:{...r,status:SyncStatus.SYNCING}});}
        await this.store.write(puts);
      });
      try {
        // An interrupted batch keeps the exact body. Only its author proof can be refreshed: proofs are excluded from server identity.
        const request=clone(batch.request);
        for(const mutation of request.mutations)if(mutation.userId===c.userId)mutation.authorProof=this.context.authorProof;
        const response=await this.call('/sync/batches',request);await this.applyBatch(batch,response);
      }catch(error){
        // Only an explicit server guarantee of no acceptance permits a new batch envelope.
        // Mutation IDs and the rejected immutable request are retained for audit/recovery.
        if(error.error==='INVALID_BATCH_SIZE' && error.details?.accepted===false
            && Number.isInteger(error.details.maxBatchSize) && error.details.maxBatchSize>0
            && error.details.maxBatchSize<batch.request.mutations.length){
          await this.repartitionUnaccepted(batch,error.details.maxBatchSize);continue;
        }
        // Before treating changed credentials as rejection, look for a durable outcome through the authenticated read endpoint.
        if([401,403,409].includes(error.status)){
          try{const saved=await this.call(`/sync/batches/${encodeURIComponent(batch.id)}`,undefined,'GET');if(saved.resultJson){await this.applyBatch(batch,saved.resultJson);continue;}}catch{}
        }
        const permanent=Boolean(error.status && error.status<500 && error.status!==408 && error.status!==429 && !['BATCH_BUSY','SERVICE_UNAVAILABLE'].includes(error.error));
        const next=Date.now()+Math.min(300000,1000*2**Math.min(batch.attempts,8))+Math.floor(Math.random()*1000);
        await this.store.exclusive(async()=>{
          const puts=[{kind:'batches',id:batch.id,value:{...batch,state:permanent?'BLOCKED':'PENDING',nextAttemptAt:permanent?Number.MAX_SAFE_INTEGER:next,error:error.error || error.message}}];
          for(const id of batch.mutationIds){const q=await this.store.get('queue',id);const status=permanent?SyncStatus.FAILED:SyncStatus.PENDING_SYNC;puts.push({kind:'queue',id,value:{...q,status,error:error.error || error.message}});const r=await this.store.get('records',q.mutation.recordId);if(r)puts.push({kind:'records',id:r.id,value:{...r,status,error:error.error || error.message}});}
          await this.store.write(puts);
        });
        this.notify(permanent?'FAILED':'PENDING_SYNC',{error:error.error || error.message});
        if(!permanent || error.status===401)throw error;
        firstError ||= error;
      }
    }
    if(this.shutdown)return;
    await this.pull();
    const outstanding=await this.store.pendingQueue({formId:c.ppmFormId});
    this.notify(outstanding.some(q=>q.status==='CONFLICT')?'CONFLICT':outstanding.some(q=>q.status==='FAILED')?'FAILED':outstanding.length?'PENDING_SYNC':'SYNCED');
    if(firstError)throw firstError;
  }
  async repartitionUnaccepted(batch,maxBatchSize) {
    const context={...this.requireContext(),maxBatchSize:batchLimit(maxBatchSize)};
    await this.store.exclusive(async()=>{
      const puts=[{kind:'batches',id:batch.id,value:{...batch,state:'COMPLETE',rejectedBeforeAcceptance:true,
        error:'INVALID_BATCH_SIZE',maxBatchSize:context.maxBatchSize,completedAt:new Date().toISOString()}},
        {kind:'settings',id:`context:${context.ppmFormId}`,value:context}];
      for(const id of batch.mutationIds){
        const entry=await this.store.get('queue',id);
        if(!entry || entry.batchId!==batch.id)throw message('LOCAL_MUTATION_MISSING');
        puts.push({kind:'queue',id,value:{...entry,batchId:null,status:SyncStatus.PENDING_SYNC}});
        const record=await this.store.get('records',entry.mutation.recordId);
        if(record)puts.push({kind:'records',id:record.id,value:{...record,status:SyncStatus.PENDING_SYNC}});
      }
      await this.store.write(puts);
    });
    this.context=context;
  }
  async synchronizeAll() {
    const active=this.requireContext();
    const pendingForms=new Set((await Promise.all([SyncStatus.PENDING_SYNC,SyncStatus.SYNCING].map(status=>this.store.list('queue',{status})))).flat().filter(q=>!q.resolved).map(q=>q.context.ppmFormId));
    const contexts=new Map([[active.ppmFormId,active]]);
    for(const form of await this.store.list('forms')){
      if(!pendingForms.has(form.id) || contexts.has(form.id))continue;
      const saved=await this.store.get('settings',`context:${form.id}`);if(saved && saved.userId===this.store.userId)contexts.set(form.id,saved);
    }
    let activeUpdated=active,firstError=null;
    try {
      for(const context of contexts.values()){
        if(this.shutdown)break;
        this.context=context;
        try{await this.synchronize();}catch(error){this.notify(error.status===401?'SIGN_IN_REQUIRED':'FAILED',{error:error.error || error.message});firstError ||= error;}
        if(context.ppmFormId===active.ppmFormId)activeUpdated=this.context;
      }
    } finally {this.context=activeUpdated;}
    if(firstError)throw firstError;
  }
  async sync() {
    if(this.running)return this.running;
    this.shutdown=false;this.runController=new AbortController();
    const work=()=>this.synchronizeAll();
    // Prevent duplicate batches from two tabs; server idempotence still protects a crash/retry.
    this.running=(globalThis.navigator?.locks?navigator.locks.request(`ppms-sync:${this.store.userId}`,{signal:this.runController.signal},work):work()).finally(()=>{this.running=null;this.runController=null;this.schedule();});
    return this.running;
  }
  async retry() {
    const c=this.requireContext();await this.store.exclusive(async()=>{
      const puts=[];for(const batch of await this.store.incompleteBatches(c.ppmFormId))if(scopeKey(batch.request)===scopeKey(c))puts.push({kind:'batches',id:batch.id,value:{...batch,nextAttemptAt:0,state:'PENDING'}});await this.store.write(puts);
    });return this.sync();
  }
  async requeueRejected(id,{baseRevisionNo,dataJson,traceSelections,reason,reviewed=false}={}) {
    if(!reviewed || typeof reason!=='string' || !reason.trim() || !Number.isInteger(baseRevisionNo) || baseRevisionNo<0)throw message('EXPLICIT_RECONCILIATION_REQUIRED');
    const c=this.requireContext();
    return this.store.exclusive(async()=>{
      await this.store.assertFormAccess(c.ppmFormId,{context:c});
      const old=await this.store.get('queue',id);
      if(!old || old.resolved || old.mutation.userId!==this.store.userId || old.context.ppmFormId!==c.ppmFormId)throw message('MUTATION_NOT_RECONCILABLE');
      const unattempted=isUnattemptedReconciliation(old);
      if(!unattempted && old.outcome?.status!=='REJECTED')throw message('DURABLE_REJECTION_REQUIRED');
      const batch=old.batchId && await this.store.get('batches',old.batchId);
      if(!unattempted && (!batch || batch.state!=='COMPLETE'))throw message('BATCH_REQUIRES_ADMINISTRATIVE_RECOVERY');
      const newId=uuid();const mutation={...old.mutation,clientMutationId:newId,baseRevisionNo,authorProof:c.authorProof};
      delete mutation.dependsOnMutationId;
      mutation.recoveryOfMutationId=old.id;mutation.recoveryReason=reason.trim();
      if(old.batchId){mutation.recoveryOfBatchId=old.batchId;delete mutation.recoverySource;}else{mutation.recoverySource='LOCAL_UNATTEMPTED';delete mutation.recoveryOfBatchId;}
      if(mutation.operationType==='CREATE_DRAFT' && baseRevisionNo>0)mutation.operationType='UPDATE_DRAFT';
      if(dataJson!==undefined)mutation.dataJson=clone(dataJson);if(traceSelections!==undefined)mutation.traceSelections=clone(traceSelections);
      const counter=(await this.store.get('settings','queueCounter')) || 0;
      const local=await this.store.get('records',old.mutation.recordId);
      const localEditVersion=(local?.localEditVersion || 0)+1;
      const fresh={id:newId,context:logicalContext(c),mutation,status:SyncStatus.PENDING_SYNC,order:counter+1,
        localEditVersion,editorSessionId:null,createdAt:new Date().toISOString(),batchId:null,recoveryOf:id,recoveryReason:reason.trim()};
      await this.store.write([{kind:'queue',id,value:{...old,status:'RESOLVED',resolved:true,requeuedAs:newId,recoveryReason:reason.trim()}},
        {kind:'queue',id:newId,value:fresh},{kind:'settings',id:'queueCounter',value:counter+1},
        {kind:'records',id:old.mutation.recordId,value:{...local,dataJson:clone(mutation.dataJson ?? local?.dataJson ?? {}),localEditVersion,editorSessionId:null,localBaseRevisionNo:baseRevisionNo,status:SyncStatus.PENDING_SYNC,error:null}}]);
      return fresh;
    });
  }
  async reconcileBatch(id) {
    const batch=await this.store.get('batches',id);if(!batch)throw message('LOCAL_BATCH_NOT_FOUND');
    const saved=await this.call(`/sync/batches/${encodeURIComponent(id)}`,undefined,'GET');
    if(!saved.resultJson)throw message('BATCH_REQUIRES_ADMINISTRATIVE_RECOVERY');
    await this.applyBatch(batch,saved.resultJson);return saved.resultJson;
  }
}
