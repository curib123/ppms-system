# Option B implementation and acceptance

This incrementally hardens the audited `1c4ba33` baseline. It retains CodeIgniter
3.1.13, native MySQLi, the original 26 forms, Header/Main/Summary, immutable
published templates, revision history, original authors, receipt-based retries,
and reviews that never lock ordinary editing. The red application theme, white
documents and dark fullscreen canvas remain shared controls.

The audit mixed confirmed defects, scale risks and operator decisions. This
document records their disposition without assigning a numerical quality score
or claiming production certification.

## Audit disposition

| Finding | Implementation or explicit decision |
|---|---|
| F01 Offline expiry | Validate grant user/form/device/lease and time bounds; block expired/revoked entry while preserving queued work and encrypted export. Renew online; substantial backward clock jumps require an online check. |
| F02 Blocked batches | Isolate blocked/backoff records and dependencies while allowing independent work. Attempted requests and mutation identities remain immutable. |
| F03 Full collection decrypts | Schema-2 encrypted lookup indexes use opaque HMAC tags. Scans have row/byte bounds, records use local cursors, and pending queries exclude completed history before decryption. |
| F04 Storage durability | Report persistence/quota and expose encrypted recovery from account, device, sync and expired-access views. Browser eviction remains possible; persistence is not a backup. |
| F05 Reviewer attribution | Show authoritative reviewer and recording accounts separately from entered reference names. Audit snapshots preserve the account identity at review time. |
| F06 Trace graph limits | Retain a bounded overview, disclose truncation and page adjacent branches tied to exact revisions. |
| F07 Large trace invalidation | Bound atomic traversal by records, outputs, links, feed bytes and elapsed time. Overflow rolls back the change while preserving the local edit and durable rejection receipt. |
| F08 Bootstrap truncation | New-client capability enables complete paginated assignments/personnel. Older active clients receive repeated complete small collections; oversized legacy requests require a client update. |
| F09 Offset paging | Add signed scope-bound keyset cursors without default aggregate counts. Existing offset callers remain compatible. |
| F10 Search scans | Add exact/prefix choices and additive indexes. Contains search retains its existing semantics; actual query performance depends on production data. |
| F11 Form locks | Retain locks protecting permission/version changes, sequences and feed boundaries. Batch read authorization/projections and throttle session writes instead of weakening those invariants. |
| F12 History growth | Add read-only capacity/cursor reporting. Preserve revisions, audits, receipts and trace evidence; destructive retention needs an explicit operating policy. |
| F13 Source documents | Remove the unrelated office archive from the current tree; package runtime files through an allowlist. Historical public Git copies remain for the owner's clearance/retention decision. |
| F14 Passphrase strength | Require at least 12 characters for new vaults. Existing valid shorter passphrases still unlock their encrypted data. |
| F15 Account protection | Add optional TOTP, confirmed enrollment, replay checks, single-use recovery codes, lockout, session revocation and audited CLI recovery. Existing users are not forcibly enrolled. |
| F16 Framework lifecycle | Preserve the pinned framework in this incremental change. Maintain compatibility tests and isolated business services; replacement requires a separate compatibility migration. |
| F17 CI action references | Pin actions to immutable upstream commits; future updates require deliberate review. |
| F18 Deployment controls | Supply HTTPS/public-root server examples, external read-only probes, checksummed runtime packages and restore verification. Actual TLS/proxy/database privileges remain deployment-owned. |
| F19 Large modules | Extract vault, access, session, account, list, trace-view, query, graph and retirement responsibilities. Reuse the existing builder model/renderer. |
| F20 Shell coherence | Generate a release identity and exact asset digests. Partial/mixed releases cannot install; controlled navigation uses matching cached HTML/JS/CSS. Cache eviction fails visibly instead of mixing versions. |

Additional regression fixes cover renewed grants, active-template selection,
authoritative plant timezone, buffered draft recovery, pending request shutdown
and user switching. Request deadlines include response-body reads. Cancelling a
write remains uncertain until its durable receipt is reconciled.

## Module boundaries

| Concern | Modules |
|---|---|
| Encrypted persistence/lookups | `offline-vault.js`, `offline-common.js` |
| Grant decisions and view expiry | `offline-access.js`, `offline-view.js` |
| Immutable synchronization | `offline.js` |
| Session/account lifecycle | `workspace-session.js`, `workspace-account.js`, `api.js` |
| Record and trace browsing | `record-list.js`, `trace-view.js` |
| Database read projections | `Ppms_record_query_service.php` |
| Trace reads/invalidation | `Ppms_trace_graph_service.php`, `Ppms_trace_retirement_service.php` |
| Second-factor lifecycle | `Ppms_mfa_service.php` |
| Verified public shell | `sync_offline_shell.py`, `service_worker.js`, generated `sw.js` and `shell_release.php` |

## Account security and recovery

**Your account → Two-step verification** starts an optional ten-minute enrollment.
Enter the setup key into an authenticator and confirm a code before MFA activates.
Save the ten recovery codes away from the device. Each works once; replacing codes
invalidates the old set. MFA changes retain the current session, revoke other
sessions and advance `authVersion`. Offline contexts must renew online.

TOTP uses the RFC 6238 30-second SHA-1 profile, six digits and one-step clock
tolerance. Used counters cannot replay. Password/factor attempts are rate limited;
login retains its generic credential error. The database stores authenticated
encrypted seeds and hashes of random recovery codes. Audit events omit secrets.

PHP OpenSSL AES-256-GCM and a stable `APP_ENCRYPTION_KEY` are required for enrolled
TOTP. Back up the key independently with deployment configuration: changing it
invalidates seed decryption and existing signed proofs. Recovery codes do not need
seed decryption. Password reset deliberately retains MFA.

If all factors are lost, a trusted local operator can run
`php index.php accounts reset_mfa`, providing JSON on standard input with `userId`
and a documented `reason`. This CLI-only action resets the factor, revokes all
sessions, advances authorization version and records an audit event. There is no
unauthenticated web or general admin-API bypass for this recovery.

Local expiry enforces application behavior; it cannot remotely erase a disconnected
device, recover a forgotten passphrase, or prevent an owner with the decryption key
from inspecting their backup. The server rechecks current authorization, signed
proof and device lease before accepting a write.

## Upgrade and rollback

1. Verify a backup/restore drill and retain the current release/configuration.
   Export encrypted copies of unsynchronized device work.
2. Pause writes and run `php index.php setup migrate`. Never reinstall or reimport
   the baseline. New additive migrations are `202612010007_read_query_indexes`
   and `202612010008_auth_second_factor`.
3. Package a clean committed checkout with `python scripts/build_release.py
   --output /secure/releases/ppms-release.tar.gz`. It rejects missing untracked
   runtime assets, dirty source, public-root output and overwrite; it includes
   checksums and excludes local credentials and unrelated documents.
4. Deploy the worker, PHP release marker and assets together through an atomic
   release-directory switch. Serve only `public/` over HTTPS.
5. Save work and close **all** PPMS windows before reopening. The worker does not
   force an active editor to reload. IndexedDB migration waits for old connections;
   do not clear site data to resolve a blocked upgrade.
6. Run `python scripts/deployment_check.py --base-url https://your-ppms-host/`,
   then verify sign-in, a pinned old record, a new revision, receipt replay,
   offline unlock/renewal and a trace branch before resuming use.

Browser schema 1 upgrades to schema 2 without changing encrypted records or
identities. **The old schema-1-only frontend cannot reopen a schema-2 vault.**
Rollback must retain a schema-2-capable frontend and compatible API, or use a
separately tested encrypted-recovery procedure. Never downgrade IndexedDB by
deleting local data. Additive SQL migrations may stay applied during a compatible
application rollback; do not drop history, evidence or factor tables.

Once any account enrolls in MFA, rollback must also retain an MFA-aware backend.
The pre-MFA backend ignores `AuthSecondFactor` and would accept password-only
sign-in even while that table reports MFA enabled. Leaving the additive table in
place does not preserve enforcement. A downgrade to pre-MFA authentication needs
a separate security review and deliberate, audited factor retirement/recovery;
it is not a supported routine rollback.

## Acceptance evidence and limits

The portable suite ran locally against disposable PHP 8.4.27/MariaDB 11.8.9
instances, including original installation/seed verification, migration replay,
API, platform, security, domain, sync and backup/restore checks. Node checks use
real WebCrypto with emulated IndexedDB and are explicitly labeled as such.

[Pull request #10](https://github.com/curib123/ppms-system/pull/10) contains current
source and CI checks. Actions runs PHP 8.3/MariaDB 10.11, PHP 8.4/MariaDB 11.8,
PHP 8.4/MySQL 8.4 and real Chromium browser/restore acceptance. Local Chromium
could not start under the execution environment's socket restriction; that
attempt is not reported as a pass.

No production data, production configuration, public Git history or live device
was changed during implementation. Physical Android/iOS keyboard behavior,
representative plant volumes, deployment-specific TLS/proxy policy and recovery
from actual production backups still need environment-specific evidence.
Intentional form locks, bounded trace work and contains-search costs remain
documented limits. See [backend contracts](backend-scalability.md),
[offline storage](offline-storage.md), [source materials](source-materials.md)
and [operations](operations.md).
