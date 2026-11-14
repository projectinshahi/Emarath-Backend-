// RA-1 checks over HTTP against a served build on a disposable database: held roles stay listed
// and marked, a new assignment of one is refused and recorded on the role with codes and ids only,
// an account that already holds a held role keeps it, and every other assignment still works.
//
//   node test/harness/role-assignment.cjs --api http://127.0.0.1:5091/api \
//     --accounts <run>/accounts.json --server <server url> --db <the served database> \
//     --out <run>/role-assignment.json
//
// It adds two role rows to that database first: a BDM built-in (the role does not exist yet;
// BDM-IMPL is deferred) and a custom MIS-based role. Run it only against disposable data.
const fs = require('node:fs');
const crypto = require('node:crypto');
// jsonb keeps its own key order, so metadata is compared as data, never as a string.
const { isDeepStrictEqual } = require('node:util');
const {
  parseArgs,
  pg,
  withDatabase,
  localDatabaseUrl,
} = require('./local-only.cjs');

const args = parseArgs(process.argv.slice(2));
if (!args.api || !args.accounts || !args.server || !args.db || !args.out) {
  console.error(
    'usage: role-assignment.cjs --api <base> --accounts <file> --server <url> --db <name> --out <file>',
  );
  process.exit(2);
}
const api = new URL(args.api);
if (!['localhost', '127.0.0.1', '::1'].includes(api.hostname)) {
  throw new Error('--api must be a backend on this machine');
}

const REFUSAL = 'This role cannot be assigned yet.';
const BDM_ID = 'e1000000-0000-4000-8000-000000000001';
const MIS_CUSTOM_ID = 'e1000000-0000-4000-8000-000000000002';

async function call(method, path, cookie, body) {
  const response = await fetch(`${args.api}/${path}`, {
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
  return { status: response.status, text, json };
}

async function signIn(role) {
  const account = JSON.parse(fs.readFileSync(args.accounts, 'utf8')).find(
    (entry) => entry.role === role,
  );
  const response = await fetch(`${args.api}/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: account.email, password: account.password }),
  });
  if (response.status !== 200 && response.status !== 201) {
    throw new Error(`sign-in failed for ${role}: ${response.status}`);
  }
  return (response.headers.getSetCookie?.() ?? [])
    .map((line) => line.split(';')[0])
    .join('; ');
}

const results = [];
function check(id, description, pass, detail) {
  results.push({ id, description, pass: Boolean(pass), detail });
}

/** A new member's form; the values are throwaway and never printed. */
function newMember(roleId) {
  const tag = crypto.randomBytes(4).toString('hex');
  return {
    firstName: `Ra${tag}`,
    lastName: `Harness${tag}`,
    email: `ra1.${tag}@harness.test`,
    phone: `9715${String(crypto.randomInt(10_000_000, 99_999_999))}`,
    password: crypto.randomBytes(12).toString('base64url'),
    roleId,
  };
}

(async () => {
  const url = withDatabase(args.server, args.db);
  localDatabaseUrl(url);
  const db = new (pg().Client)({ connectionString: url });
  await db.connect();
  const one = async (sql, params) => (await db.query(sql, params)).rows[0];

  await db.query(
    `INSERT INTO roles (id, name, base_role, system_key, updated_at)
     VALUES ($1, 'BDM (harness)', 'SALES_MANAGER', 'BDM', now()),
            ($2, 'Reporting (harness)', 'MIS', NULL, now())
     ON CONFLICT (id) DO NOTHING`,
    [BDM_ID, MIS_CUSTOM_ID],
  );
  const misId = (await one(`SELECT id FROM roles WHERE system_key = 'MIS'`)).id;
  const managerRoleId = (
    await one(`SELECT id FROM roles WHERE system_key = 'SALES_MANAGER'`)
  ).id;
  const agentRoleId = (
    await one(`SELECT id FROM roles WHERE system_key = 'SALES_AGENT'`)
  ).id;
  const agent = await one(
    `SELECT id, role, role_id FROM users WHERE email = 'harness.sales-agent@harness.test'`,
  );
  const misHolder = await one(
    `SELECT id, role, role_id FROM users WHERE email = 'harness.mis@harness.test'`,
  );
  const admin = await signIn('SUPERADMIN');
  const adminId = (
    await one(
      `SELECT id FROM users WHERE email = 'harness.superadmin@harness.test'`,
    )
  ).id;

  // New refusal rows are told apart by id, not by time: `created_at` holds UTC wall-clock time
  // while the session's time zone is the machine's, so a time filter can miss them.
  const blockedIds = async () =>
    (
      await db.query(
        `SELECT id FROM audit_events WHERE action = 'ASSIGN_BLOCKED'`,
      )
    ).rows.map((row) => row.id);
  const blockedSince = async (known) =>
    (
      await db.query(
        `SELECT entity_type, entity_id, action, actor_type, actor_id, source, metadata
           FROM audit_events WHERE action = 'ASSIGN_BLOCKED' AND NOT (id = ANY($1::uuid[]))
          ORDER BY created_at`,
        [known],
      )
    ).rows;

  // A1–A2: every live role is listed; each held one is marked with its reason.
  const live = Number(
    (await one(`SELECT count(*) AS n FROM roles WHERE deleted_at IS NULL`)).n,
  );
  const listed = await call('GET', 'users/roles', admin);
  const byId = new Map((listed.json ?? []).map((role) => [role.id, role]));
  const misBased = (listed.json ?? []).filter(
    (role) => role.baseRole === 'MIS',
  );
  check(
    'A1',
    'GET /users/roles lists every live role, held ones included',
    listed.status === 200 && byId.size === live,
    { status: listed.status, listed: byId.size, live },
  );
  check(
    'A2',
    'MIS-based roles (built-in and custom) are held as MIS_NOT_ACTIVATED, the BDM built-in as BDM_NOT_RELEASED, every other role is assignable',
    misBased.length === 2 &&
      misBased.every(
        (role) =>
          role.assignable === false && role.holdReason === 'MIS_NOT_ACTIVATED',
      ) &&
      byId.get(BDM_ID)?.assignable === false &&
      byId.get(BDM_ID)?.holdReason === 'BDM_NOT_RELEASED' &&
      [...byId.values()]
        .filter((role) => role.baseRole !== 'MIS' && role.id !== BDM_ID)
        .every((role) => role.assignable === true && role.holdReason === null),
    {
      held: [...byId.values()]
        .filter((role) => role.assignable === false)
        .map((role) => [role.name, role.holdReason]),
    },
  );

  // A3–A5: a new member with a held role is refused; nothing is created; the refusal is recorded
  // on the role with codes only.
  for (const [id, roleId, hold, label] of [
    ['A3', misId, 'MIS_NOT_ACTIVATED', 'the MIS built-in'],
    ['A4', MIS_CUSTOM_ID, 'MIS_NOT_ACTIVATED', 'a custom MIS-based role'],
    ['A5', BDM_ID, 'BDM_NOT_RELEASED', 'the BDM built-in'],
  ]) {
    const since = await blockedIds();
    const form = newMember(roleId);
    const reply = await call('POST', 'users', admin, form);
    const created = await one(
      `SELECT count(*) AS n FROM users WHERE email = $1`,
      [form.email],
    );
    const events = await blockedSince(since);
    const recorded = JSON.stringify(events);
    check(
      id,
      `POST /users with ${label} is refused (400), creates nothing, and is recorded once on the role with codes and ids only`,
      reply.status === 400 &&
        reply.json?.message === REFUSAL &&
        Number(created.n) === 0 &&
        events.length === 1 &&
        events[0].entity_type === 'ROLE' &&
        events[0].entity_id === roleId &&
        events[0].actor_type === 'USER' &&
        events[0].actor_id === adminId &&
        events[0].source === 'users.create' &&
        isDeepStrictEqual(events[0].metadata, { reason: 'ROLE_HELD', hold }) &&
        [
          form.email,
          form.phone,
          form.firstName,
          form.lastName,
          form.password,
        ].every((value) => !recorded.includes(value)),
      { status: reply.status, created: Number(created.n), events },
    );
  }

  // A6: moving a member to a held role is refused; the member is unchanged; the record names them.
  {
    const since = await blockedIds();
    const reply = await call('PATCH', `users/${agent.id}`, admin, {
      roleId: misId,
    });
    const after = await one(`SELECT role, role_id FROM users WHERE id = $1`, [
      agent.id,
    ]);
    const events = await blockedSince(since);
    check(
      'A6',
      'PATCH /users/:id to a held role is refused (400), the member keeps their role, and the record carries their id',
      reply.status === 400 &&
        after.role === agent.role &&
        after.role_id === agent.role_id &&
        events.length === 1 &&
        events[0].source === 'users.update' &&
        isDeepStrictEqual(events[0].metadata, {
          reason: 'ROLE_HELD',
          hold: 'MIS_NOT_ACTIVATED',
          userId: agent.id,
        }),
      { status: reply.status, after, events },
    );
  }

  // A7: an account that already holds MIS keeps it; a save that re-sends it is no assignment.
  {
    const since = await blockedIds();
    const reply = await call('PATCH', `users/${misHolder.id}`, admin, {
      roleId: misHolder.role_id,
      jobTitle: 'Harness analyst',
    });
    const after = await one(
      `SELECT role, role_id, job_title FROM users WHERE id = $1`,
      [misHolder.id],
    );
    check(
      'A7',
      'an existing MIS holder stays editable: re-sending their role is accepted and changes nothing else',
      reply.status === 200 &&
        after.role === 'MIS' &&
        after.role_id === misHolder.role_id &&
        after.job_title === 'Harness analyst' &&
        (await blockedSince(since)).length === 0,
      { status: reply.status, after },
    );
  }

  // A8–A9: assignments of roles that are not held still work.
  {
    const since = await blockedIds();
    const moved = await call('PATCH', `users/${agent.id}`, admin, {
      roleId: managerRoleId,
    });
    const after = await one(`SELECT role FROM users WHERE id = $1`, [agent.id]);
    const restored = await call('PATCH', `users/${agent.id}`, admin, {
      roleId: agentRoleId,
    });
    const form = newMember(agentRoleId);
    const created = await call('POST', 'users', admin, form);
    check(
      'A8',
      'moving a member to a role that is not held still works (and back)',
      moved.status === 200 &&
        after.role === 'SALES_MANAGER' &&
        restored.status === 200,
      { moved: moved.status, role: after.role, restored: restored.status },
    );
    check(
      'A9',
      'creating a member with a role that is not held still works, with no refusal recorded',
      (created.status === 200 || created.status === 201) &&
        (await blockedSince(since)).length === 0,
      { status: created.status },
    );
  }

  await db.end();
  fs.writeFileSync(args.out, JSON.stringify({ results }, null, 2));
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
