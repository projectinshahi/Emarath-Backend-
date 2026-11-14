// Compares two http-matrix.cjs results route by route and role by role.
//
//   node test/harness/compare.cjs <baseline.json> <candidate.json> [--expect <file.tsv>] [--bodies]
//
// Without --expect, any status difference fails. With --expect, the differences must equal the
// file's lines exactly — `role<TAB>route label<TAB>baseline status<TAB>candidate status`, `#`
// comments allowed — nothing missing and nothing extra. --bodies also compares the 2xx body hashes
// (reported, and failing the run, only for routes whose status matched); timestamp fields are
// already dropped by http-matrix. Responses that differ between two runs by nature are excluded:
// the Audit Log (each run records its own sign-ins) and the follow-up types, which the backend
// seeds with fresh ids on their first read. Add more with --ignore-body "GET /api/x,GET /api/y".
const fs = require('node:fs');
const { parseArgs } = require('./local-only.cjs');

const args = parseArgs(process.argv.slice(2));
const IGNORE_BODY = new Set([
  'GET /api/audit/log',
  'GET /api/settings/activity-reminders/follow-up-types',
  'GET /api/settings/activity-reminders/workflow',
  // PDF exports embed their generation time.
  'GET /api/reports/revenue/export',
  'GET /api/reports/sales-funnel/export',
  ...String(args['ignore-body'] ?? '')
    .split(',')
    .map((label) => label.trim())
    .filter(Boolean),
]);
const [baseFile, candidateFile] = args._;
if (!baseFile || !candidateFile) {
  console.error(
    'usage: compare.cjs <baseline.json> <candidate.json> [--expect <file>] [--bodies]',
  );
  process.exit(2);
}
const base = JSON.parse(fs.readFileSync(baseFile, 'utf8'));
const candidate = JSON.parse(fs.readFileSync(candidateFile, 'utf8'));

const differences = [];
const bodyDifferences = [];
for (const role of new Set([
  ...Object.keys(base.statuses),
  ...Object.keys(candidate.statuses),
])) {
  const a = base.statuses[role] ?? {};
  const b = candidate.statuses[role] ?? {};
  for (const label of new Set([...Object.keys(a), ...Object.keys(b)])) {
    if (a[label] !== b[label])
      differences.push(
        [role, label, a[label] ?? 'absent', b[label] ?? 'absent'].join('\t'),
      );
    else if (args.bodies && !IGNORE_BODY.has(label)) {
      const ha = base.bodies?.[role]?.[label];
      const hb = candidate.bodies?.[role]?.[label];
      if (ha !== hb) bodyDifferences.push(`${role}\t${label}`);
    }
  }
}
differences.sort();

let failed = false;
if (args.expect) {
  const expected = fs
    .readFileSync(args.expect, 'utf8')
    .split(/\r?\n/)
    .filter((line) => line.trim() && !line.startsWith('#'))
    .sort();
  const missing = expected.filter((line) => !differences.includes(line));
  const unexpected = differences.filter((line) => !expected.includes(line));
  console.log(
    `differences: ${differences.length} (expected ${expected.length})`,
  );
  for (const line of missing) console.log(`MISSING     ${line}`);
  for (const line of unexpected) console.log(`UNEXPECTED  ${line}`);
  failed = missing.length > 0 || unexpected.length > 0;
} else {
  console.log(`differences: ${differences.length}`);
  for (const line of differences) console.log(`DIFF  ${line}`);
  failed = differences.length > 0;
}
if (args.bodies) {
  console.log(`body differences (same status): ${bodyDifferences.length}`);
  for (const line of bodyDifferences) console.log(`BODY  ${line}`);
  failed = failed || bodyDifferences.length > 0;
}
console.log(failed ? 'RESULT: FAIL' : 'RESULT: PASS');
process.exit(failed ? 1 : 0);
