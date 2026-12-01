# Source materials and public releases

The `docs/SA Documents.zip` office-document bundle was unrelated to the PPMS
runtime. It contained guides and office files for several other applications.
The Option B change removes it from the current source tree and excludes office
archives from release packages. Its contents were not needed to preserve the
26 PPMS form definitions, database conversion or original schema reference.

Removal from a new commit does not erase prior public Git history, forks or
downloads. The repository owner should decide whether those historical documents
were approved for public distribution and whether history cleanup is necessary.
This change does not claim to certify their confidentiality or rewrite history.

The archived database source remains because conversion/parity tests depend on it.
The canonical seed contains no user accounts or live production records; generated
credentials, password hashes and operational dumps must never be added to Git.
Use explicit synthetic test fixtures and keep deployment configuration untracked.

Create deployment packages with `python scripts/build_release.py --output
/secure/releases/ppms-release.tar.gz`. The allowlist contains runtime source,
schema/migrations and operator instructions, excludes unrelated documents and
development data, and records a checksum for each included file. Deploy the full
release atomically; the generated shell and PHP release header must match.
