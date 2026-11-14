-- Per-user restrictions (UPR-1, client Q23b: restrictions only, never more than the role).
--
-- Additive only: one new, empty table, its unique index and its key to users. No user, role,
-- role_permissions, user_module_permissions or other row changes; nothing is copied in, so no
-- account's access changes. The Workpex user_module_permissions rows are a different catalogue of
-- grants and are never read as restrictions. Nothing reads this table to decide access until the
-- resolver change is separately approved.
--
-- Rollback: code before UPR-1 never reads this table. While it is empty, dropping it loses
-- nothing; once Admins have saved restrictions, dropping it deletes them and needs approval.

-- CreateTable
CREATE TABLE "user_permission_restrictions" (
    "id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "module" VARCHAR(40) NOT NULL,
    "deny_view" BOOLEAN NOT NULL DEFAULT false,
    "deny_create" BOOLEAN NOT NULL DEFAULT false,
    "deny_edit" BOOLEAN NOT NULL DEFAULT false,
    "deny_delete" BOOLEAN NOT NULL DEFAULT false,
    "deny_approve" BOOLEAN NOT NULL DEFAULT false,
    "deny_export" BOOLEAN NOT NULL DEFAULT false,
    "max_scope" VARCHAR(16),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "user_permission_restrictions_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "user_permission_restrictions_user_id_module_key" ON "user_permission_restrictions"("user_id", "module");

-- AddForeignKey
ALTER TABLE "user_permission_restrictions" ADD CONSTRAINT "user_permission_restrictions_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

