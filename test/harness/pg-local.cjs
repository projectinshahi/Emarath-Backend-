// A throwaway PostgreSQL server for the harness, run from an `embedded-postgres` package installed
// OUTSIDE this repository (the backend gains no dependency):
//
//   npm install --prefix <tmp>/pgpkg embedded-postgres@17.9.0-beta.16
//   node test/harness/pg-local.cjs init  --pkg <tmp>/pgpkg --data <tmp>/pgdata --port 55613
//   node test/harness/pg-local.cjs start --pkg <tmp>/pgpkg --data <tmp>/pgdata
//   node test/harness/pg-local.cjs stop  --pkg <tmp>/pgpkg --data <tmp>/pgdata
//
// The server listens on 127.0.0.1 only, with trust authentication for user `postgres`; its URL is
// postgresql://postgres@127.0.0.1:<port>/postgres. Any PostgreSQL 16+ on this machine with pg_trgm
// works as well — the other harness scripts only need a loopback URL.
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { parseArgs } = require('./local-only.cjs');

const args = parseArgs(process.argv.slice(2));
const [command] = args._;
if (!['init', 'start', 'stop'].includes(command) || !args.pkg || !args.data) {
  console.error(
    'usage: pg-local.cjs init|start|stop --pkg <dir> --data <dir> [--port 55613]',
  );
  process.exit(2);
}

function binDir(pkg) {
  const scope = path.join(pkg, 'node_modules', '@embedded-postgres');
  if (!fs.existsSync(scope)) {
    throw new Error(`no @embedded-postgres platform package under ${pkg}`);
  }
  for (const name of fs.readdirSync(scope)) {
    const bin = path.join(scope, name, 'native', 'bin');
    if (fs.existsSync(bin)) return bin;
  }
  throw new Error('no native/bin folder in the @embedded-postgres package');
}

function run(file, argv) {
  const result = spawnSync(file, argv, { stdio: 'inherit' });
  if (result.status !== 0) {
    throw new Error(`${path.basename(file)} exited with ${result.status}`);
  }
}

const bin = binDir(path.resolve(args.pkg));
const data = path.resolve(args.data);
const exe = (name) =>
  path.join(bin, process.platform === 'win32' ? `${name}.exe` : name);

if (command === 'init') {
  if (fs.existsSync(path.join(data, 'PG_VERSION'))) {
    throw new Error(`${data} already holds a cluster; use another folder`);
  }
  run(exe('initdb'), [
    '-D',
    data,
    '-U',
    'postgres',
    '-A',
    'trust',
    '-E',
    'UTF8',
    '--locale=C',
  ]);
  fs.appendFileSync(
    path.join(data, 'postgresql.conf'),
    `\nlisten_addresses = '127.0.0.1'\nport = ${Number(args.port ?? 55613)}\n`,
  );
  console.log(`initialised ${data} (port ${Number(args.port ?? 55613)})`);
} else if (command === 'start') {
  run(exe('pg_ctl'), [
    '-D',
    data,
    '-l',
    path.join(data, 'server.log'),
    '-w',
    'start',
  ]);
} else {
  run(exe('pg_ctl'), ['-D', data, '-m', 'fast', '-w', 'stop']);
}
