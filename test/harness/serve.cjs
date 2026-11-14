// Runs a harness build (build.cjs) against a disposable database, in the foreground.
//
//   node test/harness/serve.cjs --dist <build>/dist --db <url> --port 5077 [--log <file>]
//
// Safety: every *DATABASE_URL* variable is forced to the given loopback URL; the working directory
// is the build folder, which holds no .env; every outbound connection to a non-local host is
// refused by net-guard.cjs; Tawseel and mail stay off. The JWT secret is random per start, so no
// session survives a restart. Point a browser at it with --cors http://localhost:3077.
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { localDatabaseUrl, parseArgs } = require('./local-only.cjs');

const args = parseArgs(process.argv.slice(2));
if (!args.dist || !args.db || !args.port) {
  console.error(
    'usage: serve.cjs --dist <dist> --db <url> --port <n> [--cors <origin>] [--log <file>]',
  );
  process.exit(2);
}
localDatabaseUrl(args.db);
const dist = path.resolve(args.dist);
const cwd = path.dirname(dist);
if (fs.readdirSync(cwd).some((name) => name.startsWith('.env'))) {
  throw new Error(`${cwd} holds a .env file; refusing to start there`);
}
const cors = args.cors ?? 'http://localhost:3077';
const env = { ...process.env };
for (const key of Object.keys(env)) {
  if (/DATABASE_URL/.test(key) || /^TAWSEEL_/.test(key) || /^RESEND_/.test(key))
    delete env[key];
}
Object.assign(env, {
  NODE_ENV: 'development',
  DATABASE_URL: args.db,
  DATABASE_URL_UNPOOLED: args.db,
  PORT: String(args.port),
  CORS_ORIGIN: cors,
  WEB_APP_URL: cors,
  LOGIN_RATE_LIMIT: '100000',
  MAIL_PROVIDER: 'log',
  STORAGE_PROVIDER: 'local',
  STORAGE_LOCAL_DIR: path.join(cwd, `storage-${args.port}`),
  STORAGE_LOCAL_BASE_URL: `http://localhost:${args.port}`,
  BUSINESS_TIME_ZONE: 'Asia/Dubai',
  JWT_ACCESS_SECRET: crypto.randomBytes(48).toString('base64url'),
  NODE_OPTIONS: `--require=${path.join(__dirname, 'net-guard.cjs')}`,
});
if (args.log) env.NET_GUARD_LOG = `${path.resolve(args.log)}.netguard`;

const out = args.log ? fs.openSync(path.resolve(args.log), 'a') : 'inherit';
const child = spawn(process.execPath, [path.join(dist, 'main.js')], {
  cwd,
  env,
  stdio: ['ignore', out, out],
});
console.log(
  `serving ${path.basename(dist)} on http://127.0.0.1:${args.port}/api (pid ${child.pid})`,
);
child.on('exit', (code) => process.exit(code ?? 0));
for (const signal of ['SIGINT', 'SIGTERM'])
  process.on(signal, () => child.kill(signal));
