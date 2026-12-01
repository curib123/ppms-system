import { el, button, badge, modal, showError } from "./ui.js";

// Overview is deliberately bounded; each boundary can be explored through a
// separately paged neighborhood without pretending the overview is complete.
export async function showTraceTree(app, output) {
  const content = el("div", { class: "trace-tree" });
  const navigation = el("div", { class: "pagination" });
  const dialog = modal("Trace · " + (output.outputCode || output.id), el("div", {}, content, navigation), [], { wide: true });
  let root = output.id, direction = null, cursor = null, previous = [], request = 0;
  const load = async () => {
    const sequence = ++request;
    try {
      const params = new URLSearchParams(direction ? { mode: "neighbors", direction, limit: 50 } : { maxNodes: 100 });
      if (cursor) params.set("cursor", cursor);
      const tree = await app.api.request(`/trace/outputs/${encodeURIComponent(root)}/tree?` + params);
      if (!dialog.isConnected || sequence !== request) return;
      const nodes = new Map(tree.nodes.map((node) => [node.id, node]));
      const edges = tree.edges || [], adjacency = new Map(), shown = new Set();
      const boundaries = new Set(tree.expandableRoots || []);
      for (const edge of edges) {
        if (!adjacency.has(edge.source)) adjacency.set(edge.source, []);
        adjacency.get(edge.source).push(edge);
      }
      const explore = (node, nextDirection) => {
        root = node.id;
        direction = nextDirection;
        cursor = null;
        previous = [];
        void load();
      };
      const build = (id, depth = 0) => {
        const node = nodes.get(id);
        if (!node) return null;
        const item = el("li");
        const label = node.outputCode || node.recordCode || node.recordId || node.id;
        item.append(el("div", { class: "trace-node" },
          el("div", {}, el("strong", {}, label),
            el("span", {}, `${node.ppmCode || node.title || "Production"} · revision ${node.revisionNo || "—"}`)),
          badge(node.status),
          el("div", { class: "actions" },
            button("Record", () => app.editRecord(node.recordId, app.forms.find((form) => form.id === node.ppmFormId)), { small: true }),
            button("Upstream", () => explore(node, "upstream"), { small: true, "aria-label": `Explore upstream from ${label}` }),
            button("Downstream", () => explore(node, "downstream"), { small: true, "aria-label": `Explore downstream from ${label}` }))));
        if (boundaries.has(id)) item.append(el("small", {}, "More connections are available. Explore upstream or downstream to continue."));
        if (shown.has(id)) { item.append(el("small", {}, "Connection already shown above")); return item; }
        shown.add(id);
        if (depth < 30 && adjacency.has(id)) {
          const list = el("ul");
          for (const edge of adjacency.get(id)) {
            const child = build(edge.target, depth + 1);
            if (child) {
              child.prepend(el("span", { class: "trace-edge-label" }, edge.inputPath || "Connected output"));
              list.append(child);
            }
          }
          item.append(list);
        } else if (adjacency.has(id)) item.append(el("small", {}, "Explore this node to continue beyond the displayed depth."));
        return item;
      };
      content.replaceChildren(el("p", { class: "muted" }, direction
        ? `${direction === "upstream" ? "Incoming sources" : "Outgoing dependencies"} · ${tree.nodes.length} nodes on this page. Connections retain their exact record revision.`
        : "Arrows follow source outputs into dependent production records. Explore a node to page through its incoming or outgoing connections."));
      if (tree.truncated && !direction)
        content.append(el("p", { class: "notice" }, "This overview reached its display limit. Use Upstream or Downstream on a node to continue through its connections."));
      const roots = tree.nodes.filter((node) => !edges.some((edge) => edge.target === node.id));
      const list = el("ul");
      for (const node of roots.length ? roots : [nodes.get(tree.root)].filter(Boolean)) {
        const branch = build(node.id);
        if (branch) list.append(branch);
      }
      // Cycles or disconnected bounded branches must remain accessible as well.
      for (const node of tree.nodes) if (!shown.has(node.id)) {
        const branch = build(node.id);
        if (branch) list.append(branch);
      }
      content.append(list);
      navigation.replaceChildren();
      if (direction) navigation.append(
        button("Back to overview", () => { root = output.id; direction = null; cursor = null; previous = []; void load(); }, { small: true }),
        button("Previous connections", () => { cursor = previous.pop() ?? null; void load(); }, { small: true, disabled: previous.length === 0 }),
        el("span", {}, `Page ${previous.length + 1}`),
        button("Next connections", () => { previous.push(cursor); cursor = tree.nextCursor; void load(); }, { small: true, disabled: !tree.hasMore }));
    } catch (error) { if (dialog.isConnected && sequence === request) showError(error); }
  };
  dialog.addEventListener("close", () => { request++; }, { once: true });
  await load();
}
