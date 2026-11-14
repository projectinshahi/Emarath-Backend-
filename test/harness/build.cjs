// Compiles the backend OUTSIDE the repository for the harness, so a running `nest start --watch`
// (which serves this repo's dist/) is never disturbed.
//
//   node test/harness/build.cjs --out <dir>             <dir>/dist (+ <dir>/node_modules link)
//   node test/harness/build.cjs --out <dir> --enforce   also <dir>/dist-enforce
//   node test/harness/build.cjs --out <dir> --clean     unlink node_modules first, then delete <dir>
//
// `--enforce` copies dist/ and flips the one constant `PERMISSION_GUARD_ENFORCEMENT` to 'enforce'
// in the copy only. That is the only way the harness ever runs enforcement; the repository's
// constant is never touched (ADR-0102: switching is a reviewed code change, never a setting).
// The compiled code finds its packages through a junction to this repo's node_modules (Prisma's
// generated client loads by ESM import(), which ignores NODE_PATH).
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { REPO, parseArgs } = require('./local-only.cjs');

const args = parseArgs(process.argv.slice(2));
if (!args.out) {
  console.error('usage: build.cjs --out <dir> [--enforce] [--clean]');
  process.exit(2);
}
const out = path.resolve(args.out);
const link = path.join(out, 'node_modules');
if (out === REPO || out.startsWith(REPO + path.sep)) {
  throw new Error('--out must be outside the repository');
}

function unlinkModules() {
  // Remove the junction itself, never what it points to.
  if (fs.existsSync(link) && fs.lstatSync(link).isSymbolicLink())
    fs.unlinkSync(link);
}

if (args.clean) {
  unlinkModules();
  if (fs.existsSync(link))
    throw new Error(`${link} is not a link; refusing to delete`);
  fs.rmSync(out, { recursive: true, force: true });
  console.log(`removed ${out}`);
  process.exit(0);
}

fs.mkdirSync(out, { recursive: true });
const dist = path.join(out, 'dist');
fs.rmSync(dist, { recursive: true, force: true });
const tsc = spawnSync(
  process.execPath,
  [
    path.join(REPO, 'node_modules', 'typescript', 'bin', 'tsc'),
    '-p',
    path.join(REPO, 'tsconfig.build.json'),
    '--outDir',
    dist,
    '--incremental',
    'false',
  ],
  { stdio: 'inherit' },
);
if (tsc.status !== 0) throw new Error(`tsc exited with ${tsc.status}`);
if (!fs.existsSync(link)) {
  fs.symlinkSync(path.join(REPO, 'node_modules'), link, 'junction');
}
console.log(`built ${dist}`);

if (args.enforce) {
  const enforce = path.join(out, 'dist-enforce');
  fs.rmSync(enforce, { recursive: true, force: true });
  fs.cpSync(dist, enforce, { recursive: true });
  const guard = path.join(enforce, 'permissions', 'permissions.guard.js');
  const source = fs.readFileSync(guard, 'utf8');
  const pattern = /PERMISSION_GUARD_ENFORCEMENT = 'shadow'/g;
  const hits = source.match(pattern) ?? [];
  if (hits.length !== 1) {
    throw new Error(
      `expected one shadow constant in ${guard}, found ${hits.length}`,
    );
  }
  fs.writeFileSync(
    guard,
    source.replace(pattern, "PERMISSION_GUARD_ENFORCEMENT = 'enforce'"),
  );
  console.log(`built ${enforce} (enforcement on, copy only)`);
}
