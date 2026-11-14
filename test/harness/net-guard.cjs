// Preloaded (-r / NODE_OPTIONS=--require) into every check that runs inside the real repositories:
// any TCP/TLS connection to a host that is not this machine is refused before DNS or connect, and
// noted in NET_GUARD_LOG with the host redacted (only its last label is kept). NET_GUARD_ALLOW is a
// comma list of exact host names that may pass (the frontend build's Google Fonts hosts).
const net = require('node:net');
const fs = require('node:fs');

const LOG = process.env.NET_GUARD_LOG;
const ALLOW = new Set(
  (process.env.NET_GUARD_ALLOW || '').split(',').filter(Boolean),
);
const loopback = (host) =>
  !host ||
  host === 'localhost' ||
  host === '::1' ||
  host === '::' ||
  host === '0.0.0.0' ||
  /^127\./.test(host) ||
  /^::ffff:127\./i.test(host);
const redact = (host) => `…${String(host).split('.').slice(-1)[0]}`;
const note = (line) => {
  if (!LOG) return;
  try {
    fs.appendFileSync(
      LOG,
      `${new Date().toISOString()} pid ${process.pid} ${line}\n`,
    );
  } catch {}
};

const original = net.Socket.prototype.connect;
net.Socket.prototype.connect = function guardedConnect(...args) {
  let first = args[0];
  if (Array.isArray(first)) first = first[0];
  let host;
  let port;
  let path;
  if (first && typeof first === 'object') ({ host, port, path } = first);
  else if (
    typeof first === 'number' ||
    (typeof first === 'string' && /^\d+$/.test(first))
  ) {
    port = first;
    host = typeof args[1] === 'string' ? args[1] : undefined;
  } else if (typeof first === 'string') path = first;

  if (path || loopback(host)) return original.apply(this, args);
  if (ALLOW.has(host)) {
    note(`ALLOWED ${host}:${port}`);
    return original.apply(this, args);
  }
  note(`BLOCKED ${redact(host)}:${port}`);
  const error = Object.assign(
    new Error('net-guard: connection to a host outside this machine refused'),
    { code: 'ECONNREFUSED' },
  );
  process.nextTick(() => this.destroy(error));
  return this;
};
note(`guard loaded (${process.argv.slice(1, 3).join(' ')})`);
