// Disposable databases for the harness. Loopback servers only (see local-only.cjs).
//
//   node test/harness/db.cjs create      --server <url> --db <name>   fresh UTF8 database + every migration
//   node test/harness/db.cjs clone       --server <url> --from <name> --db <name>
//   node test/harness/db.cjs sql         --server <url> --db <name> --file <file.sql>
//   node test/harness/db.cjs fingerprint --server <url> --db <name> [--out <file.json>]
//
// <url> is the server's maintenance URL, e.g. postgresql://postgres@127.0.0.1:55613/postgres.
// `create` applies prisma/migrations/*/migration.sql in folder order, as `prisma migrate deploy`
// would, without Prisma's history table. `fingerprint` is an md5 of every table's full contents,
// for "nothing else changed" checks.
const fs = require('node:fs');
const path = require('node:path');
const {
  REPO,
  localDatabaseUrl,
  withDatabase,
  parseArgs,
  pg,
  identifier,
} = require('./local-only.cjs');

const args = parseArgs(process.argv.slice(2));
const [command] = args._;
const MIGRATIONS = path.join(REPO, 'prisma', 'migrations');

async function connect(url) {
  localDatabaseUrl(url);
  const client = new (pg().Client)({ connectionString: url });
  await client.connect();
  return client;
}

async function recreate(server, db, template) {
  const admin = await connect(server);
  try {
    await admin.query(`DROP DATABASE IF EXISTS ${identifier(db)} WITH (FORCE)`);
    await admin.query(
      template
        ? `CREATE DATABASE ${identifier(db)} TEMPLATE ${identifier(template)}`
        : `CREATE DATABASE ${identifier(db)} ENCODING 'UTF8' TEMPLATE template0`,
    );
  } finally {
    await admin.end();
  }
}

const commands = {
  async create() {
    await recreate(args.server, args.db);
    const client = await connect(withDatabase(args.server, args.db));
    try {
      const names = fs
        .readdirSync(MIGRATIONS)
        .filter((name) =>
          fs.existsSync(path.join(MIGRATIONS, name, 'migration.sql')),
        )
        .sort();
      for (const name of names) {
        await client.query(
          fs.readFileSync(path.join(MIGRATIONS, name, 'migration.sql'), 'utf8'),
        );
      }
      console.log(`created ${args.db} with ${names.length} migrations`);
    } finally {
      await client.end();
    }
  },
  async clone() {
    await recreate(args.server, args.db, args.from);
    console.log(`cloned ${args.from} -> ${args.db}`);
  },
  async sql() {
    const client = await connect(withDatabase(args.server, args.db));
    try {
      await client.query(fs.readFileSync(args.file, 'utf8'));
      console.log(`ran ${path.basename(args.file)} on ${args.db}`);
    } finally {
      await client.end();
    }
  },
  async fingerprint() {
    const client = await connect(withDatabase(args.server, args.db));
    try {
      const { rows: tables } = await client.query(
        `SELECT table_name FROM information_schema.tables
          WHERE table_schema = 'public' AND table_type = 'BASE TABLE' ORDER BY table_name`,
      );
      const out = {};
      for (const { table_name: table } of tables) {
        const { rows } = await client.query(
          `SELECT count(*)::int AS n, md5(coalesce(string_agg(t::text, '|' ORDER BY t::text), '')) AS h
             FROM "${table.replace(/"/g, '')}" t`,
        );
        out[table] = `${rows[0].n}:${rows[0].h}`;
      }
      const text = JSON.stringify(out, null, 1);
      if (args.out) fs.writeFileSync(args.out, text);
      else console.log(text);
    } finally {
      await client.end();
    }
  },
};

if (!commands[command] || !args.server || !args.db) {
  console.error(
    'usage: db.cjs create|clone|sql|fingerprint --server <url> --db <name> …',
  );
  process.exit(2);
}
commands[command]().catch((error) => {
  console.error(error.message);
  process.exit(1);
});
