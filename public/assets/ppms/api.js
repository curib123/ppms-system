export class ApiError extends Error {
  constructor(status, data) {
    super(data?.error || `Request failed (${status})`);
    this.status = status;
    this.error = data?.error || "REQUEST_FAILED";
    this.details = data?.details || {};
  }
}
export class ApiClient {
  constructor(base = "", { timeoutMs = 30000 } = {}) {
    this.base = base + "/api/v1";
    this.token = null;
    this.onUnauthorized = null;
    this.timeoutMs = timeoutMs;
    this.pending = new Set();
  }
  async request(path, { method = "GET", body, deviceToken, signal, timeoutMs = this.timeoutMs, scope = "ui" } = {}) {
    if (!Number.isFinite(timeoutMs) || timeoutMs <= 0 || timeoutMs > 120000)
      throw new TypeError("API timeout must be between 1 and 120000 milliseconds");
    const headers = { Accept: "application/json" };
    if (body !== undefined) headers["Content-Type"] = "application/json";
    if (this.token) headers.Authorization = `Bearer ${this.token}`;
    if (deviceToken) headers["X-PPMS-Device-Token"] = deviceToken;
    const token = this.token;
    const controller = new AbortController();
    const request = { controller, scope };
    const abort = () => controller.abort();
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; controller.abort(); }, timeoutMs);
    if (signal?.aborted) controller.abort();
    else signal?.addEventListener("abort", abort, { once: true });
    this.pending.add(request);
    try {
      const response = await fetch(this.base + path, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: controller.signal,
        cache: "no-store",
        credentials: "omit",
      });
      let data;
      try {
        // Keep the deadline until the body has arrived; headers alone are not a
        // durable response and a stalled body must not block workspace locking.
        data = await response.json();
      } catch (cause) {
        if (controller.signal.aborted) throw cause;
        const error = new ApiError(response.status, { error: "INVALID_SERVER_RESPONSE" });
        error.ambiguous = response.ok || response.status >= 500;
        throw error;
      }
      if (!response.ok) {
        if (response.status === 401 && token && token === this.token) this.onUnauthorized?.();
        const error = new ApiError(response.status, data);
        error.ambiguous = data?.error === "MUTATION_BUSY";
        throw error;
      }
      return data;
    } catch (cause) {
      if (controller.signal.aborted) {
        // A cancelled or timed-out write may already have committed. Callers
        // must reconcile/retry the same identity, never treat this as rejection.
        const error = new ApiError(408, { error: timedOut ? "REQUEST_TIMEOUT" : "REQUEST_CANCELLED" });
        error.ambiguous = !["GET", "HEAD", "OPTIONS"].includes(method.toUpperCase());
        throw error;
      }
      throw cause;
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", abort);
      this.pending.delete(request);
    }
  }
  cancelPending({ exceptScope } = {}) {
    for (const request of this.pending)
      if (!exceptScope || request.scope !== exceptScope) request.controller.abort();
  }
  async login(username, password, otp = "") {
    const result = await this.request("/auth/login", {
      method: "POST",
      body: { username, password, ...(otp ? { otp } : {}) },
    });
    this.token = result.token;
    return result.user;
  }
  async logout({ timeoutMs = Math.min(this.timeoutMs, 5000) } = {}) {
    try {
      if (this.token)
        await this.request("/auth/logout", { method: "POST", body: {}, timeoutMs });
    } finally {
      this.token = null;
    }
  }
}
