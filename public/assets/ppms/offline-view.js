// Sleep/resume and in-session grant renewal can move the deadline. Recheck on
// focus, visibility and sync notifications rather than relying on one timer.
export function watchOfflineAccess({ store, formId, onAllowed = () => {}, onDenied }) {
  let closed = false, running = false, pending = false, timer;
  const check = async () => {
    if (closed) return;
    if (running) { pending = true; return; }
    running = true;
    clearTimeout(timer);
    try {
      const access = await store.offlineAccess(formId);
      if (closed) return;
      if (!access.allowed) await onDenied(access);
      else {
        onAllowed(access);
        if (Number.isFinite(access.expiresAt))
          timer = setTimeout(check, Math.max(1, Math.min(2147483647, access.expiresAt - Date.now() + 1)));
      }
    } catch (error) {
      if (!closed) await onDenied({ allowed: false, code: error.error || "OFFLINE_GRANT_REQUIRED" });
    } finally {
      running = false;
      if (pending && !closed) { pending = false; void check(); }
    }
  };
  const resume = () => { if (document.visibilityState !== "hidden") void check(); };
  window.addEventListener("focus", resume);
  document.addEventListener("visibilitychange", resume);
  document.addEventListener("ppms-sync-status", resume);
  void check();
  return () => {
    closed = true;
    clearTimeout(timer);
    window.removeEventListener("focus", resume);
    document.removeEventListener("visibilitychange", resume);
    document.removeEventListener("ppms-sync-status", resume);
  };
}
