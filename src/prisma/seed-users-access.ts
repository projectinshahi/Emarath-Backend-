/**
 * Users & Access reference data (ADR-0055): the built-in roles and the one
 * built-in lead form the "Create A Team Member" wizard needs on a fresh database.
 *
 * Roles are found by their built-in key, not their name (ADR-0101): a missing built-in is
 * created, and every existing role — built-in or custom, renamed, moved or removed — is left
 * exactly as it is, so re-running never duplicates a role or changes anyone's access.
 *
 * Production-guarded like every other seed here: loading reference data in a real
 * environment is a deliberate human action, not something a script decides.
 */
import 'dotenv/config';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '../generated/prisma/client';
import { LEAD_SYSTEM_FIELDS } from '../lead-forms/lead-system-fields';
import { seedBuiltInRoles } from '../roles/built-in-roles';
import { assertSeedTarget } from './database-target';

/** The one lead form the reference shows as a built-in option. */
const LEAD_FORMS = ['Custom Lead Form'];

async function main(): Promise<void> {
  if (process.env['NODE_ENV'] === 'production') {
    throw new Error(
      'The users-access seed must not run unattended in production.',
    );
  }

  const connectionString = process.env['DATABASE_URL_UNPOOLED'];
  if (!connectionString) throw new Error('DATABASE_URL_UNPOOLED is not set.');
  // Reference data a fresh environment needs: a remote target needs SEED_ALLOW_REMOTE_DATABASE.
  assertSeedTarget('seed-users-access', connectionString, {
    overridable: true,
  });

  const prisma = new PrismaClient({
    adapter: new PrismaPg({ connectionString }),
  });

  try {
    const builtIns = await seedBuiltInRoles(prisma);
    if (builtIns.skipped.length > 0) {
      console.warn(
        `[users-access] built-in role(s) ${builtIns.skipped.join(', ')} not created: another ` +
          'role already has the name. That role was left as it is; review it on the Roles & ' +
          'Permissions screen.',
      );
    }

    for (const name of LEAD_FORMS) {
      await prisma.leadForm.upsert({
        where: { name },
        create: {
          name,
          module: 'LEAD',
          isActive: true,
          isDefault: true,
          createdByName: 'ADMIN',
        },
        update: {
          deletedAt: null,
          isActive: true,
          isDefault: true,
          createdByName: 'ADMIN',
        },
      });
    }

    /*
     * The built-in form's field list (ADR-0072): every Lead field, visible, in the order
     * the shipped drawer renders them. Seeded rather than left empty so the default form
     * *is* the form the application already shows — configuring it starts from parity,
     * not from a blank slate. Re-running replaces the list, so an edited form is restored
     * to the built-in arrangement, which is what re-seeding a built-in means here.
     */
    const builtIn = await prisma.leadForm.findUnique({
      where: { name: LEAD_FORMS[0] },
      select: { id: true },
    });
    if (builtIn) {
      await prisma.leadFormField.deleteMany({ where: { formId: builtIn.id } });
      await prisma.leadFormField.createMany({
        data: LEAD_SYSTEM_FIELDS.map((field, index) => ({
          formId: builtIn.id,
          fieldKey: field.key,
          position: index + 1,
          isVisible: true,
        })),
      });
    }

    const roles = await prisma.role.count({ where: { deletedAt: null } });
    const forms = await prisma.leadForm.count({ where: { deletedAt: null } });
    console.log(
      `[users-access] built-in roles: ${builtIns.created.length} created, ` +
        `${builtIns.kept.length} already present; ${LEAD_FORMS.length} lead form(s) ` +
        `upserted; ${roles} role(s), ${forms} form(s) now live.`,
    );
  } finally {
    await prisma.$disconnect();
  }
}

main().catch((error: unknown) => {
  console.error(error);
  process.exit(1);
});
