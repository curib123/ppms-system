/** Shared offline value helpers; no storage or network effects. */
const ENCODER = new TextEncoder();
export const SyncStatus = Object.freeze({SAVED_LOCALLY:'SAVED_LOCALLY',PENDING_SYNC:'PENDING_SYNC',SYNCING:'SYNCING',SYNCED:'SYNCED',FAILED:'FAILED',CONFLICT:'CONFLICT'});
export const dirty = value => value && value.status !== SyncStatus.SYNCED;
export const clone = value => structuredClone(value);
export const message = (code, details) => Object.assign(new Error(code), {code,error:code,details});
export const bytes = value => ENCODER.encode(JSON.stringify(value)).byteLength;
export const logicalContext = context => ({ppmFormId:context.ppmFormId,deviceId:context.deviceId,leaseVersion:Number(context.leaseVersion)});
export const scopeKey = context => `${context.ppmFormId}:${context.deviceId}:${context.leaseVersion}`;
export const batchLimit = value => Number.isInteger(Number(value)) && Number(value)>0 ? Math.min(500,Number(value)) : 50;
export const businessDate = timezone => {const parts=new Intl.DateTimeFormat('en',{timeZone:timezone || 'Asia/Manila',year:'numeric',month:'2-digit',day:'2-digit'}).formatToParts(new Date());const date=Object.fromEntries(parts.map(p=>[p.type,p.value]));return `${date.year}-${date.month}-${date.day}`;};
export const localReconciliationCode = entry => typeof entry?.error==='string' ? entry.error : entry?.error?.error || entry?.error?.code;
export const isUnattemptedReconciliation = entry => Boolean(entry && !entry.batchId && !entry.resolved && entry.status===SyncStatus.FAILED
  && ['DEVICE_ASSIGNMENT_CHANGED_RECONCILIATION_REQUIRED','DEPENDENCY_RECONCILIATION_REQUIRED'].includes(localReconciliationCode(entry)));
