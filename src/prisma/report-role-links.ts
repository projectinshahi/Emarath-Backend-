/**
 * N1 dry run (ADR-0101): which accounts have no named role, what pointing them at their built-in
 * role would open, and which accounts hold an internal role their named role no longer grants.
 *
 * Read only, enforced by PostgreSQL: everything runs in a READ ONLY transaction, which refuses
 * any write. It changes no data and fills in nothing; a fill-in is a separate, approved change.
 * Run it after the `role_system_key` migration. A remote database needs SEED_ALLOW_REMOTE_DATABASE
 * for the one run, like the reference seeds, so it is never pointed at a shared database by
 * accident. The output names people (name, email): keep it out of tickets and chat logs.
 */
import 'dotenv/config';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '../generated/prisma/client';
import { buildRoleLinkReport } from '../roles/role-link-report';
import { assertSeedTarget } from './database-target';

async function main(): Promise<void> {
  const connectionString = process.env['DATABASE_URL_UNPOOLED'];
  if (!connectionString) throw new Error('DATABASE_URL_UNPOOLED is not set.');
  assertSeedTarget('report-role-links', connectionString, {
    overridable: true,
  });

  const prisma = new PrismaClient({
    adapter: new PrismaPg({ connectionString }),
  });

  try {
    const report = await prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SET TRANSACTION READ ONLY`;
      return buildRoleLinkReport(tx);
    });
    const widening = report.missingLinks.filter(
      (row) => row.wouldOpen.length > 0,
    );
    console.log(
      JSON.stringify(
        {
          summary: {
            accountsWithoutRole: report.missingLinks.length,
            accountsAccessWouldWiden: widening.length,
            accountsRoleMismatch: report.mismatches.length,
            builtInKeysMissing: report.builtInKeysMissing,
          },
          ...report,
        },
        null,
        2,
      ),
    );
  } finally {
    await prisma.$disconnect();
  }
}

main().catch((error: unknown) => {
  console.error(error);
  process.exit(1);
});
