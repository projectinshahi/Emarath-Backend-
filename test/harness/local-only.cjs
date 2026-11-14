// Shared helpers for the disposable-database harness (PH-0). Everything here refuses to touch a
// database that is not on this machine: the harness exists to test against throwaway data only.
const path = require('node:path');

const REPO = path.resolve(__dirname, '..', '..');

function isLoopbackHost(host) {
  return (
    host === 'localhost' ||
    host === '127.0.0.1' ||
    host === '::1' ||
    host === '[::1]' ||
    /^127\./.test(host)
  );
}

/** Throws unless `url` is a postgres URL on a loopback host. Returns the parsed URL. */
function localDatabaseUrl(url, label = 'database URL') {
  if (!url) throw new Error(`${label} is required`);
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error(`${label} is not a valid URL`);
  }
  if (!/^postgres(ql)?:$/.test(parsed.protocol)) {
    throw new Error(`${label} must be a postgres:// URL`);
  }
  if (!isLoopbackHost(parsed.hostname)) {
    throw new Error(
      `${label} must point at this machine (localhost/127.0.0.1); refusing ${parsed.hostname.split('.').slice(-1)[0]}`,
    );
  }
  return parsed;
}

/** Same database server, another database name. */
function withDatabase(url, database) {
  const parsed = localDatabaseUrl(url);
  parsed.pathname = `/${database}`;
  return parsed.toString();
}

/** `--name value` pairs and bare `--flag`s into an object; positional words into `_`. */
function parseArgs(argv) {
  const out = { _: [] };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (!arg.startsWith('--')) {
      out._.push(arg);
      continue;
    }
    const key = arg.slice(2);
    const next = argv[i + 1];
    if (next === undefined || next.startsWith('--')) out[key] = true;
    else {
      out[key] = next;
      i += 1;
    }
  }
  return out;
}

/** The backend's own `pg` (a runtime dependency), so the harness adds none. */
function pg() {
  return require(path.join(REPO, 'node_modules', 'pg'));
}

/** Database names are interpolated into DDL, so only plain identifiers are accepted. */
function identifier(name) {
  if (!/^[a-z_][a-z0-9_]{0,62}$/.test(name)) {
    throw new Error(`"${name}" is not a plain lower-case database name`);
  }
  return name;
}

module.exports = {
  REPO,
  isLoopbackHost,
  localDatabaseUrl,
  withDatabase,
  parseArgs,
  pg,
  identifier,
};
