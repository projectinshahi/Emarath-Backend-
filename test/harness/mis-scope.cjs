// R1 runtime checks for MIS (read-only) on the mis-fixtures.sql rows: what MIS reads, what it may
// not read, which writes it is refused, and that nothing but its own preferences changes. Run once
// against a shadow build (expects MIS refused everywhere, as before R1) and once against an enforce
// build (expects the R1 read-only access):
//
//   node test/harness/mis-scope.cjs --api http://127.0.0.1:5092/api --accounts <run>/accounts.json \
//        --server postgresql://postgres@127.0.0.1:55613/postgres --db <clone with mis-fixtures.sql> \
//        --mode enforce|shadow --out <run>/mis-scope-<mode>.json
//
// Disposable databases only: it creates and deletes MIS saved filters and tries every kind of write.
const fs = require('node:fs');
const {
  parseArgs,
  pg,
  withDatabase,
  localDatabaseUrl,
} = require('./local-only.cjs');

const args = parseArgs(process.argv.slice(2));
if (
  !args.api ||
  !args.accounts ||
  !args.server ||
  !args.db ||
  !args.mode ||
  !args.out
) {
  console.error(
    'usage: mis-scope.cjs --api <base> --accounts <file> --server <url> --db <name> --mode enforce|shadow --out <file>',
  );
  process.exit(2);
}
const api = new URL(args.api);
if (!['localhost', '127.0.0.1', '::1'].includes(api.hostname)) {
  throw new Error('--api must be a backend on this machine');
}
const enforce = args.mode === 'enforce';

const LEAD = (n) =>
  `b0000000-0000-4000-8000-0000000000${String(n).padStart(2, '0')}`;
const ORDER = (n) =>
  `c0000000-0000-4000-8000-0000000000${String(n).padStart(2, '0')}`;
const RECORD = (n) =>
  `d0000000-0000-4000-8000-0000000000${String(n).padStart(2, '0')}`;
const AGENT_FILTER = 'a2000000-0000-4000-8000-000000000001';
const RECORDING_HOST = 'pbx.r1-fixture.test';

// Leads MIS may read: every unarchived lead outside the restricted pipeline.
const MIS_LEADS = [1, 2, 5, 8, 9, 10, 11, 12, 13, 14].map(LEAD).sort();
const MIS_ORDERS = [5, 8, 9, 10, 11, 12, 13].map(ORDER).sort();
const MIS_RECORDS = [5].map(RECORD);
// Tables MIS may change: its own preferences, its session, and the audit trail of its exports
// and sign-in. Everything else must keep its exact contents.
const MAY_CHANGE = new Set([
  'saved_filters',
  'user_view_preferences',
  'users',
  'refresh_tokens',
  'user_sessions',
  'audit_events',
]);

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
    // CSV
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

async function fingerprint(client) {
  const { rows: tables } = await client.query(
    `SELECT table_name FROM information_schema.tables
      WHERE table_schema = 'public' AND table_type = 'BASE TABLE' ORDER BY table_name`,
  );
  const out = {};
  for (const { table_name: table } of tables) {
    const { rows } = await client.query(
      `SELECT md5(coalesce(string_agg(t::text, '|' ORDER BY t::text), '')) AS h FROM "${table.replace(/"/g, '')}" t`,
    );
    out[table] = rows[0].h;
  }
  return out;
}

const results = [];
function check(id, description, pass, detail) {
  results.push({ id, description, pass: Boolean(pass), detail });
}
const ids = (rows, key = 'id') => (rows ?? []).map((row) => row[key]).sort();
const rowsOf = (reply) => reply.json?.rows ?? [];
const csvRows = (text) =>
  text.split(/\r?\n/).filter((line) => line.trim() !== '').length - 1;
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

(async () => {
  const url = withDatabase(args.server, args.db);
  localDatabaseUrl(url);
  const db = new (pg().Client)({ connectionString: url });
  await db.connect();
  const misId = (
    await db.query(
      `SELECT id FROM users WHERE email = 'harness.mis@harness.test'`,
    )
  ).rows[0].id;
  const agentFilterBefore = (
    await db.query(`SELECT t::text AS row FROM saved_filters t WHERE id = $1`, [
      AGENT_FILTER,
    ])
  ).rows[0].row;
  const before = await fingerprint(db);
  const eventsBefore = new Set(
    (await db.query('SELECT id FROM audit_events')).rows.map((row) => row.id),
  );

  const mis = await signIn('MIS');
  const admin = await signIn('SUPERADMIN');
  const adminId = (
    await db.query(
      `SELECT id FROM users WHERE email = 'harness.superadmin@harness.test'`,
    )
  ).rows[0].id;
  const now = new Date();
  const day = (offset) =>
    new Date(now.getTime() + offset * 86400000).toISOString();
  const window = `todayStart=${day(-1)}&todayEnd=${day(0)}&tomorrowEnd=${day(1)}`;
  const calls = `calls/log?from=${day(-2)}&to=${day(1)}&page=1&size=100`;

  // ---- Reads -------------------------------------------------------------------------------
  const reads = {
    leads: await call('GET', 'leads?page=1&size=100', mis),
    archived: await call('GET', 'leads?page=1&size=100&archived=true', mis),
    leadOpen: await call('GET', `leads/${LEAD(1)}`, mis),
    leadRestricted: await call('GET', `leads/${LEAD(3)}`, mis),
    leadRestrictedTimeline: await call('GET', `leads/${LEAD(3)}/timeline`, mis),
    duplicates: await call('GET', `leads/${LEAD(1)}/duplicates`, mis),
    leadsExport: await call('GET', 'leads/export?format=csv&scope=all', mis),
    activities: await call('GET', `activities?page=1&size=100&${window}`, mis),
    calls: await call('GET', calls, mis),
    callsSummary: await call(
      'GET',
      `calls/summary?from=${day(-2)}&to=${day(1)}`,
      mis,
    ),
    orders: await call('GET', 'logistics/orders?page=1&size=100', mis),
    orderRestricted: await call('GET', `logistics/orders/${ORDER(6)}`, mis),
    orderArchived: await call('GET', `logistics/orders/${ORDER(4)}`, mis),
    orderOpen: await call('GET', `logistics/orders/${ORDER(5)}`, mis),
    ordersQc: await call(
      'GET',
      'logistics/orders?page=1&size=100&status=QC_VERIFIED',
      mis,
    ),
    ordersExport: await call('GET', 'logistics/orders/export', mis),
    ordersSummary: await call('GET', 'logistics/orders/summary', mis),
    statusReport: await call('GET', 'reports/leads/by-status/summary', mis),
    statusExport: await call('GET', 'reports/leads/by-status/export', mis),
    records: await call('GET', 'accounts/records?page=1&size=100', mis),
    recordRestricted: await call('GET', `accounts/records/${RECORD(6)}`, mis),
    recordArchived: await call('GET', `accounts/records/${RECORD(4)}`, mis),
    recordOpen: await call('GET', `accounts/records/${RECORD(5)}`, mis),
    auditLog: await call('GET', 'audit/log?page=1&size=100', mis),
    auditRestrictedLead: await call(
      'GET',
      `audit/events?leadId=${LEAD(3)}`,
      mis,
    ),
  };
  const adminCalls = await call('GET', calls, admin);
  if (args.dump) {
    const dump = Object.fromEntries(
      Object.entries(reads).map(([k, v]) => [
        k,
        { status: v.status, body: v.text.slice(0, 700) },
      ]),
    );
    fs.writeFileSync(args.dump, JSON.stringify(dump, null, 1));
  }

  if (!enforce) {
    // Shadow (as shipped): MIS is refused every one of these, exactly as before R1.
    for (const [name, reply] of Object.entries(reads)) {
      check(
        `shadow-${name}`,
        `MIS refused ${name} in shadow`,
        reply.status === 403,
        reply.status,
      );
    }
  } else {
    const leadIds = ids(rowsOf(reads.leads));
    check(
      'T5-leads',
      'MIS lists every unarchived lead outside the restricted pipeline',
      same(leadIds, MIS_LEADS),
      leadIds.length,
    );
    check(
      'T8-leads-total',
      'Leads total = rows',
      reads.leads.json?.total === MIS_LEADS.length,
      reads.leads.json?.total,
    );
    check(
      'T7-archived',
      'Archived filter shows the archived lead only',
      same(ids(rowsOf(reads.archived)), [LEAD(4)]),
      ids(rowsOf(reads.archived)),
    );
    check(
      'T5-lead-detail',
      'Open lead detail 200',
      reads.leadOpen.status === 200,
      reads.leadOpen.status,
    );
    check(
      'T6-lead-detail',
      'Restricted lead detail 404',
      reads.leadRestricted.status === 404,
      reads.leadRestricted.status,
    );
    check(
      'T6-lead-timeline',
      'Restricted lead timeline 404',
      reads.leadRestrictedTimeline.status === 404,
      reads.leadRestrictedTimeline.status,
    );
    check(
      'T6-duplicates',
      'A restricted duplicate is not listed',
      reads.duplicates.status === 200 &&
        !reads.duplicates.text.includes(LEAD(7)),
      reads.duplicates.status,
    );
    check(
      'T8-leads-export',
      'Leads export rows = list total',
      reads.leadsExport.status === 200 &&
        csvRows(reads.leadsExport.text) === MIS_LEADS.length,
      `${reads.leadsExport.status} rows=${csvRows(reads.leadsExport.text)}`,
    );
    check(
      'T6-leads-export',
      'Leads export has no restricted or archived lead',
      !/R1 Restricted|R1 Duplicate Restricted|R1 Archived/.test(
        reads.leadsExport.text,
      ),
      '',
    );
    const activityLeads = rowsOf(reads.activities)
      .map((row) => row.lead?.id)
      .sort();
    check(
      'T6-activities',
      'Activities: the open lead’s only',
      reads.activities.status === 200 && same(activityLeads, [LEAD(1)]),
      `${reads.activities.status} ${activityLeads}`,
    );
    const callLeads = rowsOf(reads.calls)
      .map((row) => row.leadId ?? row.lead?.id)
      .sort();
    check(
      'T6-calls',
      'Call log: open, unarchived leads only',
      reads.calls.status === 200 && same(callLeads, [LEAD(1), LEAD(5)]),
      `${reads.calls.status} ${callLeads}`,
    );
    check(
      'T13-calls',
      'No recording link in any MIS call row',
      !reads.calls.text.includes(RECORDING_HOST) &&
        rowsOf(reads.calls).every((row) => row.audioUrl === null),
      '',
    );
    check(
      'T13-summary',
      'No recording link in the call summary',
      !reads.callsSummary.text.includes(RECORDING_HOST),
      reads.callsSummary.status,
    );
    const orderIds = ids(rowsOf(reads.orders));
    check(
      'T5-orders',
      'Orders: those of leads MIS can see',
      same(orderIds, MIS_ORDERS),
      orderIds.length,
    );
    check(
      'T8-orders-total',
      'Orders total = rows',
      reads.orders.json?.total === MIS_ORDERS.length,
      reads.orders.json?.total,
    );
    check(
      'T6-order-detail',
      'Restricted lead’s order 404',
      reads.orderRestricted.status === 404,
      reads.orderRestricted.status,
    );
    check(
      'T7-order-detail',
      'Archived lead’s order 404',
      reads.orderArchived.status === 404,
      reads.orderArchived.status,
    );
    check(
      'T5-order-detail',
      'Open order 200, no action offered',
      reads.orderOpen.status === 200 &&
        (reads.orderOpen.json?.allowedActions ?? []).length === 0,
      reads.orderOpen.json?.allowedActions,
    );
    check(
      'T8-orders-export',
      'Orders export rows = the QC-verified list total',
      reads.ordersExport.status === 200 &&
        csvRows(reads.ordersExport.text) === reads.ordersQc.json?.total,
      `${reads.ordersExport.status} rows=${csvRows(reads.ordersExport.text)} list=${reads.ordersQc.json?.total}`,
    );
    check(
      'T6-orders-export',
      'Orders export has no restricted or archived lead',
      !/R1 Restricted|R1 Archived/.test(reads.ordersExport.text),
      '',
    );
    check(
      'T8-orders-summary',
      'Orders summary total = the orders list total',
      reads.ordersSummary.status === 200 &&
        reads.ordersSummary.json?.total === MIS_ORDERS.length,
      reads.ordersSummary.text.slice(0, 160),
    );
    check(
      'T8-status-report',
      'Leads by Status report total = the leads list total',
      reads.statusReport.json?.total === MIS_LEADS.length,
      reads.statusReport.json?.total,
    );
    check(
      'T8-status-export',
      'Leads by Status export rows = the leads list total',
      reads.statusExport.status === 200 &&
        csvRows(reads.statusExport.text) === MIS_LEADS.length,
      `${reads.statusExport.status} rows=${csvRows(reads.statusExport.text)}`,
    );
    const recordIds = ids(rowsOf(reads.records));
    check(
      'T7-records',
      'Payments: the open lead’s only',
      same(recordIds, MIS_RECORDS),
      recordIds,
    );
    check(
      'T6-record-detail',
      'Restricted lead’s payment 404',
      reads.recordRestricted.status === 404,
      reads.recordRestricted.status,
    );
    check(
      'T7-record-detail',
      'Archived lead’s payment 404',
      reads.recordArchived.status === 404,
      reads.recordArchived.status,
    );
    check(
      'T5-record-detail',
      'Open payment 200, no move offered',
      reads.recordOpen.status === 200 &&
        (reads.recordOpen.json?.allowedMoves ?? []).length === 0 &&
        reads.recordOpen.json?.canCorrect === false,
      reads.recordOpen.status,
    );
    const actions = rowsOf(reads.auditLog)
      .map((row) => row.action)
      .filter((a) => a.startsWith('R1_'))
      .sort();
    check(
      'T15-audit-log',
      'Audit Log hides restricted-lead events, keeps the rest',
      same(actions, [
        'R1_ARCHIVED_LEAD_EVENT',
        'R1_NO_LEAD_EVENT',
        'R1_OPEN_LEAD_EVENT',
      ]),
      actions,
    );
    check(
      'T15-audit-total',
      'Audit Log total = rows',
      reads.auditLog.json?.total === rowsOf(reads.auditLog).length,
      reads.auditLog.json?.total,
    );
    check(
      'T15-journey',
      'Journey events of a restricted lead: none',
      reads.auditRestrictedLead.status === 404 ||
        (
          reads.auditRestrictedLead.json?.rows ??
          reads.auditRestrictedLead.json?.events ??
          []
        ).length === 0,
      reads.auditRestrictedLead.status,
    );
  }
  check(
    'T13-admin',
    'Admin still receives the recording links',
    adminCalls.status === 200 && adminCalls.text.includes(RECORDING_HOST),
    adminCalls.status,
  );

  // ---- Writes: business writes refused, own preferences only ---------------------------------
  const writes = {
    createLead: await call('POST', 'leads', mis, {
      name: 'MIS write',
      primaryPhone: '+971500009999',
      status: 'NEW',
    }),
    editLead: await call('PUT', `leads/${LEAD(1)}`, mis, { name: 'MIS edit' }),
    pinLead: await call('POST', `leads/${LEAD(1)}/pin`, mis, {}),
    noteLead: await call('POST', `leads/${LEAD(1)}/notes`, mis, {
      body: 'MIS note',
    }),
    statusLead: await call('POST', `leads/${LEAD(1)}/status`, mis, {
      status: 'WON',
    }),
    deleteLead: await call('DELETE', `leads/${LEAD(1)}`, mis),
    activity: await call('POST', 'activities', mis, {
      leadId: LEAD(1),
      type: 'TASK',
      dueAt: day(1),
    }),
    flagCall: await call('PATCH', `calls/${'e' + LEAD(1).slice(1)}/flag`, mis, {
      flagged: true,
    }),
    orderAction: await call(
      'POST',
      `logistics/orders/${ORDER(9)}/dispatch`,
      mis,
      { awbNumber: 'MISAWB1' },
    ),
    paymentMove: await call(
      'POST',
      `accounts/records/${RECORD(5)}/status`,
      mis,
      { status: 'PAYMENT_RECEIVED', expectedStatus: 'INITIAL' },
    ),
    kanban: await call('GET', 'leads/board', mis),
    importFields: await call('GET', 'leads/import/fields', mis),
    documents: await call('GET', 'documents', mis),
    tawseel: await call('GET', 'logistics/tawseel/pickup-locations', mis),
    assignmentRules: await call('GET', 'assignment-rules', mis),
  };
  for (const [name, reply] of Object.entries(writes)) {
    check(
      `T9-${name}`,
      `MIS refused ${name}`,
      reply.status === 403,
      reply.status,
    );
  }

  const own = await call('POST', 'saved-filters', mis, {
    name: 'MIS own filter',
    conditions: JSON.stringify([
      { field: 'status', operator: 'is', values: ['NEW'] },
    ]),
  });
  const others = {
    patch: await call('PATCH', `saved-filters/${AGENT_FILTER}`, mis, {
      name: 'taken over',
    }),
    remove: await call('DELETE', `saved-filters/${AGENT_FILTER}`, mis),
  };
  const listed = await call('GET', 'saved-filters', mis);
  const removed = own.json?.id
    ? await call('DELETE', `saved-filters/${own.json.id}`, mis)
    : { status: 0 };
  if (enforce) {
    check(
      'T12-own-create',
      'MIS creates its own saved filter',
      own.status === 201 || own.status === 200,
      own.status,
    );
    check(
      'T12-own-list',
      'MIS lists only its own filters',
      listed.status === 200 && !listed.text.includes(AGENT_FILTER),
      listed.status,
    );
    check(
      'T12-own-delete',
      'MIS deletes its own saved filter (R1-Q2)',
      removed.status === 200 || removed.status === 204,
      removed.status,
    );
    check(
      'T12-other-patch',
      'Another user’s filter: 404',
      others.patch.status === 404,
      others.patch.status,
    );
    check(
      'T12-other-delete',
      'Another user’s filter: 404',
      others.remove.status === 404,
      others.remove.status,
    );
  } else {
    check(
      'shadow-own-create',
      'MIS refused saved filters in shadow',
      own.status === 403,
      own.status,
    );
    check(
      'shadow-other',
      'MIS refused another user’s filter in shadow',
      others.patch.status === 403 && others.remove.status === 403,
      `${others.patch.status}/${others.remove.status}`,
    );
  }

  // ---- Nothing else changed ----------------------------------------------------------------
  const after = await fingerprint(db);
  const changed = Object.keys(after).filter(
    (table) => before[table] !== after[table],
  );
  const unexpected = changed.filter((table) => !MAY_CHANGE.has(table));
  check(
    'T12-fingerprint',
    'Every business table unchanged after all MIS calls',
    unexpected.length === 0,
    { changed, unexpected },
  );
  const agentFilterAfter = (
    await db.query(`SELECT t::text AS row FROM saved_filters t WHERE id = $1`, [
      AGENT_FILTER,
    ])
  ).rows[0]?.row;
  check(
    'T12-agent-filter',
    'The other user’s filter row is byte-identical',
    agentFilterAfter === agentFilterBefore,
    '',
  );
  const misFilters = Number(
    (
      await db.query('SELECT count(*) FROM saved_filters WHERE user_id = $1', [
        misId,
      ])
    ).rows[0].count,
  );
  check(
    'T12-own-clean',
    'MIS left no filter behind',
    misFilters === 0,
    misFilters,
  );
  const newEvents = (
    await db.query('SELECT id, action, actor_id FROM audit_events')
  ).rows.filter((event) => !eventsBefore.has(event.id));
  // The two sign-ins, and in enforce MIS's three exports (leads, orders, status report).
  const allowed = (event) =>
    (event.action === 'LOGIN' && [misId, adminId].includes(event.actor_id)) ||
    (event.action === 'EXPORTED' && event.actor_id === misId);
  const exported = newEvents.filter(
    (event) => event.action === 'EXPORTED',
  ).length;
  check(
    'T12-audit-new',
    'New audit events: the sign-ins and MIS’s own exports only',
    newEvents.every(allowed) && exported === (enforce ? 3 : 0),
    newEvents.map((event) => event.action),
  );
  await db.end();

  const failed = results.filter((result) => !result.pass);
  fs.writeFileSync(
    args.out,
    JSON.stringify({ mode: args.mode, results }, null, 2),
  );
  for (const result of results) {
    console.log(
      `${result.pass ? 'PASS' : 'FAIL'} ${result.id} — ${result.description}${result.pass ? '' : ` (${JSON.stringify(result.detail)})`}`,
    );
  }
  console.log(
    `mis-scope (${args.mode}): ${results.length - failed.length}/${results.length} passed`,
  );
  process.exit(failed.length ? 1 : 0);
})().catch((error) => {
  console.error(error);
  process.exit(1);
});
