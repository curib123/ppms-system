# Offline access, storage and synchronization

The public JavaScript API remains `offline.js`. The module now coordinates
synchronization; `offline-vault.js` owns IndexedDB, encryption, lookup indexes and
atomic local writes. `offline-access.js` owns local grant checks, and
`offline-common.js` contains shared value helpers. All four must ship in one
service-worker release.

## Access and recovery

An offline grant applies to one user, form, device and lease version until its
server-issued `expiresAt` timestamp. The client checks those bindings before
opening cached forms and before creating or reconciling a queued mutation. A
legacy cache without a complete grant must renew online. An observed server
revocation immediately invalidates the locally cached grant; network failures
and an expired web session do not impersonate a revocation.

Expiry preserves the encrypted vault, existing drafts and immutable queued work.
An editor can flush already-buffered input to its local draft during shutdown.
Encrypted export remains available. After online renewal, preserved drafts can
be reviewed and synchronized under current server permissions. The server still
verifies the signed author proof and current permissions for new mutations;
local expiry checks do not replace server authorization.

Local time enforcement is a device policy, not remote erasure or hardware-backed
digital rights management. The client rejects a clock substantially before the
server's issuance time. An operator must also manage device clock accuracy and
screen access. Server revocations cannot be learned by a disconnected device
before its next connection; the bounded grant supplies that offline limit.

New vaults require at least twelve normalized characters in their passphrase.
Existing vaults and encrypted backups continue to unlock with their original
passphrase, including the former eight-character minimum. There is no silent
re-encryption, password reset or destructive migration.

## IndexedDB upgrade and confidentiality

The database name remains `ppms-offline-v1`; its IndexedDB schema is version 2.
Existing encrypted envelopes, original mutation IDs, batch bodies and receipt
evidence are preserved. On the first unlock after upgrade, the client derives
lookup tags from authenticated data in batches of at most 128 rows. The upgrade
is resumable: it marks the user's index migration complete only after all rows
are indexed. Close old PPMS tabs if another connection blocks the schema upgrade.
Never clear site data as an upgrade workaround.

Form, record and status filters use HMAC-SHA256 tags derived with a separate,
domain-separated PBKDF2 key. Raw form IDs, queue status and field values are not
added as plaintext index columns. The AES-GCM encryption and its authenticated
entry-key binding remain unchanged. Existing user/entry identifiers and ciphertext
sizes remain observable, and equality of tags within a vault can reveal that
entries share a filter; this is not an assertion that all storage metadata is hidden.

An encrypted backup keeps the same `ppms-encrypted-vault-v1` format. Restore
verifies each ciphertext, discards supplied lookup metadata and reconstructs it
from the authenticated contents. It refuses to replace an existing vault.

The store exposes these bounded/scoped reads:

| Method | Behavior |
|---|---|
| `list(kind, {formId, recordId, status})` | Uses the corresponding compound lookup and returns matching values |
| `scan(kind, filters)` | Async iterator yielding `{key, value}`; pages stop at 128 entries or the first row crossing 1 MiB of ciphertext |
| `listPage(kind, {limit, after, ...filters})` | Returns `items` and `nextCursor` in entry-key order |
| `pendingQueue(filters)` | Reads only pending, syncing, failed and unresolved conflict entries |
| `incompleteBatches(formId)` | Reads only pending, syncing and blocked batches |
| `storageStatus()` | Reports persistence and available browser usage/quota estimates |

Scans use keyset boundaries. They are not an immutable snapshot across concurrent
local edits. Callers must retain the same filters when continuing a cursor.
Synchronization no longer decrypts completed history merely to find active work.
There is no automatic purge of completed client receipts or server history.

## Failure isolation and cursor recovery

A blocked or delayed batch reserves its affected records and dependencies.
Independent records in the same form can synchronize. A dependent mutation must
remain behind its predecessor until the original predecessor has an applied
receipt, or share the same ordered immutable batch. Explicit retry keeps the
original attempted request and mutation identities.

If a predecessor is durably rejected or conflicted, a dependent operation that
has never entered a batch becomes `FAILED` with
`DEPENDENCY_RECONCILIATION_REQUIRED`. Its original identity, dependency and data
stay intact. The sync screen offers **Reconcile and queue**: the user compares
the retained intent with the current server revision and supplies a reason.
Only that explicit review creates a fresh mutation ID with
`recoverySource: LOCAL_UNATTEMPTED`; it does not retarget or silently submit the
old dependent request. Other descendants remain available for their own review.
Attempted or uncertain batches retain their existing requests and recovery rules.

Locking or switching users stops additional batches immediately. The engine gives
an already-running request a one-second grace period to return and store its
durable receipt, then cancels an unresponsive request or pending Web Lock. A
cancelled attempted batch remains uncertain and retries with the same identity;
cancellation is never treated as proof that the server rejected the mutation.
The API transport also applies its independent request timeout.

If an acknowledgement proof expires while a device is disconnected, the client
obtains a fresh paged bootstrap and acknowledges its durable boundary. It does
not manufacture a cursor or silently skip feed events. Dirty local records survive
that refresh. A newly issued proof that still fails ends the attempt instead of
recursing indefinitely.

New clients request `referencePaging: true` on every bootstrap page, accumulate
assignment/personnel metadata and promote it only when the snapshot completes.
Publication events deactivate the prior cached
active template, while historical definitions remain available for records pinned
to them. A replayed older publication cannot replace a newer active definition
already obtained by bootstrap.

Browser storage remains subject to device capacity, eviction and user deletion.
The client requests persistence and reports whether it was granted; that is not
a backup guarantee. Export an encrypted vault before replacing a device, and
retain independent server backups for synchronized records.

## Verification

`node tests/offline_client.mjs --node` uses real WebCrypto and emulated IndexedDB.
The suite covers schema-1 upgrade, shorter legacy passphrases, opaque compound
lookups, bounded keyset pages, preserved immutable retries, isolated failures,
grant expiry/revocation, cursor renewal and authenticated restore. The same suite
without `--node` runs in Chromium. Physical device behavior remains part of the
deployment acceptance checks in `operations.md`.
