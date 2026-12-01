/** End-to-end session boundaries and expiry against the real API.
 * The expired encrypted grant is a fixture representing a long offline period;
 * no network responses are replaced.
 */
import assert from "node:assert/strict";

export async function verifyWorkspace({ mobile, mobileContext, form, code, mobileId, password, api, until }) {
  const checks = [];
  await mobileContext.setOffline(true);
  await mobile.locator('.form-document [data-path="entries.0.description"]').fill("Draft kept when offline access expires");
  await mobile.evaluate(async ({ formId }) => {
    const { OfflineStore } = await import("/assets/ppms/offline.js");
    const store = await OfflineStore.open({ userId: "test-alice", passphrase: "UI acceptance vault passphrase 2026" });
    const grant = await store.get("grants", formId);
    const now = Math.floor(Date.now() / 1000);
    await store.put("grants", formId, { ...grant, issuedAt: now - 7200, expiresAt: now - 1 });
    await store.lock();
    document.dispatchEvent(new CustomEvent("ppms-sync-status"));
  }, { formId: form.id });
  await mobile.getByRole("heading", { name: "Offline access needs renewal", exact: true }).waitFor();
  assert.equal(await mobile.locator(".form-document").count(), 0, "Expired form contents must leave the document surface");
  await until(async () => mobile.evaluate(async ({ recordId }) => {
    const { OfflineStore } = await import("/assets/ppms/offline.js");
    const store = await OfflineStore.open({ userId: "test-alice", passphrase: "UI acceptance vault passphrase 2026" });
    const record = await store.get("records", recordId);
    await store.lock();
    return record.dataJson.entries[0].description === "Draft kept when offline access expires";
  }, { recordId: mobileId }), "Expiry did not preserve the buffered draft");
  const downloadPromise = mobile.waitForEvent("download");
  await mobile.getByRole("button", { name: "Download encrypted recovery copy", exact: true }).click();
  const download = await downloadPromise;
  const stream = await download.createReadStream();
  let ciphertext = "";
  for await (const chunk of stream) ciphertext += chunk;
  const bundle = JSON.parse(ciphertext);
  assert.ok(bundle.entries.length > 0);
  assert.equal(ciphertext.includes("Draft kept when offline access expires"), false);
  await download.delete();
  checks.push("expired access hides the active document, preserves buffered edits and permits only encrypted recovery");

  // A quota failure leaves the newest buffer only in the blocked editor. Renewal
  // must refuse to replace it until that buffer can be written successfully.
  await mobileContext.setOffline(false);
  await mobile.getByRole("button", { name: "Reconnect and renew access", exact: true }).click();
  await mobile.locator('.form-document [data-path="entries.0.description"]').waitFor();
  await mobileContext.setOffline(true);
  await mobile.evaluate(async () => {
    const { OfflineStore } = await import("/assets/ppms/offline.js");
    window.__ppmsOriginalSaveDraft = OfflineStore.prototype.saveDraft;
    window.__ppmsQuotaAttempts = 0;
    OfflineStore.prototype.saveDraft = async function (record) {
      if (this.userId === "test-alice" && record.dataJson?.entries?.[0]?.description === "Buffered draft survives quota failure") {
        window.__ppmsQuotaAttempts++;
        throw Object.assign(new Error("QUOTA_TEST_FAILURE"), { name: "QuotaExceededError" });
      }
      return window.__ppmsOriginalSaveDraft.call(this, record);
    };
  });
  try {
    await mobile.locator('.form-document [data-path="entries.0.description"]').fill("Buffered draft survives quota failure");
    await mobile.evaluate(async ({ formId }) => {
      const { OfflineStore } = await import("/assets/ppms/offline.js");
      const store = await OfflineStore.open({ userId: "test-alice", passphrase: "UI acceptance vault passphrase 2026" });
      const grant = await store.get("grants", formId), now = Math.floor(Date.now() / 1000);
      await store.put("grants", formId, { ...grant, issuedAt: now - 7200, expiresAt: now - 1 });
      await store.lock();
      document.dispatchEvent(new CustomEvent("ppms-sync-status"));
    }, { formId: form.id });
    await mobile.getByRole("heading", { name: "Offline access needs renewal", exact: true }).waitFor();
    await until(async () => (await mobile.locator("#workspace").textContent()).includes("Local saving failed"), "Quota failure did not retain the blocked editor");
    await mobileContext.setOffline(false);
    const attempts = await mobile.evaluate(() => window.__ppmsQuotaAttempts);
    await mobile.getByRole("button", { name: "Reconnect and renew access", exact: true }).click();
    await until(() => mobile.evaluate((before) => window.__ppmsQuotaAttempts > before, attempts), "Renewal did not flush the buffered draft before changing context");
    assert.equal(await mobile.locator(".form-document").count(), 0);
    await mobile.getByRole("heading", { name: "Offline access needs renewal", exact: true }).waitFor();
  } finally {
    await mobile.evaluate(async () => {
      const { OfflineStore } = await import("/assets/ppms/offline.js");
      OfflineStore.prototype.saveDraft = window.__ppmsOriginalSaveDraft;
      delete window.__ppmsOriginalSaveDraft;
      delete window.__ppmsQuotaAttempts;
    });
  }
  await mobile.getByRole("button", { name: "Reconnect and renew access", exact: true }).click();
  await mobile.locator('.form-document [data-path="entries.0.description"]').waitFor();
  assert.equal(await mobile.locator('.form-document [data-path="entries.0.description"]').inputValue(), "Buffered draft survives quota failure");
  checks.push("quota failure keeps the blocked in-memory editor intact until renewal can persist its newest buffer");

  await mobileContext.setOffline(true);
  await mobile.locator('.main-nav [data-page="records"]').click();
  await mobile.locator(".record-list tbody tr").filter({ hasText: mobileId }).waitFor();
  await mobile.evaluate(async ({ formId }) => {
    const { OfflineStore } = await import("/assets/ppms/offline.js");
    const store = await OfflineStore.open({ userId: "test-alice", passphrase: "UI acceptance vault passphrase 2026" });
    await store.put("grants", formId, { revoked: true });
    await store.lock();
    document.dispatchEvent(new CustomEvent("ppms-sync-status"));
  }, { formId: form.id });
  await until(async () => (await mobile.locator(".record-list tbody tr").count()) === 0, "Observed grant revocation did not clear the visible record list");
  checks.push("record-list synchronization notifications immediately recheck and hide revoked cached access");

  // Lock and sign in as a different user without reloading the page. That user's
  // unassigned new device cannot inherit Alice's cached form context or credential.
  await mobile.locator(".user-button").click();
  await mobile.getByRole("dialog").getByRole("button", { name: "Lock workspace", exact: true }).click();
  await mobile.getByRole("heading", { name: "Sign in", exact: true }).waitFor();
  await mobileContext.setOffline(false);
  await mobile.getByLabel("Username", { exact: true }).fill("bob");
  await mobile.getByLabel("Password", { exact: true }).fill(password);
  await mobile.getByLabel("Offline unlock passphrase").fill("Different user's offline passphrase");
  await mobile.getByRole("button", { name: "Sign in", exact: true }).click();
  await mobile.getByRole("heading", { name: "Form library", exact: true }).waitFor();
  await mobile.locator(".form-card").filter({ hasText: code }).getByRole("button", { name: "Open form", exact: true }).click();
  await mobile.getByRole("heading", { name: "Form not ready on this device", exact: true }).waitFor();
  assert.equal(await mobile.locator(".form-document").count(), 0);
  assert.equal(await mobile.locator("#workspace").textContent().then((text) => text.includes("Draft kept when offline access expires")), false);
  assert.equal((await api(`/records/${mobileId}`)).record.id, mobileId);
  checks.push("locking and switching account in one page cannot reuse the previous author's device or form context");
  return { checks };
}

export async function verifyMfaWorkspace({ newPage, login, password }) {
  const { page } = await newPage();
  try {
    await login(page, "alice");
    await page.locator(".user-button").click();
    await page.getByRole("button", { name: "Two-step verification", exact: true }).click();
    const setup = page.getByRole("dialog", { name: "Two-step verification", exact: true });
    await setup.getByLabel("Current password", { exact: true }).fill(password);
    await setup.getByRole("button", { name: "Set up authenticator", exact: true }).click();
    const secret = await setup.getByLabel("Authenticator setup key", { exact: true }).inputValue();
    const { createHmac } = await import("node:crypto");
    const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
    const bits = [...secret].map((character) => alphabet.indexOf(character).toString(2).padStart(5, "0")).join("");
    const key = Buffer.from(bits.match(/.{8}/g).map((part) => Number.parseInt(part, 2)));
    const counter = Buffer.alloc(8);
    counter.writeBigUInt64BE(BigInt(Math.floor(Date.now() / 30000)));
    const digest = createHmac("sha1", key).update(counter).digest();
    const offset = digest.at(-1) & 15;
    const otp = String((digest.readUInt32BE(offset) & 0x7fffffff) % 1000000).padStart(6, "0");
    await setup.getByLabel("Authenticator code", { exact: true }).fill(otp);
    await setup.getByRole("button", { name: "Confirm authenticator", exact: true }).click();
    const recovery = page.getByRole("dialog", { name: "Save your recovery codes", exact: true });
    const codes = (await recovery.locator("pre").textContent()).trim().split(/\s+/);
    assert.ok(codes.length >= 2);
    await recovery.getByRole("button", { name: "I saved my recovery codes", exact: true }).click();
    await page.getByRole("dialog", { name: "Your account", exact: true }).getByRole("button", { name: "Lock workspace", exact: true }).click();
    await page.getByRole("heading", { name: "Sign in", exact: true }).waitFor();
    await page.getByLabel("Username", { exact: true }).fill("alice");
    await page.getByLabel("Password", { exact: true }).fill(password);
    await page.getByLabel("Authenticator or recovery code", { exact: true }).fill(codes[0]);
    await page.getByRole("button", { name: "Sign in", exact: true }).click();
    await page.getByRole("heading", { name: "Form library", exact: true }).waitFor();
    await page.locator(".user-button").click();
    await page.getByRole("button", { name: "Two-step verification", exact: true }).click();
    const management = page.getByRole("dialog", { name: "Two-step verification", exact: true });
    await management.getByLabel("Current password", { exact: true }).fill(password);
    await management.getByLabel("Authenticator or recovery code", { exact: true }).fill(codes[1]);
    await management.getByRole("button", { name: "Disable two-step verification", exact: true }).click();
    await management.waitFor({ state: "detached" });
    return { checks: ["account UI enrolls a real authenticator, signs in using a single-use recovery code and explicitly disables MFA"] };
  } finally {
    // Synthetic authentication material must never enter failure screenshots.
    await page.evaluate(() => {
      for (const dialog of document.querySelectorAll("dialog")) dialog.close();
      for (const input of document.querySelectorAll("input")) input.value = "";
    }).catch(() => {});
  }
}
