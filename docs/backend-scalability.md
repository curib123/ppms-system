# Bounded backend reads and trace processing

This change keeps MySQLi, the existing PPMS tables, all 26 original definitions,
immutable revisions and receipt identities. Migration
`202612010007_read_query_indexes.sql` adds resumable indexes only. Existing
migration checksums and the canonical schema/seed are unchanged.

## Record lists

`GET /api/v1/records` retains the existing offset/page interface. Clients can use
`paging=cursor` for the first page and pass its `nextCursor` as `cursor` for the
next page. Continue sending the same filters. The signed cursor lasts one hour
and is bound to the authenticated actor, current readable form IDs, filters and
summary/full representation. A changed scope returns `RECORD_CURSOR_MISMATCH`;
restart from the first page. Every request still evaluates current permissions.

Cursor mode orders by `updatedAt DESC, id ASC` and seeks from the last delivered
row. It does not scan past an ever-growing offset. `hasMore` is calculated from a
bounded extra row and from the byte budget; the next cursor starts after the last
actually delivered row. Cursor mode omits the aggregate count (`total: null`)
unless `includeTotal=true` is requested. Offset mode keeps its count and
`nextOffset` for compatibility.

These are live lists, not database snapshots across multiple HTTP requests.
New or newly edited records can move to the front while browsing; refreshing
restarts the list. The cursor avoids offset shifts caused by newly inserted
records. It does not claim a historical snapshot or guarantee that an unseen row
which changes its sort position remains in the current traversal.

Search accepts `searchMode=contains` (the previous default), `prefix`, or `exact`.
Prefix and exact comparisons let the database consider existing identifier,
record-code, batch and lot indexes. Prefix treats `%`, `_` and `!` literally and
appends only its own trailing wildcard. Contains search keeps existing substring
semantics and can still require a scan. Select a form and production date range
when searching large histories; choose an exact code for a scanned identifier.
Actual query plans and latency depend on the data distribution and server.

Summary pages batch-load current revisions, reviews, conflict counts, impact
counts and account identities. They do not load document data or history per row.
`reviewReference.reviewerAccount` and `updatedByAccount` identify database users
with only ID, username, display name and role. Entered reviewer names and positions
remain document references. Account fields are current directory information;
the audited review action remains the historical attribution evidence.

Read-list orchestration lives in `Ppms_record_query_service`; mutation/revision
logic stays in `Ppms_record_service`. Shared readable-form authorization comes
from `Ppms_auth_service.visibleFormIds()` and is not cached across requests.

## Complete offline bootstrap metadata

New clients send `referencePaging: true` on every bootstrap request to include
records, templates, area assignments, personnel and trace outputs in the same
item/byte budget. The response echoes this capability. `areaAssignments` and
`personnel` contain that page's rows, not a
repeated first 200 entries. Clients must accumulate them by ID across the full
snapshot and replace their cached reference collections only when `hasMore` is
false. A partial page never carries a cursor acknowledgement token.

Already-open older shells do not send this capability. They continue receiving
complete reference arrays on every page, preserving their replacement behavior
even when the last page contains only trace outputs. Each collection is limited
to 200 entries for that legacy protocol; larger collections return HTTP 426
`CLIENT_UPDATE_REQUIRED` with instructions to save work and reopen after closing
all PPMS windows. They never silently truncate. A signed bootstrap cannot change
protocol partway through its pages.

Page tokens produced immediately before deployment remain readable; missing
reference-collection positions start at the beginning. Active assignments whose
production area is inactive are omitted. Assignment effective dates remain in
the payload so record validation can evaluate the selected production date.

The snapshot boundary/catch-up design is unchanged: each stream captures its
initial event sequence and later replays changes crossing the paged download.
This is not a long database transaction held open across requests. Plant timezone
is also returned on form-list rows, assignment responses and offline grants so
online and cached record creation share the server's business-date context.

## Trace graph exploration

The default `GET /api/v1/trace/outputs/{id}/tree` remains a bounded overview with
at most 250 nodes. `truncated` is explicit. `expandableRoots` lists visible node
IDs where the overview omitted branches; no response claims a complete graph
when this limit is reached.

For complete adjacent-branch exploration use:

```text
GET /api/v1/trace/outputs/{id}/tree?mode=neighbors&direction=downstream&limit=50
GET /api/v1/trace/outputs/{id}/tree?mode=neighbors&direction=upstream&limit=50
```

Follow `nextCursor` with the same root/direction until `hasMore` is false.
Each page has at most 100 adjacent rows plus its root. Pagination follows link
ID and output ID, so multiple outputs from the same downstream revision are
not skipped. Cursors are signed, expire after one hour, bind the actor/root/
direction/readable-form scope and recheck current authorization on each page.
Both output IDs and `revision:{revisionId}` roots are accepted. Recenter on a
returned node to explore its neighbors. Historical edges stay tied to their
exact revision; the latest record revision does not replace an older branch.
The `/trace/{id}/tree` alias remains compatible.

Graph reads live in `Ppms_trace_graph_service`. Access is filtered in the paged
neighbor query before applying its row limit, so unauthorized branches cannot
hide later authorized rows on that page.

## Atomic trace invalidation budgets

Changing evidence or provenance must invalidate all affected descendants in the
same transaction. Committing a partial background traversal would allow later
records to use stale outputs. `Ppms_trace_retirement_service` therefore preserves
the existing atomic contract and adds bounded queries, deduplicated traversal
and explicit work budgets:

| Environment/local setting | Default | Maximum accepted configuration |
|---|---:|---:|
| `TRACE_RETIRE_MAX_RECORDS` | 250 | 5,000 |
| `TRACE_RETIRE_MAX_OUTPUTS` | 2,000 | 20,000 |
| `TRACE_RETIRE_MAX_LINKS` | 5,000 | 50,000 |
| `TRACE_RETIRE_MAX_BYTES` | 16,777,216 | 268,435,456 |
| `TRACE_RETIRE_MAX_MILLISECONDS` | 10,000 | 60,000 |

The byte budget counts serialized output/record feed payloads. The time budget
is checked between bounded database operations; it does not cancel a SQL query
while that query is waiting for a lock. Database lock/time limits remain a
separate deployment concern.

Overflow raises `TRACE_PROPAGATION_LIMIT_EXCEEDED` with the exhausted resource,
limit and observed work. The enclosing transaction/savepoint rolls back the
originating revision, output status changes, downstream impacts and feed events.
Online/offline mutation flows retain a durable rejection receipt and the client
retains its edit. No part of an incomplete invalidation is published.

An administrator must inspect the graph and available capacity before raising a
budget. After resolving that capacity condition, review the preserved edit and
submit a new mutation identity through the existing reconciliation path. Reusing
an already rejected mutation ID returns its original receipt. Limits are operator
configuration; API callers cannot raise them. This is a bounded synchronous
solution, not a claim that arbitrarily large graphs now run in background jobs.

## Locking and lifecycle decisions

Form locks remain around mutations. They serialize permission/template changes,
device membership, sequence allocation and feed ordering with record writes.
Replacing them with isolated record locks without a new feed/watermark protocol
would weaken offline correctness. This work instead removes repeated read-side
authorization queries, batches list projections, bounds expensive traversal and
adds indexes without changing those invariants.

Revision history, audit events, immutable receipts and trace evidence are not
purged. Their retention policy requires the plant's operational requirements.
Monitor their growth, maintain tested backups and evaluate archive storage using
representative data; no generic TTL can safely remove receipt/revision evidence.

## Verification

New real HTTP/database regressions cover more than 200 assignments/personnel,
bounded snapshot pages and final-only acknowledgement, cursor/filter binding,
new-row insertion between pages, literal prefix metacharacters, summary/review
attribution parity, trace adjacency pages with multiple outputs per revision,
revision-root traversal and all-or-nothing invalidation overflow. Existing tests
continue to cover trace provenance changes, optimistic conflicts, retired
outputs, template pinning, immutable retries and migration replay.

These regressions establish behavior on disposable fixtures. They are not a
production-volume latency benchmark or a claim about physical mobile devices.
