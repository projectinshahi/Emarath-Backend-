-- Built-in role identity (ADR-0101, client "CRM Users and Permissions", Phase B1).
--
-- Additive only: one nullable column and its unique index on `roles`. No user, no role id, no
-- base role, name, parent or position changes, and no row is deleted. Removing the column later is
-- a plain DROP COLUMN; nothing else depends on it.
--
-- The nine built-in roles get their key here, so a database that never runs the seeds (production)
-- protects them too. The key is the internal role the built-in stands for. A row is marked only
-- when it is unambiguously that built-in:
--   1. it still has its seeded name AND its seeded base role; otherwise
--   2. it was created by the seed (no author: every role made on the Roles & Permissions screen
--      records one) with that base role, and it is the only such unmarked row - a built-in an
--      admin renamed before this migration.
-- A built-in whose base role was changed before this migration matches neither and stays a custom
-- role. The seed then leaves it alone and reports it instead of creating a duplicate.

-- AlterTable
ALTER TABLE "roles" ADD COLUMN "system_key" VARCHAR(40);

-- CreateIndex
CREATE UNIQUE INDEX "roles_system_key_key" ON "roles"("system_key");

-- Backfill, rule 1: seeded name and seeded base role.
UPDATE "roles" AS r
SET "system_key" = b.key
FROM (VALUES
  ('Account Holder', 'SUPERADMIN'),
  ('Sales Manager', 'SALES_MANAGER'),
  ('Sales Agent', 'SALES_AGENT'),
  ('Customer Service', 'CUSTOMER_SERVICE_AGENT'),
  ('Marketing Analyst', 'MARKETING_ANALYST'),
  ('Logistics Manager', 'LOGISTICS_MANAGER'),
  ('Logistics Executive', 'LOGISTICS_EXECUTIVE'),
  ('Accounts Executive', 'ACCOUNTS_EXECUTIVE'),
  ('QC', 'QC')
) AS b(name, key)
WHERE r."name" = b.name
  AND r."base_role"::text = b.key
  AND r."system_key" IS NULL;

-- Backfill, rule 2: the single author-less row of that base role, for a key rule 1 did not place.
UPDATE "roles" AS r
SET "system_key" = r."base_role"::text
WHERE r."system_key" IS NULL
  AND r."created_by_id" IS NULL
  AND r."base_role"::text IN (
    'SUPERADMIN', 'SALES_MANAGER', 'SALES_AGENT', 'CUSTOMER_SERVICE_AGENT', 'MARKETING_ANALYST',
    'LOGISTICS_MANAGER', 'LOGISTICS_EXECUTIVE', 'ACCOUNTS_EXECUTIVE', 'QC'
  )
  AND NOT EXISTS (
    SELECT 1 FROM "roles" AS k WHERE k."system_key" = r."base_role"::text
  )
  AND (
    SELECT count(*) FROM "roles" AS o
    WHERE o."system_key" IS NULL
      AND o."created_by_id" IS NULL
      AND o."base_role" = r."base_role"
  ) = 1;
