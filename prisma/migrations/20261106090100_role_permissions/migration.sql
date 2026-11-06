-- Role-level permissions (B2A / ADR-0102, client "CRM Users and Permissions").
--
-- Additive only: one new table, its unique index, its key to roles, the MIS built-in role and the
-- grants that reproduce today's access. No user, existing role, role link, pipeline grant or
-- user_module_permissions row changes; nothing is deleted.
--
-- The grants: every live role gets its base role's entry from DEFAULT_ROLE_PERMISSIONS
-- (src/permissions/default-role-permissions.ts), exactly the module actions its members reach
-- today. route-permissions.integration.spec.ts fails if these VALUES and that table ever differ.
-- The scope column records how today's filters treat the role; no filter reads it yet.
--
-- The MIS built-in role is created holding nothing and assigned to no one, unless a role already
-- has its key or its name (then nothing is created, as the seed does).
--
-- Rollback: code before B2A never reads role_permissions; dropping the table is destructive and
-- needs approval. That code cannot read a role whose base role is MIS, so before running it again
-- the MIS role must be soft-deleted (see the B2A report).

-- CreateTable
CREATE TABLE "role_permissions" (
    "id" UUID NOT NULL,
    "role_id" UUID NOT NULL,
    "module" VARCHAR(40) NOT NULL,
    "can_view" BOOLEAN NOT NULL DEFAULT false,
    "can_create" BOOLEAN NOT NULL DEFAULT false,
    "can_edit" BOOLEAN NOT NULL DEFAULT false,
    "can_delete" BOOLEAN NOT NULL DEFAULT false,
    "can_approve" BOOLEAN NOT NULL DEFAULT false,
    "can_export" BOOLEAN NOT NULL DEFAULT false,
    "scope" VARCHAR(16) NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "role_permissions_pkey" PRIMARY KEY ("id"),
    -- The catalogue's modules and scopes (src/permissions/permission-catalogue.ts).
    CONSTRAINT "role_permissions_module_check" CHECK ("module" IN ('dashboard', 'leads', 'customers', 'orders', 'dispatch', 'qc', 'payments', 'reports', 'data-import-export', 'user-management', 'system-settings', 'audit-logs', 'documents')),
    CONSTRAINT "role_permissions_scope_check" CHECK ("scope" IN ('OWN', 'TEAM', 'ASSIGNED', 'ALL'))
);

-- CreateIndex
CREATE UNIQUE INDEX "role_permissions_role_id_module_key" ON "role_permissions"("role_id", "module");

-- AddForeignKey
ALTER TABLE "role_permissions" ADD CONSTRAINT "role_permissions_role_id_fkey" FOREIGN KEY ("role_id") REFERENCES "roles"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- The MIS built-in role (ADR-0101 key), holding nothing.
INSERT INTO "roles" ("id", "name", "base_role", "system_key", "updated_at")
SELECT gen_random_uuid(), 'MIS', 'MIS', 'MIS', CURRENT_TIMESTAMP
WHERE NOT EXISTS (SELECT 1 FROM "roles" WHERE "system_key" = 'MIS' OR "name" = 'MIS');

-- Today's access, per base role, for every live role.
INSERT INTO "role_permissions" ("id", "role_id", "module", "can_view", "can_create", "can_edit", "can_delete", "can_approve", "can_export", "scope", "updated_at")
SELECT gen_random_uuid(), r."id", d.module, d.can_view, d.can_create, d.can_edit, d.can_delete, d.can_approve, d.can_export, d.scope, CURRENT_TIMESTAMP
FROM "roles" AS r
JOIN (VALUES
  ('SUPERADMIN', 'dashboard', true, false, false, false, false, false, 'ALL'),
  ('SUPERADMIN', 'leads', true, true, true, true, false, true, 'ALL'),
  ('SUPERADMIN', 'orders', true, false, true, false, false, false, 'ALL'),
  ('SUPERADMIN', 'dispatch', true, true, true, false, false, false, 'ALL'),
  ('SUPERADMIN', 'qc', true, false, false, false, true, false, 'ALL'),
  ('SUPERADMIN', 'payments', true, false, true, false, false, false, 'ALL'),
  ('SUPERADMIN', 'reports', true, false, false, false, false, true, 'ALL'),
  ('SUPERADMIN', 'data-import-export', true, true, false, false, false, true, 'ALL'),
  ('SUPERADMIN', 'user-management', true, true, true, true, false, false, 'ALL'),
  ('SUPERADMIN', 'system-settings', true, true, true, true, false, false, 'ALL'),
  ('SUPERADMIN', 'audit-logs', true, false, false, false, false, false, 'ALL'),
  ('SUPERADMIN', 'documents', true, true, true, true, false, false, 'ALL'),
  ('SALES_MANAGER', 'dashboard', true, false, false, false, false, false, 'TEAM'),
  ('SALES_MANAGER', 'leads', true, true, true, false, false, true, 'TEAM'),
  ('SALES_MANAGER', 'orders', true, false, true, false, false, false, 'TEAM'),
  ('SALES_MANAGER', 'reports', true, false, false, false, false, true, 'TEAM'),
  ('SALES_MANAGER', 'data-import-export', true, true, false, false, false, false, 'TEAM'),
  ('SALES_MANAGER', 'system-settings', true, true, true, true, false, false, 'ALL'),
  ('SALES_MANAGER', 'documents', true, true, true, true, false, false, 'OWN'),
  ('SALES_AGENT', 'dashboard', true, false, false, false, false, false, 'OWN'),
  ('SALES_AGENT', 'leads', true, true, true, false, false, true, 'OWN'),
  ('SALES_AGENT', 'orders', true, false, true, false, false, false, 'OWN'),
  ('SALES_AGENT', 'reports', true, false, false, false, false, true, 'OWN'),
  ('SALES_AGENT', 'data-import-export', true, true, false, false, false, false, 'OWN'),
  ('SALES_AGENT', 'system-settings', true, true, false, false, false, false, 'ALL'),
  ('SALES_AGENT', 'documents', true, true, true, true, false, false, 'OWN'),
  ('CUSTOMER_SERVICE_AGENT', 'dashboard', true, false, false, false, false, false, 'ALL'),
  ('CUSTOMER_SERVICE_AGENT', 'leads', true, true, true, false, false, true, 'ALL'),
  ('CUSTOMER_SERVICE_AGENT', 'orders', true, false, false, false, false, false, 'ALL'),
  ('CUSTOMER_SERVICE_AGENT', 'reports', true, false, false, false, false, true, 'ALL'),
  ('CUSTOMER_SERVICE_AGENT', 'data-import-export', true, true, false, false, false, false, 'ALL'),
  ('CUSTOMER_SERVICE_AGENT', 'system-settings', true, true, false, false, false, false, 'ALL'),
  ('CUSTOMER_SERVICE_AGENT', 'documents', true, true, true, true, false, false, 'OWN'),
  ('MARKETING_ANALYST', 'dashboard', true, false, false, false, false, false, 'ALL'),
  ('MARKETING_ANALYST', 'leads', true, true, true, false, false, true, 'ALL'),
  ('MARKETING_ANALYST', 'orders', true, false, false, false, false, false, 'ALL'),
  ('MARKETING_ANALYST', 'reports', true, false, false, false, false, true, 'ALL'),
  ('MARKETING_ANALYST', 'data-import-export', true, true, false, false, false, false, 'ALL'),
  ('MARKETING_ANALYST', 'system-settings', true, true, false, false, false, false, 'ALL'),
  ('MARKETING_ANALYST', 'documents', true, true, true, true, false, false, 'OWN'),
  ('LOGISTICS_MANAGER', 'orders', true, false, true, false, false, false, 'ALL'),
  ('LOGISTICS_MANAGER', 'dispatch', true, true, true, false, false, false, 'ALL'),
  ('LOGISTICS_MANAGER', 'data-import-export', true, false, false, false, false, true, 'ALL'),
  ('LOGISTICS_MANAGER', 'documents', true, true, true, true, false, false, 'OWN'),
  ('LOGISTICS_EXECUTIVE', 'orders', true, false, false, false, false, false, 'ALL'),
  ('LOGISTICS_EXECUTIVE', 'dispatch', true, true, true, false, false, false, 'ALL'),
  ('LOGISTICS_EXECUTIVE', 'data-import-export', true, false, false, false, false, true, 'ALL'),
  ('LOGISTICS_EXECUTIVE', 'documents', true, true, true, true, false, false, 'OWN'),
  ('ACCOUNTS_EXECUTIVE', 'orders', true, false, false, false, false, false, 'ALL'),
  ('ACCOUNTS_EXECUTIVE', 'payments', true, false, true, false, false, false, 'ALL'),
  ('ACCOUNTS_EXECUTIVE', 'documents', true, true, true, true, false, false, 'OWN'),
  ('QC', 'orders', true, false, false, false, false, false, 'ALL'),
  ('QC', 'qc', true, false, false, false, true, false, 'ALL'),
  ('QC', 'documents', true, true, true, true, false, false, 'OWN')
) AS d(base_role, module, can_view, can_create, can_edit, can_delete, can_approve, can_export, scope)
  ON r."base_role"::text = d.base_role
WHERE r."deleted_at" IS NULL;
