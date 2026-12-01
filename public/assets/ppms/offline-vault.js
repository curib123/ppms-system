/** Encrypted IndexedDB vault, derived lookup indexes and atomic local editing. */
import { createUuid as uuid } from './uuid.js';
import { offlineGrantAccess, NEW_PASSPHRASE_MIN_LENGTH } from './offline-access.js';
import { SyncStatus, dirty, clone, message, bytes, logicalContext, scopeKey } from './offline-common.js';

const DB_NAME = 'ppms-offline-v1';
const ENCODER = new TextEncoder();
const DECODER = new TextDecoder();
const KDF_ITERATIONS = 600000;
const encode64 = value => {const data=new Uint8Array(value);let text='';for(let i=0;i<data.length;i+=16384)text+=String.fromCharCode(...data.subarray(i,i+16384));return btoa(text);};
const decode64 = value => Uint8Array.from(atob(value), c => c.charCodeAt(0));
const complete = transaction => new Promise((resolve,reject) => { transaction.oncomplete=resolve; transaction.onabort=()=>reject(transaction.error || message('LOCAL_WRITE_ABORTED')); transaction.onerror=()=>reject(transaction.error || message('LOCAL_WRITE_FAILED')); });
const result = request => new Promise((resolve,reject) => {request.onsuccess=()=>resolve(request.result); request.onerror=()=>reject(request.error);});
const transaction = (db, stores, mode='readonly') => {try{return db.transaction(stores,mode,{durability:mode==='readwrite'?'strict':'default'});}catch{return db.transaction(stores,mode);}};
const readPage = (source,range,limit=128) => new Promise((resolve,reject)=>{
  const rows=[];let size=0;const request=source.openCursor(range);
  request.onerror=()=>reject(request.error);
  request.onsuccess=()=>{
    const cursor=request.result;if(!cursor){resolve(rows);return;}
    const row=cursor.value;rows.push(row);size+=(row.data?.length || 0)+(row.key?.length || 0);
    // Stop after the row crossing 1 MiB, so a single large record remains readable.
    if(rows.length>=limit || size>=1048576){resolve(rows);return;}
    cursor.continue();
  };
});
const entityId = envelope => envelope.id || envelope.record?.id;
const checkLocalGeneration = (local,expected,editorSessionId) => {
  if(expected===undefined)return;
  if(!Number.isInteger(expected) || expected<0)throw message('INVALID_LOCAL_EDIT_VERSION');
  if(expected!==(local?.localEditVersion || 0) && (!editorSessionId || local?.editorSessionId!==editorSessionId)){
    throw message('LOCAL_DRAFT_CHANGED',{recordId:local?.id,currentLocalEditVersion:local?.localEditVersion || 0});
  }
};

function openDatabase() {
  return new Promise((resolve,reject)=>{
    const request=indexedDB.open(DB_NAME,2);
    request.onupgradeneeded=event=>{
      const db=request.result;
      if(event.oldVersion<1){
        db.createObjectStore('vaults',{keyPath:'userId'});
        const entries=db.createObjectStore('entries',{keyPath:'key'});
        entries.createIndex('scope','scope',{unique:false});
        entries.createIndex('userId','userId',{unique:false});
      }
      if(event.oldVersion<2){
        const entries=request.transaction.objectStore('entries');
        entries.createIndex('lookup','lookup',{unique:false,multiEntry:true});
        entries.createIndex('userKey',['userId','key'],{unique:true});
      }
    };
    request.onsuccess=()=>{request.result.onversionchange=()=>request.result.close(); resolve(request.result);};
    request.onerror=()=>reject(request.error);
    request.onblocked=()=>reject(message('LOCAL_DATABASE_UPGRADE_BLOCKED'));
  });
}
async function derive(passphrase,salt,iterations) {
  const material=await crypto.subtle.importKey('raw',ENCODER.encode(passphrase.normalize('NFKC')),'PBKDF2',false,['deriveKey']);
  return crypto.subtle.deriveKey({name:'PBKDF2',hash:'SHA-256',salt,iterations},material,{name:'AES-GCM',length:256},false,['encrypt','decrypt']);
}
async function deriveIndexKey(passphrase,salt,iterations) {
  const material=await crypto.subtle.importKey('raw',ENCODER.encode(passphrase.normalize('NFKC')),'PBKDF2',false,['deriveKey']);
  const domain=ENCODER.encode('PPMS_LOOKUP_V1');const separated=new Uint8Array(salt.length+domain.length);separated.set(salt);separated.set(domain,salt.length);
  return crypto.subtle.deriveKey({name:'PBKDF2',hash:'SHA-256',salt:separated,iterations},material,{name:'HMAC',hash:'SHA-256',length:256},false,['sign']);
}
const lookupValues = (kind,value) => {
  const labels={};if(!value || typeof value!=='object')return labels;
  const form=kind==='outputs'?value.targetPpmFormId:kind==='queue'?value.context?.ppmFormId:kind==='batches'?value.request?.ppmFormId:value.ppmFormId;
  if(form)labels.formId=form;
  if(kind==='queue' && value.mutation?.recordId)labels.recordId=value.mutation.recordId;
  if(kind==='records' && value.id)labels.recordId=value.id;
  if(value.status || value.state)labels.status=value.status || value.state;
  return labels;
};
async function encrypt(key,value,aad) {
  const iv=crypto.getRandomValues(new Uint8Array(12));
  const data=await crypto.subtle.encrypt({name:'AES-GCM',iv,additionalData:ENCODER.encode(aad)},key,ENCODER.encode(JSON.stringify(value)));
  return {iv:encode64(iv),data:encode64(new Uint8Array(data))};
}
async function decrypt(key,value,aad) {
  const data=await crypto.subtle.decrypt({name:'AES-GCM',iv:decode64(value.iv),additionalData:ENCODER.encode(aad)},key,decode64(value.data));
  return JSON.parse(DECODER.decode(data));
}

export class OfflineStore {
  static async open(options, passphrase) {
    if (typeof options==='string') options={userId:options,passphrase};
    const {userId}=options || {}; const secret=options?.passphrase ?? options?.pin;
    if (!globalThis.crypto?.subtle || !globalThis.indexedDB) throw message('SECURE_OFFLINE_STORAGE_UNAVAILABLE');
    if (typeof userId!=='string' || !userId || typeof secret!=='string' || secret.length<8) throw message('OFFLINE_PASSPHRASE_MINIMUM_8_CHARACTERS');
    const db=await openDatabase();
    const initialize=async()=>{
      let meta=await result(transaction(db,'vaults').objectStore('vaults').get(userId));
      if (meta) {
        const key=await derive(secret,decode64(meta.salt),meta.iterations);
        try {const check=await decrypt(key,meta.check,`vault:${userId}`); if(check.value!=='PPMS_VAULT_V1') throw new Error();}
        catch {db.close(); throw message('OFFLINE_UNLOCK_FAILED');}
        return new OfflineStore(db,userId,key,await deriveIndexKey(secret,decode64(meta.salt),meta.iterations));
      }
      if (secret.normalize('NFKC').length < NEW_PASSPHRASE_MIN_LENGTH) {
        db.close(); throw message('NEW_OFFLINE_PASSPHRASE_MINIMUM_12_CHARACTERS');
      }
      const salt=crypto.getRandomValues(new Uint8Array(16)); const key=await derive(secret,salt,KDF_ITERATIONS);
      meta={userId,salt:encode64(salt),iterations:KDF_ITERATIONS,indexVersion:1,createdAt:new Date().toISOString(),check:await encrypt(key,{value:'PPMS_VAULT_V1'},`vault:${userId}`)};
      const tx=transaction(db,'vaults','readwrite'); tx.objectStore('vaults').add(meta); await complete(tx);
      return new OfflineStore(db,userId,key,await deriveIndexKey(secret,salt,KDF_ITERATIONS));
    };
    const store=globalThis.navigator?.locks ? await navigator.locks.request(`ppms-vault-init:${userId}`,initialize) : await initialize();
    try{await store.prepareIndexes();}catch(error){await store.lock();throw error;}
    store.persistent=globalThis.navigator?.storage?.persist ? await navigator.storage.persist().catch(()=>false) : false;
    return store;
  }
  static async restore(bundle,passphrase) {
    if(bundle?.format!=='ppms-encrypted-vault-v1' || !bundle.vault?.userId || !Array.isArray(bundle.entries)
        || bundle.entries.length>50000 || bytes(bundle)>67108864)throw message('INVALID_OFFLINE_BACKUP');
    const meta=bundle.vault,userId=meta.userId;
    if(typeof userId!=='string' || userId.length>191 || typeof passphrase!=='string' || passphrase.length<8
        || meta.iterations!==KDF_ITERATIONS || decode64(meta.salt).length!==16 || !Number.isSafeInteger(meta.version || 0) || (meta.version || 0)<0)throw message('INVALID_OFFLINE_BACKUP');
    const key=await derive(passphrase,decode64(meta.salt),meta.iterations);
    try{if((await decrypt(key,meta.check,`vault:${userId}`)).value!=='PPMS_VAULT_V1')throw new Error();}
    catch{throw message('OFFLINE_UNLOCK_FAILED');}
    const keys=new Set();
    for(const entry of bundle.entries){
      if(entry.userId!==userId || typeof entry.scope!=='string' || !entry.scope.startsWith(`${userId}:`)
          || typeof entry.key!=='string' || !entry.key.startsWith(`${entry.scope}:`) || keys.has(entry.key))throw message('INVALID_OFFLINE_BACKUP');
      keys.add(entry.key);
      try{await decrypt(key,entry,entry.key);}catch{throw message('OFFLINE_BACKUP_INTEGRITY_FAILED');}
    }
    const db=await openDatabase();
    try{
      if(await result(transaction(db,'vaults').objectStore('vaults').get(userId)))throw message('EXISTING_VAULT_MUST_NOT_BE_OVERWRITTEN');
      const tx=transaction(db,['vaults','entries'],'readwrite');const done=complete(tx);
      // Lookup metadata is derived from authenticated ciphertext, never trusted from a backup.
      tx.objectStore('vaults').add({...meta,indexVersion:0});for(const entry of bundle.entries){const copy={...entry};delete copy.lookup;tx.objectStore('entries').add(copy);}await done;
    }finally{db.close();}
    return OfflineStore.open({userId,passphrase});
  }
  static async listVaults() {
    const db=await openDatabase(); const values=await result(transaction(db,'vaults').objectStore('vaults').getAll()); db.close();
    return values.map(({userId,createdAt})=>({userId,createdAt}));
  }
  constructor(db,userId,key,indexKey) {this.db=db;this.userId=userId;this.key=key;this.indexKey=indexKey;this.serial=Promise.resolve();this.persistent=false;}
  assertUnlocked() {if(!this.key) throw message('OFFLINE_VAULT_LOCKED');}
  keyFor(kind,id) {return `${this.userId}:${kind}:${id}`;}
  async exclusive(work) {
    const execute=async()=>{const meta=await result(transaction(this.db,'vaults').objectStore('vaults').get(this.userId));this.writeVersion=meta.version || 0;return work();};
    const run=async()=>{this.assertUnlocked();return globalThis.navigator?.locks ? navigator.locks.request(`ppms-vault:${this.userId}`,execute) : execute();};
    const promise=this.serial.then(run,run); this.serial=promise.catch(()=>{}); return promise;
  }
  async get(kind,id) {
    this.assertUnlocked(); const row=await result(transaction(this.db,'entries').objectStore('entries').get(this.keyFor(kind,id)));
    return row ? decrypt(this.key,row,row.key) : null;
  }
  async lookupTag(kind,dimension,value) {
    const signed=await crypto.subtle.sign('HMAC',this.indexKey,ENCODER.encode(JSON.stringify([this.userId,kind,dimension,String(value)])));
    return encode64(signed);
  }
  async indexesFor(kind,value,key) {
    const labels=Object.entries(lookupValues(kind,value)).sort(([a],[b])=>a.localeCompare(b));const indexes=[];
    for(let mask=1;mask<2**labels.length;mask++){
      const selected=labels.filter((_,index)=>mask & (1<<index));
      const dimension=selected.map(([name])=>name).join('+');
      const label=selected.length===1?selected[0][1]:JSON.stringify(selected.map(([,value])=>String(value)));
      indexes.push([await this.lookupTag(kind,dimension,label),key]);
    }
    return indexes;
  }
  async prepareIndexes() {
    return this.exclusive(async()=>{
      const meta=await result(transaction(this.db,'vaults').objectStore('vaults').get(this.userId));
      if(meta.indexVersion===1)return;
      let after='';
      while(true){
        const range=IDBKeyRange.bound([this.userId,after],[this.userId,'\uffff'],Boolean(after));
        const rows=await readPage(transaction(this.db,'entries').objectStore('entries').index('userKey'),range);
        if(!rows.length)break;
        const indexed=await Promise.all(rows.map(async row=>{
          const kind=row.scope.slice(this.userId.length+1);const value=await decrypt(this.key,row,row.key);
          return {...row,lookup:await this.indexesFor(kind,value,row.key)};
        }));
        await this.writeRows(indexed);after=rows.at(-1).key;
      }
      await this.writeRows([],[],{indexVersion:1});
    });
  }
  async *scan(kind,options={}) {
    this.assertUnlocked();
    const filters=Object.entries(options).filter(([key,value])=>['formId','recordId','status'].includes(key) && value!==undefined && value!==null).sort(([a],[b])=>a.localeCompare(b));
    const dimension=filters.map(([name])=>name).join('+');
    const label=filters.length===1?filters[0][1]:JSON.stringify(filters.map(([,value])=>String(value)));
    const tag=filters.length?await this.lookupTag(kind,dimension,label):null;
    let after=options.after || '';const prefix=this.keyFor(kind,'');
    if(typeof after!=='string' || (after && !after.startsWith(prefix)))throw message('INVALID_LOCAL_CURSOR');
    const pageSize=Number.isInteger(options.pageSize)?Math.max(1,Math.min(128,options.pageSize)):128;
    while(true){
      this.assertUnlocked();const entries=transaction(this.db,'entries').objectStore('entries');
      const range=tag?IDBKeyRange.bound([tag,after],[tag,'\uffff'],Boolean(after))
        :IDBKeyRange.bound(after || prefix,prefix+'\uffff',Boolean(after));
      const rows=await readPage(tag?entries.index('lookup'):entries,range,pageSize);
      if(!rows.length)return;
      // Decrypt a bounded page, not an entire user collection in a Promise.all burst.
      const values=await Promise.all(rows.map(row=>decrypt(this.key,row,row.key)));
      for(let i=0;i<rows.length;i++){
        const labels=lookupValues(kind,values[i]);
        if(filters.every(([key,value])=>String(labels[key])===String(value)))yield {key:rows[i].key,value:values[i]};
      }
      after=rows.at(-1).key;
    }
  }
  async list(kind,options={}) {
    const values=[];for await(const row of this.scan(kind,options))values.push(row.value);return values;
  }
  async listPage(kind,{limit=100,...options}={}) {
    if(!Number.isInteger(limit) || limit<1 || limit>1000)throw message('INVALID_LOCAL_PAGE_SIZE');
    const rows=[];for await(const row of this.scan(kind,{...options,pageSize:Math.min(128,limit+1)})){rows.push(row);if(rows.length>limit)break;}
    return {items:rows.slice(0,limit).map(row=>row.value),nextCursor:rows.length>limit?rows[limit-1].key:null};
  }
  async pendingQueue(filters={}) {
    return (await Promise.all([SyncStatus.PENDING_SYNC,SyncStatus.SYNCING,SyncStatus.FAILED,SyncStatus.CONFLICT]
      .map(status=>this.list('queue',{...filters,status})))).flat().filter(entry=>!entry.resolved);
  }
  async incompleteBatches(formId) {
    return (await Promise.all(['PENDING','SYNCING','BLOCKED'].map(status=>this.list('batches',{formId,status})))).flat();
  }
  async offlineAccess(ppmFormId,{context,now=Date.now()}={}) {
    this.assertUnlocked();
    const saved=await this.get('settings',`context:${ppmFormId}`)
      || await this.get('settings',`form-context:${ppmFormId}`);
    const grant=await this.get('grants',ppmFormId) || saved?.grant || context?.grant;
    return offlineGrantAccess(grant,{userId:this.userId,ppmFormId,context:saved?.accessRevoked?saved:(context || saved),now});
  }
  async assertFormAccess(ppmFormId,options) {
    const access=await this.offlineAccess(ppmFormId,options);
    if(!access.allowed)throw message(access.code,{ppmFormId,expiresAt:access.expiresAt});
    return access;
  }
  async storageStatus() {
    const storage=globalThis.navigator?.storage;
    const estimate=storage?.estimate ? await storage.estimate().catch(()=>({})) : {};
    const persistent=storage?.persisted ? await storage.persisted().catch(()=>this.persistent) : this.persistent;
    return {persistent,usage:estimate.usage ?? null,quota:estimate.quota ?? null};
  }
  async write(puts=[],removes=[]) {
    this.assertUnlocked();
    // Encrypt before opening the transaction. Crypto awaits cannot accidentally auto-commit half a queue update.
    const rows=await Promise.all(puts.map(async ({kind,id,value})=>{
      const key=this.keyFor(kind,id);return {key,userId:this.userId,scope:`${this.userId}:${kind}`,lookup:await this.indexesFor(kind,value,key),...await encrypt(this.key,value,key)};
    }));
    await this.writeRows(rows,removes);
  }
  async writeRows(rows,removes=[],metadata={}) {
    const tx=transaction(this.db,['vaults','entries'],'readwrite');const done=complete(tx);let conflict=false;
    const request=tx.objectStore('vaults').get(this.userId);
    request.onsuccess=()=>{
      const meta=request.result;
      if((meta.version || 0)!==this.writeVersion){conflict=true;tx.abort();return;}
      tx.objectStore('vaults').put({...meta,...metadata,version:this.writeVersion+1});
      const entries=tx.objectStore('entries');rows.forEach(row=>entries.put(row));removes.forEach(({kind,id})=>entries.delete(this.keyFor(kind,id)));
    };
    try{await done;}catch(error){if(conflict)throw message('LOCAL_CONCURRENT_CHANGE');throw error;}
    this.writeVersion++;

  }
  async put(kind,id,value) {return this.exclusive(()=>this.write([{kind,id,value}]));}
  async remove(kind,id) {
    if (['records','queue','batches'].includes(kind)) throw message('USE_SAFE_RECORD_OR_QUEUE_OPERATION');
    return this.exclusive(()=>this.write([],[{kind,id}]));
  }
  async saveDraft(record) {
    return this.exclusive(async()=>{
      const id=entityId(record);if(!id) throw message('RECORD_ID_REQUIRED');
      const old=await this.get('records',id);
      checkLocalGeneration(old,record.expectedLocalEditVersion,record.editorSessionId);
      const value={...old,...clone(record),id,ppmFormId:record.ppmFormId || record.record?.ppmFormId || old?.ppmFormId,
        editorSessionId:typeof record.editorSessionId==='string' ? record.editorSessionId : null,
        dataJson:clone(record.dataJson ?? record.revision?.dataJson ?? old?.dataJson ?? {}),
        localBaseRevisionNo:Number(record.localBaseRevisionNo ?? record.editBaseRevisionNo ?? (dirty(old)?(old.localBaseRevisionNo ?? 0):undefined) ?? record.revision?.revisionNo ?? record.serverRevisionNo ?? record.record?.currentRevisionNo ?? old?.localBaseRevisionNo ?? 0),
        status:old?.status && old.status!==SyncStatus.SYNCED ? old.status : SyncStatus.SAVED_LOCALLY,
        localEditVersion:(old?.localEditVersion || 0)+1,updatedLocallyAt:new Date().toISOString()};
      if(!Number.isInteger(value.localBaseRevisionNo) || value.localBaseRevisionNo<0)throw message('INVALID_BASE_REVISION');
      delete value.expectedLocalEditVersion;
      await this.write([{kind:'records',id,value}]);return value;
    });
  }
  async listRecords(ppmFormId) {return (await this.list('records',{formId:ppmFormId})).sort((a,b)=>(b.updatedLocallyAt||b.record?.updatedAt||'').localeCompare(a.updatedLocallyAt||a.record?.updatedAt||''));}
  async queueMutation(context, supplied) {
    return this.exclusive(async()=>{
      const input=clone(supplied); const userId=input.userId || context.userId || context.user?.id || this.userId;
      if(userId!==this.userId) throw message('ORIGINAL_AUTHOR_MISMATCH');
      if(!context.ppmFormId || !context.deviceId || !Number.isInteger(Number(context.leaseVersion))) throw message('DEVICE_ASSIGNMENT_REQUIRED');
      await this.assertFormAccess(context.ppmFormId,{context});
      if(!input.recordId) throw message('RECORD_ID_REQUIRED');
      const form=await this.get('forms',context.ppmFormId);
      const permission=input.operationType==='CREATE_DRAFT'?'canCreate':'canEdit';
      if(form?.permissions?.[permission]===false)throw message('OFFLINE_PERMISSION_DENIED');
      const all=(await this.pendingQueue({recordId:input.recordId})).sort((a,b)=>a.order-b.order);
      if (input.operationType!=='CONFLICT_RESOLUTION' && all.some(q=>['FAILED','CONFLICT'].includes(q.status) && !q.resolved)) throw message('MUTATION_RECONCILIATION_REQUIRED');
      const pending=all.filter(q=>['PENDING_SYNC','SYNCING'].includes(q.status));
      const last=input.operationType==='CONFLICT_RESOLUTION'?null:pending.at(-1);const local=await this.get('records',input.recordId);
      checkLocalGeneration(local,context.expectedLocalEditVersion,context.editorSessionId);
      const editorSessionId=typeof context.editorSessionId==='string' ? context.editorSessionId : null;
      const sameEditor=Boolean(editorSessionId && last?.editorSessionId===editorSessionId);
      if(input.operationType==='CREATE_DRAFT' && pending.some(q=>q.mutation.operationType==='CREATE_DRAFT'))input.operationType='UPDATE_DRAFT';
      let base=Number(input.baseRevisionNo ?? local?.localBaseRevisionNo ?? local?.serverRevisionNo ?? local?.record?.currentRevisionNo ?? 0);
      let prior=null;
      if(last && sameEditor && !last.batchId && last.mutation.userId===userId && ['CREATE_DRAFT','UPDATE_DRAFT'].includes(last.mutation.operationType)
          && input.operationType==='UPDATE_DRAFT' && scopeKey(last.context)===scopeKey(context)) {
        prior=last;base=last.mutation.baseRevisionNo;
        Object.assign(input,{operationType:last.mutation.operationType,clientMutationId:last.id});
      } else if(last && sameEditor) {base=Math.max(base,last.mutation.baseRevisionNo+1);}
      if(!Number.isInteger(base) || base<0) throw message('INVALID_BASE_REVISION');
      const id=input.clientMutationId || uuid();
      const existing=await this.get('queue',id);
      if(existing && existing!==prior && (!prior || existing.id!==prior.id))throw message('LOCAL_MUTATION_ID_REUSED');
      const mutation={...(prior?.mutation || {}),...input,clientMutationId:id,userId,baseRevisionNo:base};
      if(last && sameEditor && !prior) mutation.dependsOnMutationId=last.id;
      if(context.authorProof) mutation.authorProof=context.authorProof;
      const counter=(await this.get('settings','queueCounter')) || 0;
      const localEditVersion=(local?.localEditVersion || 0)+1;
      const queued={id,context:logicalContext(context),mutation,status:SyncStatus.PENDING_SYNC,order:prior?.order ?? counter+1,
        editorSessionId,
        localEditVersion,createdAt:prior?.createdAt || new Date().toISOString(),batchId:null};
      const envelope={...local,id:input.recordId,ppmFormId:context.ppmFormId,dataJson:clone(input.dataJson ?? local?.dataJson ?? {}),
        editorSessionId,localEditVersion,localBaseRevisionNo:base,
        status:SyncStatus.PENDING_SYNC,error:null,updatedLocallyAt:new Date().toISOString(),pendingDeletion:input.operationType==='DELETE_RECORD'};
      await this.write([{kind:'queue',id,value:queued},{kind:'records',id:input.recordId,value:envelope},
        {kind:'settings',id:'queueCounter',value:prior?counter:counter+1}]);
      return {mutationId:id,recordId:input.recordId,status:SyncStatus.PENDING_SYNC,baseRevisionNo:base};
    });
  }
  async removeDraft(id) {
    return this.exclusive(async()=>{
      const local=await this.get('records',id);
      const queue=await this.pendingQueue({recordId:id});
      if(dirty(local)||queue.length) throw message('UNSYNCHRONIZED_RECORD_PROTECTED');
      await this.write([],[{kind:'records',id}]);
    });
  }
  async exportVault() {
    this.assertUnlocked(); const tx=transaction(this.db,['vaults','entries']);
    const [vault,entries]=await Promise.all([result(tx.objectStore('vaults').get(this.userId)),result(tx.objectStore('entries').index('userId').getAll(this.userId))]);
    return {format:'ppms-encrypted-vault-v1',exportedAt:new Date().toISOString(),vault,entries};
  }
  async lock() {await this.serial;this.key=null;this.indexKey=null;this.db.close();}
}

