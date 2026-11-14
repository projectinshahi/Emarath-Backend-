# Disposable-database harness (PH-0)

These are runtime checks for permissions and data scope against a **throwaway local PostgreSQL**. They complement the Jest suites:

- `npm test` covers units and the guard-level route-admission matrix;
- `npm run test:e2e` covers the HTTP contract, without a database.

They are the B1/B2A review harnesses, moved into the repository and made path-independent.

## Safety rules

The scripts enforce these rules themselves:

- **Loopback databases only.** Every script refuses a database URL whose host is not `localhost`, `127.0.0.1` or `::1`.
- **No `.env`.**
  - `serve.cjs` forces every `*DATABASE_URL*` variable to the given local URL.
  - It runs from the build folder, which holds no `.env`.
  - It switches Tawseel and Resend off.
- **No outbound network.** `net-guard.cjs` is preloaded into the server and refuses any connection to a host that is not this machine.
- **No published passwords.** `fixtures.cjs` creates its own accounts with **fresh random passwords on every run**. It writes them only to the `--out` file you choose (keep it outside the repository) and never prints them.
- **The repository's `dist/` is never touched.** `build.cjs` compiles to a folder outside the repo, so a running `nest start --watch` is not disturbed.
- **Enforcement is never switched on in the source.**
  - `build.cjs --enforce` makes a _copy_ of the build with the one constant `PERMISSION_GUARD_ENFORCEMENT` flipped.
  - Switching for real stays a reviewed code change (ADR-0102).

## One-time setup: a local PostgreSQL

Any local PostgreSQL 16+ with `pg_trgm` works. To get one without Docker or an installer:

```bash
T=/tmp/emarath-harness            # any folder outside the repo
npm install --prefix "$T/pgpkg" embedded-postgres@17.9.0-beta.16
node test/harness/pg-local.cjs init  --pkg "$T/pgpkg" --data "$T/pgdata" --port 55613
node test/harness/pg-local.cjs start --pkg "$T/pgpkg" --data "$T/pgdata"
# … later: node test/harness/pg-local.cjs stop --pkg "$T/pgpkg" --data "$T/pgdata"
```

On Windows Git Bash, keep `C:\WINDOWS\system32` on `PATH` (initdb needs it).

## A run, step by step

```bash
SRV=postgresql://postgres@127.0.0.1:55613/postgres
DB=postgresql://postgres@127.0.0.1:55613/harness_tpl

# 1. A database built from every migration, in folder order.
node test/harness/db.cjs create --server "$SRV" --db harness_tpl

# 2. A build outside the repo (+ an enforce copy).
node test/harness/build.cjs --out "$T/build" --enforce

# 3. Built-in roles (the app's own seedBuiltInRoles) + one account per internal role.
node test/harness/fixtures.cjs --dist "$T/build/dist" --db "$DB" --out "$T/accounts.json"

# 4. A fresh copy per server, so each starts from identical data.
node test/harness/db.cjs clone --server "$SRV" --from harness_tpl --db hm_shadow
node test/harness/db.cjs clone --server "$SRV" --from harness_tpl --db hm_enforce
node test/harness/serve.cjs --dist "$T/build/dist" \
  --db postgresql://postgres@127.0.0.1:55613/hm_shadow  --port 5091 --log "$T/shadow.log" &
node test/harness/serve.cjs --dist "$T/build/dist-enforce" \
  --db postgresql://postgres@127.0.0.1:55613/hm_enforce --port 5092 --log "$T/enforce.log" &

# 5. Every non-public route as every account; then compare.
node test/harness/http-matrix.cjs --dist "$T/build/dist" --api http://127.0.0.1:5091/api \
  --accounts "$T/accounts.json" --out "$T/matrix-shadow.json" --bodies
node test/harness/http-matrix.cjs --dist "$T/build/dist-enforce" --api http://127.0.0.1:5092/api \
  --accounts "$T/accounts.json" --out "$T/matrix-enforce.json" --bodies
node test/harness/compare.cjs "$T/matrix-shadow.json" "$T/matrix-enforce.json" --bodies
grep -c "Would refuse" "$T/shadow.log"    # the shadow permission check's log

# 6. Before/after a change: build the old commit and the new one the same way, run both on
#    clones of one template, and compare with --expect <file> listing the approved differences.

# 7. MIS read-only (R1): business rows for the scope checks, then the checks in each mode.
node test/harness/db.cjs clone --server "$SRV" --from harness_tpl --db r1_tpl
node test/harness/db.cjs sql --server "$SRV" --db r1_tpl --file test/harness/mis-fixtures.sql
#    (serve a fresh clone of r1_tpl per build as in step 4, then)
node test/harness/mis-scope.cjs --api http://127.0.0.1:5092/api --accounts "$T/accounts.json"   --server "$SRV" --db <the enforce clone> --mode enforce --out "$T/mis-scope-enforce.json"

# 8. Held roles (RA-1): on a fresh clone of harness_tpl, served as in step 4.
node test/harness/role-assignment.cjs --api http://127.0.0.1:5091/api --accounts "$T/accounts.json" \
  --server "$SRV" --db <the served clone> --out "$T/role-assignment.json"

# 9. The last active Admin (LA-1): forced two-session races and staggered starts, on a fresh clone.
node test/harness/last-admin.cjs --api http://127.0.0.1:5091/api --accounts "$T/accounts.json" \
  --server "$SRV" --db <the served clone> --out "$T/last-admin.json" --rounds 3

# Clean up (unlinks the node_modules junction before deleting).
node test/harness/build.cjs --out "$T/build" --clean
```

## The tools

| Script                | Does                                                                                                                                                                                                                             |
| --------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `local-only.cjs`      | Shared guards: loopback-only URLs, argument parsing, the repo's own `pg`                                                                                                                                                         |
| `pg-local.cjs`        | Init, start or stop a throwaway PostgreSQL from an `embedded-postgres` package outside the repo                                                                                                                                  |
| `db.cjs`              | `create` (fresh UTF8 database + every migration), `clone`, `sql`, `fingerprint` (md5 of every table, for "nothing else changed" checks)                                                                                          |
| `build.cjs`           | Compile to a folder outside the repo (+ an `--enforce` copy); `--clean`                                                                                                                                                          |
| `fixtures.cjs`        | Built-in roles + one account per internal role, with random throwaway passwords                                                                                                                                                  |
| `serve.cjs`           | Run a build against a local database with the safety settings above                                                                                                                                                              |
| `http-matrix.cjs`     | Call every non-public route (except `/auth/*`) as every account; record statuses and, with `--bodies`, 2xx body hashes                                                                                                           |
| `compare.cjs`         | Diff two matrices; `--expect` makes the approved differences an exact contract                                                                                                                                                   |
| `net-guard.cjs`       | Preload that refuses non-local connections and logs them (`NET_GUARD_LOG`)                                                                                                                                                       |
| `mis-fixtures.sql`    | Fixed-id business rows for R1: open, restricted and archived leads, orders in every status, payments, calls with recording links, audit events, another user's saved filter                                                      |
| `mis-scope.cjs`       | MIS checks on those rows: reads in scope, restricted/archived hidden, totals = exports, no recording link, writes refused, own preferences only, every business table unchanged (`--mode shadow` expects MIS refused everywhere) |
| `role-assignment.cjs` | Held roles (RA-1): MIS-based and BDM roles listed but marked, a new assignment refused (400) and recorded on the role with codes only, a current holder kept, other assignments unchanged                                        |
| `last-admin.cjs`      | The last active Admin (LA-1): two Admins removing each other, forced to wait inside PostgreSQL and then released, and staggered; exactly one succeeds, the other is a recorded 409, one active Admin always remains              |

**What a status means:**

- **403:** the role rules or the permission check refused.
- **404:** admitted, but the placeholder id matches nothing or is out of scope.
- **400:** admitted, and validation refused the empty body.
- **503:** an optional integration is off (Tawseel).

Every write is sent with an empty body and a non-existent id, but run it only against disposable data.

**Run-dependent responses:** the Audit Log (each run records its own sign-ins), the revenue and sales-funnel PDF exports (they embed their generation time), and the follow-up types and activity workflow. **The backend seeds the follow-up types with fresh ids on their first read**, so a fresh database differs from any other. `compare.cjs` leaves those bodies out.

The guard-level counterpart is `src/permissions/route-admission-matrix.integration.spec.ts`, with its committed table in `test/permissions/route-admission.tsv`.
