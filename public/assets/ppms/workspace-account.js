import { el, button, field, textInput, select, empty, modal, notify, showError } from "./ui.js";
import { createUuid } from "./uuid.js";
import { getThemePreference, setThemePreference } from "./theme.js";
import { refreshForms } from "./workspace-session.js";

export function reconnectAccount(app) {
  if (!app.user) {
    app.login();
    return;
  }
  const password = textInput("", {
    type: "password",
    autoComplete: "current-password",
    required: true,
  });
  const otp = otpInput();
  const form = el(
    "form",
    {},
    field("Username", textInput(app.user.username, { readOnly: true })),
    field("Password", password),
    field("Authenticator or recovery code", otp, "Required only when two-step verification is enabled."),
  );
  const d = modal("Reconnect your account", form);
  const submit = async () => {
    if (!form.reportValidity()) return;
    try {
      const user = await app.api.login(app.user.username, password.value, otp.value.trim());
      password.value = otp.value = "";
      if (app.closingSession || !d.isConnected) return;
      if (user.id !== app.user.id) {
        app.api.token = null;
        throw new Error("Sign in using the original record author account");
      }
      const renewalRecordId = app.main?.querySelector("[data-access-reason]")?.dataset.recordId;
      const priorForm = app.activeForm;
      app.user = user;
      await refreshForms(app);
      app.updateConnection();
      d.close();
      if (
        app.activeForm &&
        app.forms.some((f) => f.id === app.activeForm.id)
      ) {
        await app.flushCurrent?.();
        await app.formContext(
          app.forms.find((f) => f.id === app.activeForm.id),
        );
      }
      if (app.engine) await app.engine.sync();
      if (renewalRecordId && app.activeForm) await app.editRecord(renewalRecordId, app.activeForm);
      else if (priorForm && !app.activeForm) await app.navigate("forms");
      notify("Account reconnected");
    } catch (error) {
      showError(error);
    }
  };
  form.addEventListener("submit", (event) => {
    event.preventDefault();
    submit();
  });
  d.querySelector(".dialog-actions").append(
    button("Sign in and synchronize", submit, { kind: "primary" }),
  );
}

export async function prepareDevice(app) {
  app.device = await app.store.get("settings", "device");
  if (app.device?.deviceToken) return;
  const key = "ppms-device-uuid:" + app.user.id;
  let deviceUuid = localStorage.getItem(key);
  if (!deviceUuid) {
    deviceUuid = createUuid();
    localStorage.setItem(key, deviceUuid);
  }
  const device = await app.api.request("/devices", {
    method: "POST",
    body: { deviceUuid, displayName: `${app.user.displayName} · mobile` },
  });
  app.device = device;
  await app.store.put("settings", "device", device);
  if (!device.deviceToken) notify("This device needs a rotated credential. Open Device setup to reconnect it.", "error");
}

export async function showDeviceSetup(app) {
  const id = textInput(app.device?.id || "", { readOnly: true });
  const note = el(
    "p",
    {},
    "An administrator authorizes this device for its production forms. Keep unsynced records on this device until the server confirms them.",
  );
  const d = modal(
    "Mobile device",
    el("div", {}, field("Device identifier", id), note, storageNotice(app)),
  );
  d.querySelector(".dialog-actions").append(
    button("Connect rotated credential", () => { d.close(); connectDevice(app); }, { glyph: "mobile" }),
    button("Download encrypted recovery copy", () => downloadRecovery(app).catch(showError), { glyph: "download" }),
    button(
      "Refresh assignments",
      async () => {
        try {
          await refreshForms(app);
          d.close();
          await app.showForms();
          notify("Assignments refreshed");
        } catch (error) {
          showError(error);
        }
      },
      { kind: "primary" },
    ),
  );
}

export function showAccount(app) {
  const theme = select(
    [
      { value: "system", label: "System" },
      { value: "light", label: "Light" },
      { value: "dark", label: "Dark" },
    ],
    getThemePreference(),
  );
  theme.addEventListener("change", () => setThemePreference(theme.value));
  const content = el(
    "div",
    {},
    el("p", {}, app.user.displayName),
    el(
      "p",
      { class: "muted" },
      `${app.user.username} · ${app.user.role.toLowerCase().replaceAll("_", " ")}`,
    ),
    field("Theme", theme, "Appearance on this device."),
  );
  const d = modal("Your account", content);
  if (app.api.token) {
    const current = textInput("", {
        type: "password",
        autoComplete: "current-password",
      }),
      next = textInput("", {
        type: "password",
        autoComplete: "new-password",
        minLength: 12,
      });
    content.append(
      button("Two-step verification", () => showMfa(app).catch(showError), { glyph: "lock" }),
      field("Current password", current),
      field("New password", next),
    );
    d.querySelector(".dialog-actions").append(
      button(
        "Change password",
        async () => {
          try {
            await app.api.request("/auth/password", {
              method: "POST",
              body: {
                currentPassword: current.value,
                newPassword: next.value,
              },
            });
            d.close();
            notify(
              "Password changed. Sign in again if your session was revoked.",
            );
          } catch (error) {
            showError(error);
          }
        },
        { kind: "primary" },
      ),
    );
  }
  if (app.store) content.append(storageNotice(app),
    button("Download encrypted recovery copy", () => downloadRecovery(app).catch(showError), { glyph: "download" }));
  d.querySelector(".dialog-actions").append(
    button(
      "Lock workspace",
      () => {
        d.close();
        app.lockOrLogin();
      },
      { glyph: "lock" },
    ),
  );
}

export function connectDevice(app) {
  const id = textInput(app.device?.id || "", { required: true }),
    token = textInput("", {
      type: "password",
      required: true,
      minLength: 64,
      maxLength: 64,
      autoComplete: "off",
    });
  const form = el(
    "form",
    {},
    field("Device identifier", id),
    field("New device credential", token),
    el(
      "p",
      { class: "muted" },
      "Use the credential supplied by your administrator. Pending requests retain their original identities and may need reconciliation.",
    ),
  );
  const d = modal("Reconnect mobile device", form);
  d.querySelector(".dialog-actions").append(
    button(
      "Save credential",
      async () => {
        if (!form.reportValidity()) return;
        try {
          await app.flushCurrent?.();
          await app.engine?.stopAndWait();
          app.engine = null;
          app.context = null;
          app.activeForm = null;
          app.device = {
            ...app.device,
            id: id.value,
            deviceToken: token.value,
          };
          await app.store.put("settings", "device", app.device);
          token.value = "";
          d.close();
          await refreshForms(app);
          notify(
            "Credential stored securely. Open your assigned form to reconnect.",
          );
        } catch (error) {
          showError(error);
        }
      },
      { kind: "primary" },
    ),
  );
}

export function otpInput({ required = false } = {}) {
  return textInput("", { autoComplete: "one-time-code", maxLength: 64, required, spellcheck: false, autoCapitalize: "none" });
}

export async function downloadRecovery(app) {
  await app.flushCurrent?.();
  const data = await app.store.exportVault();
  const url = URL.createObjectURL(new Blob([JSON.stringify(data)], { type: "application/json" }));
  const link = el("a", { href: url, download: `ppms-encrypted-recovery-${new Date().toISOString().slice(0, 10)}.json` });
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export function storageNotice(app) {
  const notice = el("section", { class: "notice", role: "status" }, el("strong", {}, "Offline storage"), el("p", {}, "Checking device storage…"));
  if (!app.store) { notice.hidden = true; return notice; }
  app.store.storageStatus().then((status) => {
    const detail = status.persistent
      ? "Persistent storage is granted on this browser. Keep an encrypted recovery copy before replacing the device or clearing site data."
      : "Persistent storage is not granted. The browser may remove locally saved data under storage pressure. Download an encrypted recovery copy regularly and before replacing this device.";
    notice.replaceChildren(el("strong", {}, status.persistent ? "Persistent storage granted" : "Recovery copy recommended"), el("p", {}, detail));
    if (Number.isFinite(status.usage) && Number.isFinite(status.quota) && status.quota > 0)
      notice.append(el("small", {}, `${Math.round(status.usage / 1048576)} MiB used of approximately ${Math.round(status.quota / 1048576)} MiB available to this site.`));
  }).catch(() => {
    notice.replaceChildren(el("strong", {}, "Keep a recovery copy"), el("p", {}, "Storage durability could not be checked. Export an encrypted copy and keep its passphrase separately."));
  });
  return notice;
}

async function showRecoveryCodes(codes) {
  const content = el("div", {}, el("p", { class: "notice" }, "Save these recovery codes now, away from this device. Each code works once. This is the only time these codes are shown."),
    el("pre", {}, codes.join("\n")));
  const dialog = modal("Save your recovery codes", content);
  dialog.querySelector(".dialog-actions").append(button("I saved my recovery codes", () => dialog.close(), { kind: "primary" }));
}

export async function showMfa(app) {
  const status = await app.api.request("/auth/mfa");
  if (app.closingSession || !app.user) return;
  const password = textInput("", { type: "password", required: true, autoComplete: "current-password" });
  const otp = otpInput({ required: !!status.enabled });
  const form = el("form", {},
    el("p", {}, status.enabled ? `Two-step verification is enabled. ${status.recoveryCodesRemaining} recovery codes remain.` : "Add an authenticator to protect sign-in. Setup takes effect only after you confirm a current code."),
    field("Current password", password),
    ...(status.enabled ? [field("Authenticator or recovery code", otp)] : []));
  const dialog = modal("Two-step verification", form);
  const actions = dialog.querySelector(".dialog-actions");
  let busy = false;
  const run = async (path, body, handler) => {
    if (busy || !form.reportValidity()) return;
    busy = true;
    for (const button of actions.querySelectorAll("button")) button.disabled = true;
    try {
      const result = await app.api.request(path, { method: "POST", body: { currentPassword: password.value, ...body } });
      if (app.closingSession || !dialog.isConnected) return;
      await handler(result);
    } catch (error) { showError(error); }
    finally { busy = false; for (const button of actions.querySelectorAll("button")) button.disabled = false; }
  };
  if (status.enabled) {
    actions.append(
      button("Replace recovery codes", () => run("/auth/mfa/recovery-codes", { otp: otp.value.trim() }, async (result) => {
        password.value = otp.value = "";
        dialog.close();
        await showRecoveryCodes(result.recoveryCodes);
      })),
      button("Disable two-step verification", () => run("/auth/mfa/disable", { otp: otp.value.trim() }, () => {
        password.value = otp.value = "";
        dialog.close();
        notify("Two-step verification disabled. Other sessions were revoked.");
      })),
    );
  } else {
    actions.append(button("Set up authenticator", () => run("/auth/mfa/enroll", {}, (result) => {
      const secret = textInput(result.secret, { readOnly: true, autoComplete: "off" });
      otp.required = true;
      form.append(field("Authenticator setup key", secret, "Enter this key manually in your authenticator. Never share it."), field("Authenticator code", otp),
        el("p", { class: "muted" }, "Enter the six-digit code to confirm setup. Then save the recovery codes shown once."));
      actions.replaceChildren(button("Confirm authenticator", () => run("/auth/mfa/confirm", { otp: otp.value.trim() }, async (confirmed) => {
        password.value = otp.value = secret.value = "";
        dialog.close();
        await showRecoveryCodes(confirmed.recoveryCodes);
        notify("Two-step verification enabled. Other sessions were revoked.");
      }), { kind: "primary" }));
    }), { kind: "primary" }));
  }
  form.addEventListener("submit", (event) => event.preventDefault());
  dialog.addEventListener("close", () => { password.value = otp.value = ""; }, { once: true });
}
