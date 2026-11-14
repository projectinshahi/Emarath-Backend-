// Fixture accounts for the harness: the built-in roles (through the app's own seedBuiltInRoles)
// and one active account per internal role, linked to its built-in, with a fresh random password
// generated on every run. No seed file and no published password is involved.
//
//   node test/harness/fixtures.cjs --dist <build>/dist --db <url> --out <run>/accounts.json
//
// The passwords are throwaway values for a disposable database. They are written only to the
// --out file (keep it outside the repository) so the other harness scripts can sign in, and never
// printed. Sales roles share the team "Harness Team A"; the others have no team.
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { REPO, localDatabaseUrl, parseArgs, pg } = require('./local-only.cjs');

const args = parseArgs(process.argv.slice(2));
if (!args.dist || !args.db || !args.out) {
  console.error(
    'usage: fixtures.cjs --dist <dist> --db <url> --out <accounts.json>',
  );
  process.exit(2);
}
localDatabaseUrl(args.db);
const dist = path.resolve(args.dist);
const bcrypt = require(path.join(REPO, 'node_modules', 'bcryptjs'));
const { seedBuiltInRoles } = require(
  path.join(dist, 'roles', 'built-in-roles.js'),
);
const { DEFAULT_ROLE_PERMISSIONS } = require(
  path.join(dist, 'permissions', 'default-role-permissions.js'),
);
const SALES = [
  'SUPERADMIN',
  'SALES_MANAGER',
  'SALES_AGENT',
  'CUSTOMER_SERVICE_AGENT',
  'MARKETING_ANALYST',
];

/** Just the four calls seedBuiltInRoles makes, over plain SQL. */
function roleClient(db) {
  const first = async (sql, values) =>
    (await db.query(sql, values)).rows[0] ?? null;
  return {
    role: {
      findUnique: ({ where }) =>
        where.systemKey !== undefined
          ? first('SELECT id FROM roles WHERE system_key = $1', [
              where.systemKey,
            ])
          : first('SELECT id FROM roles WHERE name = $1', [where.name]),
      findFirst: ({ where }) =>
        first(
          'SELECT id FROM roles WHERE system_key = $1 AND deleted_at IS NULL',
          [where.systemKey],
        ),
      create: ({ data }) =>
        first(
          `INSERT INTO roles (id, name, base_role, system_key, parent_id, updated_at)
           VALUES (gen_random_uuid(), $1, $2::"UserRole", $3, $4, now()) RETURNING id`,
          [data.name, data.baseRole, data.systemKey, data.parentId],
        ),
    },
    rolePermission: {
      createMany: async ({ data }) => {
        for (const row of data) {
          await db.query(
            `INSERT INTO role_permissions (id, role_id, module, can_view, can_create, can_edit,
               can_delete, can_approve, can_export, scope, updated_at)
             VALUES (gen_random_uuid(), $1, $2, $3, $4, $5, $6, $7, $8, $9, now())`,
            [
              row.roleId,
              row.module,
              row.canView,
              row.canCreate,
              row.canEdit,
              row.canDelete,
              row.canApprove,
              row.canExport,
              row.scope,
            ],
          );
        }
        return { count: data.length };
      },
    },
  };
}

(async () => {
  const db = new (pg().Client)({ connectionString: args.db });
  await db.connect();
  try {
    const seeded = await seedBuiltInRoles(roleClient(db));
    const accounts = [];
    for (const role of Object.keys(DEFAULT_ROLE_PERMISSIONS)) {
      const slug = role.toLowerCase().replace(/_/g, '-');
      const email = `harness.${slug}@harness.test`;
      const password = crypto.randomBytes(18).toString('base64url');
      const team =
        SALES.includes(role) && role !== 'SUPERADMIN' ? 'Harness Team A' : null;
      await db.query(
        `INSERT INTO users (id, name, email, username, password_hash, role, role_id, team, is_active, updated_at)
         VALUES (gen_random_uuid(), $1, $2, $2, $3, $4::"UserRole",
                 (SELECT id FROM roles WHERE system_key = $6 AND deleted_at IS NULL), $5, true, now())
         ON CONFLICT (email) DO UPDATE SET password_hash = EXCLUDED.password_hash,
           role = EXCLUDED.role, role_id = EXCLUDED.role_id, team = EXCLUDED.team,
           is_active = true, deleted_at = NULL, updated_at = now()`,
        [
          `Harness ${role}`,
          email,
          bcrypt.hashSync(password, 10),
          role,
          team,
          role,
        ],
      );
      accounts.push({ role, email, password, team });
    }
    fs.writeFileSync(path.resolve(args.out), JSON.stringify(accounts, null, 1));
    console.log(
      `built-in roles created ${seeded.created.length}, kept ${seeded.kept.length}, skipped ${seeded.skipped.length}; ` +
        `${accounts.length} accounts written to ${path.basename(args.out)} (passwords not printed)`,
    );
  } finally {
    await db.end();
  }
})().catch((error) => {
  console.error(error.message);
  process.exit(1);
});
