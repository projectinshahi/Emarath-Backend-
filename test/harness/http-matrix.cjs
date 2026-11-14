// Calls every non-public route of a running harness backend as every fixture account and records
// the HTTP status of each call: the runtime counterpart of the route-admission matrix spec, which
// also sees data scoping (404 for a record out of scope) and validation (400).
//
//   node test/harness/http-matrix.cjs --dist <build>/dist --api http://127.0.0.1:5077/api \
//        --accounts <run>/accounts.json --out <run>/matrix-<label>.json [--roles MIS,QC] [--bodies]
//
// Routes are read from the compiled controllers' metadata (the same source as the spec). Path
// parameters get placeholders that match no record (an id that does not exist), and every write is
// sent with an empty JSON body, so a write that gets past the guards is refused by validation or
// finds nothing: run it only against a disposable database. /auth/* routes are skipped (they rotate
// the session); sign-in is exercised once per account. With --bodies, a hash of each 2xx response
// body is kept as well, for row-level comparison between two builds on the same data.
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { parseArgs } = require('./local-only.cjs');

const args = parseArgs(process.argv.slice(2));
if (!args.dist || !args.api || !args.accounts || !args.out) {
  console.error(
    'usage: http-matrix.cjs --dist <dist> --api <base> --accounts <file> --out <file> [--roles A,B] [--bodies]',
  );
  process.exit(2);
}
const api = new URL(args.api);
if (!['localhost', '127.0.0.1', '::1'].includes(api.hostname)) {
  throw new Error('--api must be a backend on this machine');
}
const dist = path.resolve(args.dist);
const { METHOD_METADATA, PATH_METADATA } = require(
  path.join(dist, '..', 'node_modules', '@nestjs', 'common', 'constants'),
);
const { RequestMethod } = require(
  path.join(dist, '..', 'node_modules', '@nestjs', 'common'),
);
const { IS_PUBLIC_KEY } = require(
  path.join(dist, 'auth', 'public.decorator.js'),
);

const NO_RECORD = '00000000-0000-4000-8000-0000000000aa';
const PLACEHOLDER = {
  type: 'pipelines',
  viewKey: 'harness-probe',
  providerStatus: 'harness',
};

function controllerFiles(dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const file = path.join(dir, entry.name);
    if (entry.isDirectory())
      return entry.name === 'generated' ? [] : controllerFiles(file);
    return entry.name.endsWith('.controller.js') ? [file] : [];
  });
}

function routes() {
  const found = [];
  for (const file of controllerFiles(dist)) {
    for (const value of Object.values(require(file))) {
      if (typeof value !== 'function') continue;
      const base = Reflect.getMetadata(PATH_METADATA, value);
      if (base === undefined) continue;
      for (const name of Object.getOwnPropertyNames(value.prototype)) {
        const handler = value.prototype[name];
        if (typeof handler !== 'function') continue;
        const method = Reflect.getMetadata(METHOD_METADATA, handler);
        if (method === undefined) continue;
        const sub = Reflect.getMetadata(PATH_METADATA, handler);
        const route = [base, sub].filter((p) => p && p !== '/').join('/');
        const isPublic =
          Reflect.getMetadata(IS_PUBLIC_KEY, handler) === true ||
          Reflect.getMetadata(IS_PUBLIC_KEY, value) === true;
        found.push({
          method: RequestMethod[method],
          route,
          isPublic,
          label: `${RequestMethod[method]} /api/${route}`,
        });
      }
    }
  }
  return found.sort((a, b) => a.label.localeCompare(b.label));
}

const concrete = (route) =>
  route.replace(/:([a-zA-Z]+)/g, (_, name) => PLACEHOLDER[name] ?? NO_RECORD);

function bodyHash(text) {
  try {
    const drop = new Set(['overdueBefore', 'generatedAt', 'serverTime', 'now']);
    const canonical = (value) =>
      Array.isArray(value)
        ? value.map(canonical)
        : value && typeof value === 'object'
          ? Object.fromEntries(
              Object.keys(value)
                .filter((key) => !drop.has(key) && !/At$/.test(key))
                .sort()
                .map((key) => [key, canonical(value[key])]),
            )
          : value;
    text = JSON.stringify(canonical(JSON.parse(text)));
  } catch {
    // not JSON (CSV, PDF): hash as is
  }
  return crypto.createHash('sha256').update(text).digest('hex').slice(0, 16);
}

async function call(method, url, cookie, body) {
  const response = await fetch(url, {
    method,
    headers: {
      ...(cookie ? { Cookie: cookie } : {}),
      ...(body ? { 'Content-Type': 'application/json' } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(60000),
  });
  const text = await response.text();
  return { status: response.status, text, headers: response.headers };
}

(async () => {
  const accounts = JSON.parse(fs.readFileSync(args.accounts, 'utf8')).filter(
    (account) => !args.roles || args.roles.split(',').includes(account.role),
  );
  const all = routes();
  const probe = all.filter(
    (route) => !route.isPublic && !route.route.startsWith('auth'),
  );
  const result = {
    generatedFrom: path.basename(dist),
    routes: probe.length,
    statuses: {},
    bodies: {},
  };
  for (const account of accounts) {
    const login = await call('POST', `${args.api}/auth/login`, null, {
      email: account.email,
      password: account.password,
    });
    if (login.status !== 200 && login.status !== 201) {
      throw new Error(`sign-in failed for ${account.role}: ${login.status}`);
    }
    const cookie = (login.headers.getSetCookie?.() ?? [])
      .map((line) => line.split(';')[0])
      .join('; ');
    const statuses = {};
    const bodies = {};
    for (const route of probe) {
      const reply = await call(
        route.method,
        `${args.api}/${concrete(route.route)}`,
        cookie,
        route.method === 'GET' ? undefined : {},
      );
      statuses[route.label] = reply.status;
      if (args.bodies && reply.status >= 200 && reply.status < 300) {
        bodies[route.label] = bodyHash(reply.text);
      }
    }
    result.statuses[account.role] = statuses;
    if (args.bodies) result.bodies[account.role] = bodies;
    const tally = {};
    for (const status of Object.values(statuses))
      tally[status] = (tally[status] ?? 0) + 1;
    console.log(`${account.role}: ${JSON.stringify(tally)}`);
  }
  fs.writeFileSync(path.resolve(args.out), JSON.stringify(result, null, 1));
  console.log(
    `${probe.length} routes × ${accounts.length} accounts → ${path.basename(args.out)}`,
  );
})().catch((error) => {
  console.error(error.message);
  process.exit(1);
});
