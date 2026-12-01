/** Actual local HTTP timeout/cancellation checks with real WebCrypto and emulated
 * IndexedDB. This exercises transport and durable client state, not a browser.
 */
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { indexedDB, IDBKeyRange } from "fake-indexeddb";
import { ApiClient } from "../public/assets/ppms/api.js";
import { OfflineStore, SyncEngine } from "../public/assets/ppms/offline.js";
Object.assign(globalThis, { indexedDB, IDBKeyRange });
const checks = [], received = [], outcomes = new Map();
let blockBatchBody = true, commits = 0, requestBodyAborted = false;
const context = {
  userId: "request-deadline-test", ppmFormId: "form-a", deviceId: "device-a", leaseVersion: 1,
  deviceToken: "synthetic-device-token", authorProof: "synthetic-author-proof", plantTimezone: "Asia/Manila",
};
const grant = { ...context, kind: "author", issuedAt: Math.floor(Date.now() / 1000), expiresAt: Math.floor(Date.now() / 1000) + 3600 };
const server = createServer(async (request, response) => {
  let input = "";
  for await (const chunk of request) input += chunk;
  const body = input ? JSON.parse(input) : {};
  response.setHeader("Content-Type", "application/json");
  if (request.url === "/api/v1/sync/grants") { response.end(JSON.stringify(grant)); return; }
  if (request.url === "/api/v1/sync/batches") {
    received.push(body);
    if (!outcomes.has(body.id)) {
      commits++;
      outcomes.set(body.id, { id: body.id, results: body.mutations.map((mutation) => ({
        clientMutationId: mutation.clientMutationId, recordId: mutation.recordId, status: "APPLIED", receiptId: "fixture-durable-receipt", revisionNo: 1,
      })) });
    }
    if (blockBatchBody) {
      blockBatchBody = false;
      response.write('{"id":');
      response.on("close", () => { requestBodyAborted = true; });
      return;
    }
    response.end(JSON.stringify(outcomes.get(body.id)));
    return;
  }
  if (request.url === "/api/v1/hung" || request.url === "/api/v1/auth/logout") return;
  response.end('{"ok":true}');
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const base = `http://127.0.0.1:${server.address().port}`;
const api = new ApiClient(base, { timeoutMs: 100 });
let store, engine;
try {
  store = await OfflineStore.open({ userId: context.userId, passphrase: "Synthetic timeout regression passphrase" });
  await store.put("grants", context.ppmFormId, grant);
  await store.saveDraft({ id: "record-a", ppmFormId: context.ppmFormId, dataJson: { work: "retained across a stalled response" } });
  await store.queueMutation(context, { recordId: "record-a", operationType: "CREATE_DRAFT", baseRevisionNo: 0, dataJson: { work: "retained across a stalled response" } });
  engine = new SyncEngine({ store, request: (path, options) => api.request(path, options) });
  await engine.configure(context);
  await assert.rejects(engine.sync(), (error) => error.status === 408 && error.error === "REQUEST_TIMEOUT" && error.ambiguous === true);
  const retained = await store.incompleteBatches(context.ppmFormId);
  assert.equal(retained.length, 1);
  assert.equal(retained[0].state, "PENDING");
  assert.equal((await store.get("records", "record-a")).status, "PENDING_SYNC");
  assert.equal((await store.get("records", "record-a")).dataJson.work, "retained across a stalled response");
  await engine.retry();
  assert.equal(commits, 1);
  assert.equal(received.length, 2);
  assert.deepEqual(received[0], received[1]);
  assert.equal((await store.get("records", "record-a")).status, "SYNCED");
  assert.equal((await store.list("queue"))[0].outcome.receiptId, "fixture-durable-receipt");
  assert.equal(requestBodyAborted, true);
  assert.equal(api.pending.size, 0);
  checks.push("stalled response bodies time out ambiguously, preserve an immutable queued request and reconcile the same durable receipt on retry");

  const signal = new AbortController();
  const cancelled = api.request("/hung", { method: "POST", body: { clientMutationId: "synthetic-mutation" }, signal: signal.signal, timeoutMs: 5000 });
  signal.abort();
  await assert.rejects(cancelled, (error) => error.status === 408 && error.error === "REQUEST_CANCELLED" && error.ambiguous === true);
  assert.equal(api.pending.size, 0);
  checks.push("explicit request cancellation is transient and keeps write acceptance ambiguous");

  const reading = api.request("/hung", { timeoutMs: 5000 });
  api.cancelPending();
  await assert.rejects(reading, (error) => error.status === 408 && error.error === "REQUEST_CANCELLED" && error.ambiguous === false);
  api.token = "synthetic-memory-token";
  await assert.rejects(api.logout({ timeoutMs: 30 }), (error) => error.error === "REQUEST_TIMEOUT");
  assert.equal(api.token, null);
  assert.equal(api.pending.size, 0);
  assert.deepEqual(await api.request("/ready"), { ok: true });
  checks.push("cancelled reads and bounded logout release pending requests and clear the memory token without poisoning later requests");
  console.log(JSON.stringify({ passed: checks.length, checks, environment: "Local HTTP + Node WebCrypto + emulated IndexedDB" }, null, 2));
} finally {
  await engine?.stopAndWait();
  await store?.lock();
  api.cancelPending();
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
}
