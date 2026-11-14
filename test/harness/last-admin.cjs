// LA-1 checks over HTTP against a served build on a disposable database: at least one active Admin
// always remains, however two Admins race to remove each other.
//
//   node test/harness/last-admin.cjs --api http://127.0.0.1:5091/api \
//     --accounts <run>/accounts.json --server <server url> --db <the served database> \
//     --out <run>/last-admin.json [--rounds 3]
//
// It adds a second Admin ("Admin B", random throwaway password, never printed) beside the fixture
// Admin, and resets both between trials. A forced race holds both Admins' rows from a third
// connection, sends both requests, waits until PostgreSQL shows both waiting on a lock, then
// releases: so the two removals are truly concurrent, not merely sent close together. Run it only
// against disposable data.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const {
  REPO,
  parseArgs,
  pg,
  withDatabase,
  localDatabaseUrl,
} = require('./local-only.cjs');

const args = parseArgs(process.argv.slice(2));
if (!args.api || !args.accounts || !args.server || !args.db || !args.out) {
  console.error(
    'usage: last-admin.cjs --api <base> --accounts <file> --server <url> --db <name> --out <file> [--rounds n]',
  );
  process.exit(2);
}
const api = new URL(args.api);
if (!['localhost', '127.0.0.1', '::1'].includes(api.hostname)) {
  throw new Error('--api must be a backend on this machine');
}
const ROUNDS = Number(args.rounds ?? 3);
const DELAYS = [0, 2, 5, 10, 20, 50, 100];
const REFUSAL = 'At least one active Admin must remain.';
const B_EMAIL = 'harness.admin-b@harness.test';
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const bcrypt = require(path.join(REPO, 'node_modules', 'bcryptjs'));

async function call(method, urlPath, cookie, body) {
  const response = await fetch(`${args.api}/${urlPath}`, {
    method,
    headers: {
      ...(cookie ? { Cookie: cookie } : {}),
      ...(body ? { 'Content-Type': 'application/json' } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(60000),
  });
  const text = await response.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    // not JSON
  }
  return { status: response.status, json };
}

async function signIn(email, password) {
  const response = await fetch(`${args.api}/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password }),
  });
  if (response.status !== 200 && response.status !== 201) {
    throw new Error(`sign-in failed: ${response.status}`);
  }
  return (response.headers.getSetCookie?.() ?? [])
    .map((line) => line.split(';')[0])
    .join('; ');
}

const results = [];
function check(id, description, pass, detail) {
  results.push({ id, description, pass: Boolean(pass), detail });
}

(async () => {
  const url = withDatabase(args.server, args.db);
  localDatabaseUrl(url);
  const db = new (pg().Client)({ connectionString: url });
  await db.connect();
  const one = async (sql, params) => (await db.query(sql, params)).rows[0];

  const fixtureAdmin = JSON.parse(fs.readFileSync(args.accounts, 'utf8')).find(
    (entry) => entry.role === 'SUPERADMIN',
  );
  const adminRoleId = (
    await one(`SELECT id FROM roles WHERE system_key = 'SUPERADMIN'`)
  ).id;
  const agentRoleId = (
    await one(`SELECT id FROM roles WHERE system_key = 'SALES_AGENT'`)
  ).id;
  const bPassword = crypto.randomBytes(18).toString('base64url');
  await db.query(
    `INSERT INTO users (id, name, email, username, password_hash, role, role_id, is_active, updated_at)
     VALUES (gen_random_uuid(), 'Harness Admin B', $1, $1, $2, 'SUPERADMIN', $3, true, now())
     ON CONFLICT (email) DO UPDATE SET password_hash = EXCLUDED.password_hash`,
    [B_EMAIL, bcrypt.hashSync(bPassword, 10), adminRoleId],
  );
  const a = await one(`SELECT id FROM users WHERE email = $1`, [
    fixtureAdmin.email,
  ]);
  const b = await one(`SELECT id FROM users WHERE email = $1`, [B_EMAIL]);

  /** Both Admins active, Admin-based and live again; no other Admin exists. */
  async function reset() {
    await db.query(
      `UPDATE users SET role = 'SUPERADMIN', role_id = $2, is_active = true, deleted_at = NULL,
              job_title = NULL, updated_at = now()
        WHERE id = ANY($1::uuid[])`,
      [[a.id, b.id], adminRoleId],
    );
    const others = await one(
      `SELECT count(*) AS n FROM users
        WHERE role = 'SUPERADMIN' AND is_active AND deleted_at IS NULL AND NOT (id = ANY($1::uuid[]))`,
      [[a.id, b.id]],
    );
    if (Number(others.n) !== 0) throw new Error('another active Admin exists');
    return [
      await signIn(fixtureAdmin.email, fixtureAdmin.password),
      await signIn(B_EMAIL, bPassword),
    ];
  }
  const activeAdmins = async () =>
    Number(
      (
        await one(
          `SELECT count(*) AS n FROM users
            WHERE role = 'SUPERADMIN' AND is_active AND deleted_at IS NULL`,
        )
      ).n,
    );
  // New refusal rows are told apart by id, not by time: `created_at` holds UTC wall-clock time
  // while the session's time zone is the machine's, so a time filter can miss them.
  const refusalIds = async () =>
    (
      await db.query(
        `SELECT id FROM audit_events
          WHERE entity_type = 'USER' AND action IN ('UPDATE_BLOCKED', 'DELETE_BLOCKED')`,
      )
    ).rows.map((row) => row.id);
  const refusalsSince = async (known) =>
    (
      await db.query(
        `SELECT entity_id, action, actor_id, metadata FROM audit_events
          WHERE entity_type = 'USER' AND action IN ('UPDATE_BLOCKED', 'DELETE_BLOCKED')
            AND NOT (id = ANY($1::uuid[]))`,
        [known],
      )
    ).rows.filter((row) => row.metadata?.reason === 'LAST_ADMIN');

  // Each action, as one Admin against the other.
  const ACTIONS = {
    deactivate: (cookie, target) =>
      call('PATCH', `users/${target}`, cookie, { isActive: false }),
    demote: (cookie, target) =>
      call('PATCH', `users/${target}`, cookie, { roleId: agentRoleId }),
    delete: (cookie, target) => call('DELETE', `users/${target}`, cookie),
  };

  // S: one at a time, removing an Admin while another remains is allowed.
  {
    const [cookieA] = await reset();
    check(
      'L0',
      'two active Admins to start from',
      (await activeAdmins()) === 2,
    );
    let n = 1;
    for (const [name, act] of Object.entries(ACTIONS)) {
      const [cookie] = n === 1 ? [cookieA] : await reset();
      const reply = await act(cookie, b.id);
      check(
        `S${n}`,
        `an Admin may ${name} another Admin while one remains (200)`,
        reply.status === 200 && (await activeAdmins()) === 1,
        { status: reply.status },
      );
      n += 1;
    }
    const [cookie] = await reset();
    const edit = await call('PATCH', `users/${b.id}`, cookie, {
      jobTitle: 'Harness lead',
    });
    check(
      `S${n}`,
      'an ordinary edit of an Admin is unaffected (200)',
      edit.status === 200,
      { status: edit.status },
    );
  }

  // R: forced races, both requests waiting inside PostgreSQL before either may proceed.
  const PAIRS = [
    ['R1', 'deactivate each other', 'deactivate', 'deactivate'],
    ['R2', 'move each other to Sales Agent', 'demote', 'demote'],
    ['R3', 'delete each other', 'delete', 'delete'],
    ['R4', 'one deactivates, the other deletes', 'deactivate', 'delete'],
  ];
  for (const [id, label, first, second] of PAIRS) {
    const trials = [];
    for (let round = 0; round < ROUNDS; round += 1) {
      const [cookieA, cookieB] = await reset();
      const since = await refusalIds();
      const holder = new (pg().Client)({ connectionString: url });
      await holder.connect();
      const holderPid = (await holder.query('SELECT pg_backend_pid() AS p'))
        .rows[0].p;
      await holder.query('BEGIN');
      await holder.query(
        'SELECT id FROM users WHERE id = ANY($1::uuid[]) FOR UPDATE',
        [[a.id, b.id]],
      );
      const pending = [
        ACTIONS[first](cookieA, b.id),
        ACTIONS[second](cookieB, a.id),
      ];
      let waiting = 0;
      for (let tries = 0; tries < 400 && waiting < 2; tries += 1) {
        await sleep(25);
        waiting = Number(
          (
            await one(
              `SELECT count(*) AS n FROM pg_stat_activity
                WHERE datname = current_database() AND wait_event_type = 'Lock' AND pid <> $1`,
              [holderPid],
            )
          ).n,
        );
      }
      await holder.query('ROLLBACK');
      await holder.end();
      const replies = await Promise.all(pending);
      const statuses = replies.map((reply) => reply.status).sort();
      const refused = replies.find((reply) => reply.status === 409);
      const refusals = await refusalsSince(since);
      trials.push({
        waiting,
        statuses,
        active: await activeAdmins(),
        refusals: refusals.length,
        message: refused?.json?.message ?? null,
      });
    }
    check(
      id,
      `race, ${label}: both waited, exactly one succeeded, one refusal (409) recorded, one active Admin remains`,
      trials.every(
        (t) =>
          t.waiting >= 2 &&
          t.statuses.join() === '200,409' &&
          t.active === 1 &&
          t.refusals === 1 &&
          t.message === REFUSAL,
      ),
      { rounds: ROUNDS, trials },
    );
  }

  // T: staggered starts, no forced wait: whatever the timing, one active Admin remains, no 5xx,
  // and every 409 is a recorded refusal. (A caller removed first is refused at sign-in level.)
  for (const [idx, [, label, first, second]] of PAIRS.entries()) {
    const trials = [];
    for (const delay of DELAYS) {
      const [cookieA, cookieB] = await reset();
      const since = await refusalIds();
      const firstReply = ACTIONS[first](cookieA, b.id);
      await sleep(delay);
      const replies = await Promise.all([
        firstReply,
        ACTIONS[second](cookieB, a.id),
      ]);
      const statuses = replies.map((reply) => reply.status);
      trials.push({
        delay,
        statuses,
        active: await activeAdmins(),
        conflicts: statuses.filter((s) => s === 409).length,
        refusals: (await refusalsSince(since)).length,
      });
    }
    check(
      `T${idx + 1}`,
      `staggered, ${label}: one active Admin remains after every trial, no 5xx, each 409 a recorded refusal`,
      trials.every(
        (t) =>
          t.active >= 1 &&
          t.statuses.every((s) => s < 500) &&
          t.conflicts === t.refusals,
      ),
      { trials },
    );
  }

  await db.end();
  fs.writeFileSync(
    args.out,
    JSON.stringify({ rounds: ROUNDS, results }, null, 2),
  );
  const failed = results.filter((result) => !result.pass);
  for (const result of results) {
    console.log(
      `${result.pass ? 'ok  ' : 'FAIL'} ${result.id} ${result.description}`,
    );
  }
  console.log(`${results.length - failed.length}/${results.length} passed`);
  process.exit(failed.length === 0 ? 0 : 1);
})().catch((error) => {
  console.error(error);
  process.exit(1);
});
