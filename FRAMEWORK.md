# Framework source

CodeIgniter **3.1.13**, MIT license, vendored from
https://github.com/bcit-ci/CodeIgniter/tree/3.1.13
at commit `bcb17eb8ba53a85de154439d0ab8ff1bed047bc9`.

`system/` is unchanged upstream code. The standard `application/` structure
is retained with PPMS configuration, controllers, model, and view added.
The upstream front controller is in `public/index.php` with absolute paths
to `system/` and `application/`, and production as the default environment.

No Composer or Node.js dependency is required to run this PHP application.

## Lifecycle boundary

Option B retains the pinned framework while isolating read projections, graph
reads, trace invalidation, encrypted persistence and authentication. Those
boundaries and HTTP/domain/restore acceptance suites form the compatibility
contract for a later framework migration.

Keep the PHP/database matrix current and review upstream framework/PHP security
advisories before releases. Do not silently modify vendored framework files or
claim a support guarantee for the pinned version. A future replacement must
preserve routing, transaction/lock behavior, validation, request limits, signed
cursors, immutable receipts and old-template access before changing traffic.
