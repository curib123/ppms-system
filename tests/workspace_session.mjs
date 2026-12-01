/** Session/authorization regressions using real WebCrypto + emulated IndexedDB.
 * These are deterministic module checks, not browser or device acceptance.
 */
import assert from "node:assert/strict";
import { indexedDB, IDBKeyRange } from "fake-indexeddb";
import { OfflineStore, SyncEngine } from "../public/assets/ppms/offline.js";
import { localRecordPage } from "../public/assets/ppms/record-list.js";
import { closeWorkspaceSession, refreshForms, loadFormContext } from "../public/assets/ppms/workspace-session.js";
Object.assign(globalThis, { indexedDB, IDBKeyRange });
Object.defineProperty(globalThis, "navigator", { configurable: true, value: { onLine: true } });
globalThis.document = { querySelectorAll: () => [] };
const checks = [];
const passphrase = "Synthetic session test passphrase";
const makeGrant = (userId, formId = "form-a") => ({
  kind: "author", userId, ppmFormId: formId, deviceId: "device-a", leaseVersion: 1,
  issuedAt: Math.floor(Date.now() / 1000), expiresAt: Math.floor(Date.now() / 1000) + 3600,
  authorProof: "synthetic-signed-author-proof",
});
const makeContext = (userId, formId = "form-a") => ({
  user: { id: userId }, userId, ppmFormId: formId, deviceId: "device-a", leaseVersion: 1,
  deviceToken: "synthetic-device-token", plantTimezone: "Asia/Manila", grant: makeGrant(userId, formId),
});

const authStore = await OfflineStore.open({ userId: "session-authorization", passphrase });
await authStore.put("forms", "form-a", { id: "form-a", title: "Cached", plantTimezone: "Pacific/Honolulu", areaAssignments: [{ id: "area-a" }] });
await authStore.put("forms", "form-b", { id: "form-b", title: "Removed assignment" });
await authStore.put("records", "private-b", { id: "private-b", ppmFormId: "form-b", status: "SAVED_LOCALLY", dataJson: { value: "Retain during revocation" } });
const contextB = makeContext(authStore.userId, "form-b");
await authStore.put("settings", "context:form-b", contextB);
await authStore.put("grants", "form-b", contextB.grant);
const authorization = {
  store: authStore, device: { id: "device-a" }, activeForm: { id: "form-b" }, context: contextB,
  engine: { stopAndWait: async () => {} },
  api: { request: async (path) => { assert.equal(path, "/forms"); return { items: [{ id: "form-a", title: "Current", leases: [{ deviceId: "device-a", leaseVersion: 1 }] }] }; } },
};
await refreshForms(authorization);
assert.equal((await authStore.get("forms", "form-a")).plantTimezone, "Pacific/Honolulu");
assert.equal((await authStore.get("forms", "form-a")).areaAssignments[0].id, "area-a");
assert.equal((await authStore.offlineAccess("form-b")).code, "OFFLINE_ACCESS_REVOKED");
assert.equal((await authStore.get("records", "private-b")).dataJson.value, "Retain during revocation");
assert.equal(authorization.activeForm, null);
assert.equal(authorization.context, null);
checks.push("online permission refresh preserves bootstrap metadata, revokes cached access and retains unsynced data");
await authStore.lock();

const unsavedHost = { inert: false, content: "recoverable editor", replaceChildren(value) { this.content = value; } };
const unsaved = { flushCurrent: async () => { throw new Error("local quota failure"); }, cleanup() { throw new Error("Must not discard a failed local save"); } };
await assert.rejects(closeWorkspaceSession(unsaved, unsavedHost), /local quota failure/);
assert.equal(unsavedHost.content, "recoverable editor");
assert.equal(unsavedHost.inert, false);
assert.equal(unsaved.closingSession, null);
checks.push("a failed local save keeps the original editor available for recovery instead of discarding its buffered data");

const store = await OfflineStore.open({ userId: "session-lock-race", passphrase });
const context = makeContext(store.userId);
await store.saveDraft({ id: "record-a", ppmFormId: context.ppmFormId, editorSessionId: "editor-a", dataJson: { value: "queued" } });
await store.put("grants", context.ppmFormId, context.grant);
await store.queueMutation(context, { recordId: "record-a", operationType: "CREATE_DRAFT", baseRevisionNo: 0, dataJson: { value: "queued" } });
let resolveResponse, requestStarted;
const requestPending = new Promise((resolve) => { requestStarted = resolve; });
const responseGate = new Promise((resolve) => { resolveResponse = resolve; });
const engine = new SyncEngine({ store, request: async (path, { body }) => {
  if (path === "/sync/grants") return context.grant;
  assert.equal(path, "/sync/batches");
  requestStarted();
  await responseGate;
  return { id: body.id, results: body.mutations.map((mutation) => ({ clientMutationId: mutation.clientMutationId, recordId: mutation.recordId, status: "APPLIED", receiptId: "synthetic-durable-receipt", revisionNo: 1 })) };
} });
await engine.configure(context);
const syncing = engine.sync();
await requestPending;
const session = {
  store, engine, user: { id: store.userId }, activeForm: { id: "form-a" }, forms: [{ id: "form-a" }],
  device: { id: "device-a" }, context, pendingNavigation: true, reloadRecords() {},
  flushCurrent: () => store.saveDraft({ id: "record-a", ppmFormId: "form-a", editorSessionId: "editor-a", dataJson: { value: "buffered before locking" } }),
  api: { token: "synthetic-memory-token", logout: async () => {} },
};
const host = { inert: false, content: "private document", replaceChildren(value) { this.content = value; } };
let finished = false;
const closing = closeWorkspaceSession(session, host).then(() => { finished = true; });
await new Promise((resolve) => setTimeout(resolve, 20));
assert.equal(finished, false);
assert.equal(host.inert, true);
assert.equal(host.content, "Locking workspace…", "Private contents must be removed while a response is still pending");
assert.equal((await store.get("records", "record-a")).dataJson.value, "buffered before locking");
resolveResponse();
await Promise.all([syncing, closing]);
assert.equal(host.inert, false);
for (const property of ["store", "engine", "user", "activeForm", "context", "device", "flushCurrent", "reloadRecords"])
  assert.equal(session[property], null, property + " must not cross into the next user's session");
assert.deepEqual(session.forms, []);
assert.equal(session.api.token, null);
await assert.rejects(store.get("records", "record-a"), (error) => error.code === "OFFLINE_VAULT_LOCKED");
const reopened = await OfflineStore.open({ userId: "session-lock-race", passphrase });
assert.equal((await reopened.get("records", "record-a")).dataJson.value, "buffered before locking");
assert.equal((await reopened.list("queue"))[0].outcome.receiptId, "synthetic-durable-receipt");
checks.push("locking waits for a pending durable response and buffered save before clearing every user-scoped reference");
await reopened.lock();

const zoneStore = await OfflineStore.open({ userId: "session-timezone", passphrase });
const form = { id: "form-a", leases: [{ deviceId: "device-a", leaseVersion: 1 }], permissions: { canView: true, canCreate: true, canEdit: true } };
const zoneApp = {
  mode: "mobile", store: zoneStore, user: { id: zoneStore.userId }, device: { id: "device-a", deviceToken: "synthetic" },
  updateSyncStatus() {},
  api: { token: "synthetic", request: async (path) => {
    if (path === "/forms") return { items: [form] };
    if (path === "/sync/grants") return makeGrant(zoneStore.userId);
    if (path === "/sync/bootstrap") return { form, areaAssignments: [{ id: "area-a" }], personnel: [], connections: [], templates: [], records: [], sources: [], plantTimezone: "Pacific/Honolulu", hasMore: false };
    throw new Error("Unexpected request " + path);
  } },
};
const zoneContext = await loadFormContext(zoneApp, form);
assert.equal(zoneContext.plantTimezone, "Pacific/Honolulu");
assert.equal(zoneApp.engine.context.plantTimezone, "Pacific/Honolulu");
assert.equal((await zoneStore.get("settings", "context:form-a")).plantTimezone, "Pacific/Honolulu");
await zoneApp.engine.stopAndWait();
checks.push("bootstrap timezone reaches the editor, durable context and synchronization engine before scheduling");
const presentation = await zoneStore.get("settings", "form-context:form-a");
const timestamp = Math.floor(Date.now() / 1000);
const expiredGrant = { ...presentation.grant, issuedAt: timestamp - 7200, expiresAt: timestamp - 1 };
await zoneStore.put("settings", "form-context:form-a", { ...presentation, grant: expiredGrant, deviceToken: "stale-snapshot-credential" });
const renewedGrant = { ...makeGrant(zoneStore.userId), leaseVersion: 2, authorProof: "renewed-author-proof" };
await zoneStore.put("grants", "form-a", renewedGrant);
await zoneStore.put("settings", "context:form-a", { ...presentation, grant: renewedGrant, authorProof: renewedGrant.authorProof, leaseVersion: 2, deviceToken: "canonical-credential" });
await zoneStore.put("settings", "device", { id: "device-a", deviceToken: "current-vault-credential" });
zoneApp.api.token = null;
zoneApp.device = { id: "device-a", deviceToken: "old-in-memory-credential" };
const reopenedContext = await loadFormContext(zoneApp, form);
assert.equal(reopenedContext.grant.authorProof, "renewed-author-proof");
assert.equal(reopenedContext.authorProof, "renewed-author-proof");
assert.equal(reopenedContext.leaseVersion, 2);
assert.equal(reopenedContext.deviceToken, "current-vault-credential");
assert.equal((await zoneStore.offlineAccess("form-a")).allowed, true);
assert.equal((await zoneStore.get("grants", "form-a")).expiresAt, renewedGrant.expiresAt);
await zoneStore.put("settings", "device", { id: "device-other", deviceToken: "different-device-credential" });
await assert.rejects(loadFormContext(zoneApp, form), (error) => error.code === "OFFLINE_ACCESS_SCOPE_CHANGED");
assert.equal((await zoneStore.get("settings", "context:form-a")).deviceId, "device-a");
assert.deepEqual(await zoneStore.get("grants", "form-a"), renewedGrant);
checks.push("offline reopen preserves renewed grants and latest vault credentials while a changed device cannot overwrite the authorized scope");
await zoneStore.lock();

const raceStore = await OfflineStore.open({ userId: "bootstrap-lock-race", passphrase });
let bootstrapStarted, finishBootstrap;
const bootstrapPending = new Promise((resolve) => { bootstrapStarted = resolve; });
const bootstrapResponse = new Promise((resolve) => { finishBootstrap = resolve; });
const racing = { mode: "mobile", store: raceStore, user: { id: raceStore.userId }, device: { id: "device-a", deviceToken: "synthetic" }, updateSyncStatus() {}, api: { token: "synthetic", request: async (path) => {
  if (path === "/forms") return { items: [form] };
  if (path === "/sync/grants") return makeGrant(raceStore.userId);
  if (path === "/sync/bootstrap") { bootstrapStarted(); return bootstrapResponse; }
  throw new Error("Unexpected request " + path);
} } };
const opening = loadFormContext(racing, form);
await bootstrapPending;
racing.closingSession = Promise.resolve();
finishBootstrap({ form, areaAssignments: [], personnel: [], connections: [], templates: [], records: [], sources: [], plantTimezone: "Asia/Manila", hasMore: false });
await assert.rejects(opening, (error) => error.error === "WORKSPACE_SESSION_CHANGED");
assert.equal(racing.context, undefined);
assert.equal(racing.engine.stopped, true);
assert.equal(racing.engine.timer, null);
await racing.engine.stopAndWait();
await raceStore.lock();
checks.push("a bootstrap completing during workspace shutdown cannot publish a context or restart synchronization");

const listStore = await OfflineStore.open({ userId: "session-local-paging", passphrase });
await listStore.write(Array.from({ length: 70 }, (_, index) => {
  const id = "record-" + String(index).padStart(3, "0");
  return { kind: "records", id, value: { id, ppmFormId: index < 40 ? "form-a" : "form-b", status: "SYNCED", record: { batchNo: "BATCH-" + String(index).padStart(3, "0") } } };
}));
await listStore.put("records", "private", { id: "private", ppmFormId: "form-revoked", dataJson: { value: "Must not enter authorized pages" } });
const first = await localRecordPage(listStore, ["form-b", "form-a"]);
assert.equal(first.items.length, 25);
assert.equal(first.hasMore, true);
await listStore.put("records", "record-005-added", { id: "record-005-added", ppmFormId: "form-a", status: "SYNCED" });
const seen = new Set(first.items.map((record) => record.id));
let next = first.nextCursor;
do {
  const result = await localRecordPage(listStore, ["form-a", "form-b"], { cursor: next });
  for (const record of result.items) { assert.equal(seen.has(record.id), false); seen.add(record.id); }
  next = result.nextCursor;
} while (next);
assert.equal(seen.size, 70);
assert.equal(seen.has("private"), false);
assert.equal((await localRecordPage(listStore, ["form-b"], { query: "BATCH-06", searchMode: "prefix" })).items.length, 10);
assert.equal((await localRecordPage(listStore, ["form-b"], { query: "BATCH-060", searchMode: "exact" })).items[0].id, "record-060");
checks.push("offline record cursors page only authorized forms and stay stable when earlier records are inserted");
await listStore.lock();
console.log(JSON.stringify({ passed: checks.length, checks, environment: "Node WebCrypto with emulated IndexedDB; no browser claims" }, null, 2));
