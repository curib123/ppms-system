import { SyncEngine } from "./offline.js";

// Refresh only authorization/metadata. Revocation hides access while preserving
// the encrypted records and immutable requests needed for export/reconciliation.
export async function refreshForms(app) {
  const forms = (await app.api.request("/forms")).items || [];
  if (app.store) {
    const previous = await app.store.list("forms");
    const allowed = new Set(forms.map((form) => form.id));
    for (const cached of previous) {
      if (allowed.has(cached.id)) continue;
      await app.store.put("forms", cached.id, { ...cached, accessRevoked: true });
      await app.store.put("grants", cached.id, { revoked: true });
      for (const prefix of ["context:", "form-context:"]) {
        const context = await app.store.get("settings", prefix + cached.id);
        if (context) await app.store.put("settings", prefix + cached.id, { ...context, accessRevoked: true });
      }
    }
    for (const form of forms) {
      const cached = previous.find((item) => item.id === form.id);
      await app.store.put("forms", form.id, { ...cached, ...form, accessRevoked: false });
      if (app.device && !membershipFor(form, app.device.id))
        await app.store.put("grants", form.id, { revoked: true });
    }
  }
  app.forms = forms;
  if (app.activeForm && !forms.some((form) => form.id === app.activeForm.id)) {
    await app.engine?.stopAndWait();
    app.engine = null;
    app.context = null;
    app.activeForm = null;
  }
  return forms;
}

function membershipFor(form, deviceId) {
  return (form.leases || []).find((lease) => lease.deviceId === deviceId && !lease.revokedAt && !lease.leaseRevokedAt) ||
    (form.deviceId === deviceId && !form.leaseRevokedAt
      ? { deviceId, leaseVersion: form.leaseVersion } : null);
}

export async function loadFormContext(app, form, { bootstrap = true } = {}) {
  if (app.mode !== "mobile") {
    const [templates, assignments, traceInputs] = await Promise.all([
      app.api.request(`/forms/${form.id}/templates`),
      app.api.request(`/forms/${form.id}/assignments`),
      app.api.request(`/forms/${form.id}/trace-inputs`),
    ]);
    if (form.activeTemplateId && !templates.items.some((template) => template.id === form.activeTemplateId))
      templates.items.push(await app.api.request("/templates/" + form.activeTemplateId));
    return {
      form, templates: templates.items,
      areaAssignments: assignments.areas.filter((area) => Number(area.isActive) !== 0 && area.areaStatus !== "INACTIVE"),
      permissions: form.permissions, personnel: assignments.personnel, lease: assignments.lease,
      connections: traceInputs.connections || [], outputs: traceInputs.outputs || [],
      plantTimezone: assignments.plantTimezone || form.plantTimezone || "Asia/Manila",
    };
  }
  const cached = await app.store.get("settings", "form-context:" + form.id);
  await app.engine?.stopAndWait();
  app.engine = null;
  if (app.api.token && navigator.onLine && app.device) {
    const live = (await refreshForms(app)).find((item) => item.id === form.id);
    if (!live) throw new Error("Your account no longer has access to this form. Local work remains available in an encrypted recovery copy.");
    Object.assign(form, live);
    const membership = membershipFor(form, app.device.id);
    if (!membership) throw new Error("This device is not authorized for this form. Ask an administrator to authorize the device shown in Device setup.");
    let grant;
    try {
      grant = await app.api.request("/sync/grants", {
        method: "POST", deviceToken: app.device.deviceToken,
        body: { ppmFormId: form.id, deviceId: app.device.id, leaseVersion: Number(membership.leaseVersion) },
      });
    } catch (error) {
      if ([403, 409].includes(error.status)) {
        await app.store.put("grants", form.id, { revoked: true });
        app.updateSyncStatus();
      }
      throw error;
    }
    const config = {
      user: app.user, deviceId: app.device.id, deviceToken: app.device.deviceToken,
      leaseVersion: Number(membership.leaseVersion), ppmFormId: form.id,
      authorProof: grant.authorProof, grant, permissions: form.permissions,
      plantTimezone: form.plantTimezone || cached?.plantTimezone || "Asia/Manila",
      accessRevoked: false,
    };
    const engine = new SyncEngine({ store: app.store, request: (path, options) => app.api.request(path, options), onStatus: () => app.updateSyncStatus() });
    app.engine = engine;
    await engine.configure(config);
    if (bootstrap || !cached) await engine.bootstrap();
    const cachedForm = (await app.store.get("forms", form.id)) || form;
    const context = {
      ...cached, ...config, form: { ...form, ...cachedForm },
      templates: (await app.store.list("templates", { formId: form.id })).filter((template) => template.ppmFormId === form.id),
      connections: (await app.store.get("connections", form.id)) || [],
      outputs: (await app.store.list("outputs", { formId: form.id })).filter((output) => output.targetPpmFormId === form.id),
      areaAssignments: cachedForm.areaAssignments || form.assignments || [],
      personnel: cachedForm.personnel || [],
      plantTimezone: cachedForm.plantTimezone || config.plantTimezone,
    };
    // Bootstrap provides the authoritative timezone. The same context must drive
    // record dates and immutable batch business dates before synchronization starts.
    await engine.configure(context);
    await app.store.put("settings", "form-context:" + form.id, context);
    await app.store.assertFormAccess(form.id);
    app.context = context;
    engine.start();
    return context;
  }
  if (!cached) throw new Error("Open this form while online once to prepare it for offline entry");
  await app.store.assertFormAccess(form.id);
  const engine = new SyncEngine({ store: app.store, request: (path, options) => app.api.request(path, options), onStatus: () => app.updateSyncStatus() });
  await engine.configure({ ...cached, user: app.user });
  const templates = (await app.store.list("templates", { formId: form.id })).filter((template) => template.ppmFormId === form.id);
  app.engine = engine;
  app.context = {
    ...cached,
    templates: templates.length ? templates : cached.templates,
    outputs: (await app.store.list("outputs", { formId: form.id })).filter((output) => output.targetPpmFormId === form.id),
    connections: (await app.store.get("connections", form.id)) || cached.connections,
  };
  return app.context;
}

export async function closeWorkspaceSession(app, host) {
  if (app.closingSession) return app.closingSession;
  app.closingSession = (async () => {
    host.inert = true;
    try {
      // Finish the displayed draft before removing its controls or encryption key.
      await app.flushCurrent?.();
      app.cleanup?.();
      app.cleanup = null;
      for (const dialog of document.querySelectorAll("dialog.dialog[open]")) dialog.close();
      host.replaceChildren("Locking workspace…");
      app.api.cancelPending?.({ exceptScope: "sync" });
      // The private document is already removed. Give a promptly returned sync
      // response time to persist its receipt; the engine cancels a stalled one.
      await app.engine?.stopAndWait();
      app.api.cancelPending?.();
      if (app.api.token) await app.api.logout().catch(() => {});
      await app.store?.lock();
      Object.assign(app, {
        store: null, device: null, user: null, engine: null, context: null,
        activeForm: null, forms: [], flushCurrent: null, reloadRecords: null,
        pendingNavigation: false, currentPage: "forms",
      });
      app.api.token = null;
    } finally {
      host.inert = false;
    }
  })();
  try { await app.closingSession; } finally { app.closingSession = null; }
}
