-- The client's MIS role (B2A / ADR-0102, "CRM Users and Permissions" role 8).
--
-- A migration of its own because PostgreSQL cannot use a new enum value in the transaction that
-- adds it; the next migration creates the MIS built-in role.
--
-- Additive, and irreversible in place: PostgreSQL cannot drop an enum value, so removing MIS later
-- means recreating the type. Nobody holds MIS, and until its permissions are approved (B2B) it
-- reaches no route.

-- AlterEnum
ALTER TYPE "UserRole" ADD VALUE 'MIS';
