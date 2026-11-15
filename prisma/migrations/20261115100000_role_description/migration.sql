-- Role description (custom-role management, owner decision 2026-11-15).
--
-- Additive only: one nullable column, empty on every existing role. A description describes a role;
-- nothing reads it to decide access, so no account's access changes.
--
-- Rollback: code before this change never reads the column. Dropping it deletes any descriptions
-- Admins have written and needs approval.

-- AlterTable
ALTER TABLE "roles" ADD COLUMN     "description" VARCHAR(500);
