import { el, button, searchInput, select, searchableSelect, empty, sectionTitle, badge, debounce, errorMessage, showError } from "./ui.js";

export async function showRecordList(app, form = null) {
  app.currentPage = "records";
  app.main.dataset.screenLabel = `${app.mode} records`;
  for (const n of app.nav.children)
    n.classList.toggle("active", n.dataset.page === "records");
  app.main.replaceChildren();
  const chosen = form || app.activeForm;
  const filter = searchableSelect(
    [
      { value: "", label: "All forms" },
      ...app.forms.map((f) => ({
        value: f.id,
        label: f.ppmCode + " · " + f.title,
      })),
    ],
    chosen?.id || "",
    { "aria-label": "Filter by form" },
  );
  const search = searchInput("", {
    placeholder: "Search record ID, batch or lot…",
    "aria-label": "Search records",
  });
  const searchMode = select([
    { value: "contains", label: "Contains" },
    { value: "prefix", label: "Starts with" },
    { value: "exact", label: "Exact match" },
  ], "contains", { "aria-label": "Record search mode" });
  const status = searchableSelect(
    [
      { value: "", label: "All review states" },
      ...[
        "PENDING_REVIEW",
        "UNDER_REVIEW",
        "APPROVED",
        "RETURNED_FOR_REVISION",
      ].map((v) => ({
        value: v,
        label: v.toLowerCase().replaceAll("_", " "),
      })),
    ],
    "",
    { "aria-label": "Filter by review status" },
  );
  const result = el("div", { class: "record-list" }),
    pager = el("div", { class: "pagination" });
  let page = 1;
  let cursor = null;
  const previousCursors = [];
  let request = 0, closed = false, accessTimer = null;
  const accessNotice = el("p", { class: "notice", role: "status", hidden: true });
  const load = async () => {
    const seq = ++request;
    try {
      let items, total, hasMore, nextCursor;
      clearTimeout(accessTimer);
      if (app.mode === "mobile") {
        const scopes = app.forms.filter((item) => !filter.value || item.id === filter.value);
        const access = await Promise.all(scopes.map(async (item) => ({ form: item, ...(await app.store.offlineAccess(item.id)) })));
        const permitted = access.filter((item) => item.allowed);
        if (filter.value) await app.store.assertFormAccess(filter.value);
        const unavailable = access.length - permitted.length;
        accessNotice.hidden = unavailable === 0;
        accessNotice.textContent = `${unavailable} ${unavailable === 1 ? "form needs" : "forms need"} online access renewal. Open the form while connected. Saved work remains in your encrypted recovery copy.`;
        const expiry = Math.min(...permitted.map((item) => item.expiresAt).filter(Number.isFinite));
        if (Number.isFinite(expiry)) accessTimer = setTimeout(() => load(), Math.max(1, Math.min(2147483647, expiry - Date.now() + 1)));
        const localPage = await localRecordPage(app.store, permitted.map((item) => item.form.id), {
          cursor, query: search.value, reviewStatus: status.value, searchMode: searchMode.value,
          continueReading: () => !closed && seq === request,
        });
        ({ items, hasMore, nextCursor } = localPage);
        total = null;
      } else {
        const params = new URLSearchParams({
          paging: "cursor",
          limit: 25,
          summary: true,
          searchMode: searchMode.value,
        });
        if (cursor) params.set("cursor", cursor);
        if (filter.value) params.set("ppmFormId", filter.value);
        if (search.value) params.set("q", search.value);
        if (status.value) params.set("reviewStatus", status.value);
        const data = await app.api.request("/records?" + params);
        items = data.items;
        total = data.total;
        hasMore = data.hasMore;
        nextCursor = data.nextCursor;
      }
      if (closed || seq !== request) return;
      result.replaceChildren();
      if (!items?.length) {
        result.append(
          empty(
            search.value || status.value
              ? "No matching records"
              : "No records yet",
            search.value || status.value
              ? "Try a different search or review status."
              : "Create a record using the current published form.",
            filter.value
              ? button("New record", () => app.newRecord(filter.value), {
                  kind: "primary",
                  glyph: "plus",
                })
              : null,
          ),
        );
        pager.replaceChildren();
        return;
      }
      const table = el("table", { class: "data-table" });
      table.append(
        el(
          "thead",
          {},
          el(
            "tr",
            {},
            ...[
              "Record",
              "Form",
              "Production date",
              "Review",
              "Sync / version",
              "",
            ].map((x) => el("th", { scope: "col" }, x)),
          ),
        ),
      );
      const body = el("tbody");
      for (const item of items) {
        const record = item.record || item,
          formRow = app.forms.find(
            (f) => f.id === (record.ppmFormId || item.ppmFormId),
          );
        const review = item.reviewReference || item.server?.reviewReference;
        body.append(
          el(
            "tr",
            {},
            el(
              "td",
              {},
              el(
                "strong",
                {},
                record.batchNo || record.lotNo || record.id.slice(0, 12),
              ),
              el("small", {}, record.id),
            ),
            el("td", {}, formRow?.ppmCode || "—"),
            el(
              "td",
              {},
              String(record.productionDate || "").slice(0, 10) || "—",
            ),
            el("td", {}, badge(review?.status || "PENDING_REVIEW")),
            el(
              "td",
              {},
              app.mode === "mobile"
                ? badge(item.status || "SYNCED")
                : el(
                    "span",
                    {},
                    `Revision ${record.currentRevisionNo || item.serverRevisionNo || 1}`,
                  ),
            ),
            el(
              "td",
              {},
              button(
                "Open",
                () => app.editRecord(record.id, formRow, item),
                { small: true, glyph: "arrow" },
              ),
            ),
          ),
        );
      }
      table.append(body);
      result.append(el("div", { class: "data-table-scroll" }, table));
      pager.replaceChildren(
        button(
          "Previous",
          () => {
            page--;
            cursor = previousCursors.pop() ?? null;
            load();
          },
          { small: true, disabled: page === 1 },
        ),
        el("span", {}, total === null || total === undefined ? `${items.length} records shown · view ${page}` : `${total} records · view ${page}`),
        button(
          "Next",
          () => {
            page++;
            previousCursors.push(cursor);
            cursor = nextCursor;
            load();
          },
          { small: true, disabled: !hasMore },
        ),
      );
    } catch (error) {
      if (!closed && seq === request) {
        result.replaceChildren(
          empty("Unable to load records", errorMessage(error)),
        );
        showError(error);
      }
    }
  };
  for (const c of [filter, status, searchMode])
    c.addEventListener("change", () => {
      page = 1;
      cursor = null;
      previousCursors.length = 0;
      load();
    });
  const searchChanged = debounce(() => {
    page = 1;
    cursor = null;
    previousCursors.length = 0;
    load();
  });
  search.addEventListener("input", searchChanged);
  app.main.append(
    sectionTitle(
      form ? form.title : "Records",
      form ? form.ppmCode : "Production entries and review references",
      [
        button("New record", () => app.newRecord(filter.value), {
          kind: "primary",
          glyph: "plus",
        }),
      ],
    ),
    el(
      "div",
      { class: "filters", role: "search", "aria-label": "Filter records" },
      search,
      searchMode,
      filter,
      status,
    ),
    accessNotice,
    result,
    pager,
  );
  app.reloadRecords = load;
  const recheckAccess = () => { if (app.mode === "mobile" && document.visibilityState !== "hidden") void load(); };
  window.addEventListener("focus", recheckAccess);
  document.addEventListener("visibilitychange", recheckAccess);
  document.addEventListener("ppms-sync-status", recheckAccess);
  app.cleanup = () => {
    closed = true;
    request++;
    clearTimeout(accessTimer);
    searchChanged.cancel();
    window.removeEventListener("focus", recheckAccess);
    document.removeEventListener("visibilitychange", recheckAccess);
    document.removeEventListener("ppms-sync-status", recheckAccess);
    app.reloadRecords = null;
  };
  await load();
}

export async function localRecordPage(store, formIds, {
  cursor = null, query = "", reviewStatus = "", searchMode = "contains", limit = 25,
  continueReading = () => true,
} = {}) {
  const forms = [...new Set(formIds)].sort();
  const items = [];
  let last = null;
  const text = query.trim().toLowerCase();
  for (const formId of forms) {
    if (cursor && formId < cursor.formId) continue;
    const after = cursor?.formId === formId ? cursor.after : null;
    for await (const row of store.scan("records", { formId, after })) {
      if (!continueReading()) return { items: [], hasMore: false, nextCursor: null };
      const record = row.value;
      if ((record.deleted || record.remoteDeleted) && !["SAVED_LOCALLY", "PENDING_SYNC", "SYNCING", "FAILED", "CONFLICT"].includes(record.status)) continue;
      if (reviewStatus && (record.server?.reviewReference?.status || record.reviewReference?.status || "PENDING_REVIEW") !== reviewStatus) continue;
      if (text && ![record.id, record.record?.batchNo, record.record?.lotNo].filter(Boolean).some((value) => {
        const candidate = String(value).toLowerCase();
        return searchMode === "exact" ? candidate === text : searchMode === "prefix" ? candidate.startsWith(text) : candidate.includes(text);
      })) continue;
      if (items.length === limit) return { items, hasMore: true, nextCursor: last };
      items.push(record);
      last = { formId, after: row.key };
    }
  }
  return { items, hasMore: false, nextCursor: null };
}
