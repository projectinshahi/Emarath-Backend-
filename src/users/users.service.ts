import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import bcrypt from 'bcryptjs';
import { Prisma, UserRole } from '../generated/prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { CurrentUserService } from '../auth/current-user';
import { RefreshTokenService } from '../auth/refresh-token.service';
import { StorageService } from '../storage/storage.service';
import { extensionOf } from '../storage/storage-policy';
import {
  type AuditActor,
  recordAfterEffect,
  recordAuditEvents,
  userActor,
} from '../audit/audit-events';
import { roleHold, type RoleHoldReason } from './role-assignment';
import {
  isLastActiveAdmin,
  LAST_ADMIN_MESSAGE,
  lockAdminChanges,
} from './last-admin';
import {
  lockUser,
  readUserAuditState,
  userChangeEvents,
  userEvent,
} from './user-audit';
import {
  assertTeamMemberRole,
  findTeamLabel,
  lockTeams,
  normalizeTeamName,
} from './team-label';
import {
  CreateUserDto,
  ListUsersQueryDto,
  PERMISSION_CATALOG,
  PermissionEntryDto,
  PermissionEntryResponse,
  UpdateUserDto,
  UserDetailResponse,
  UserResponse,
} from './dto/user.dto';

/** Matches the work factor the rest of auth uses (auth.service.ts). */
const BCRYPT_ROUNDS = 10;

/** The reference's profile-picture rule: PNG/JPG up to 5MB. */
export const AVATAR_MAX_BYTES = 5 * 1024 * 1024;
const AVATAR_EXTENSIONS = new Set(['png', 'jpg', 'jpeg']);

/** A named role as the member wizard and the pipeline wizard list it. */
export interface RoleOption {
  id: string;
  name: string;
  baseRole: UserRole;
  /** False while the role may not be given to an account (RA-1); the role itself is unchanged. */
  assignable: boolean;
  holdReason: RoleHoldReason | null;
}

/**
 * Columns the roster returns. `passwordHash` is not listed, so no response built from
 * this select can leak it — the guarantee is structural rather than a strip-after-read.
 */
const USER_SELECT = {
  id: true,
  name: true,
  firstName: true,
  lastName: true,
  email: true,
  username: true,
  role: true,
  roleId: true,
  orgRole: { select: { name: true } },
  /// The reporting line, so a consumer can build the org tree from one page rather than
  /// a detail call per member (the pipeline wizard's "Reassign Expired Leads To").
  reportingToId: true,
  jobTitle: true,
  phone: true,
  team: true,
  isActive: true,
  colorCode: true,
  avatarKey: true,
  lastLoginAt: true,
  lastSeenAt: true,
  createdAt: true,
} satisfies Prisma.UserSelect;

const USER_DETAIL_SELECT = {
  ...USER_SELECT,
  reportingTo: { select: { name: true } },
  leadFormId: true,
  pipelines: true,
  appAccess: true,
  includeInReporting: true,
  autoFollowUpPrompt: true,
  whatsappInboxAccess: true,
  monthlyGoalAmount: true,
  modulePermissions: {
    select: { module: true, canView: true, canAdd: true, canEdit: true },
  },
} satisfies Prisma.UserSelect;

type UserRow = Prisma.UserGetPayload<{ select: typeof USER_SELECT }>;
type UserDetailRow = Prisma.UserGetPayload<{
  select: typeof USER_DETAIL_SELECT;
}>;

/**
 * Team member administration (Settings → Users & Access → Team Members, ADR-0055).
 *
 * One `User` model, not a parallel record — the roster is the accounts that log in.
 * The wizard's named role (Role table) resolves onto the `UserRole` enum through
 * `Role.baseRole`, and the enum stays the JWT claim and the guard/scoping input, so
 * authorization is untouched by anything here.
 *
 * Soft delete has no automatic filter yet (CLAUDE.md §11), so every query names
 * `deletedAt: null`.
 */
@Injectable()
export class UsersService {
  private readonly logger = new Logger(UsersService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly refreshTokens: RefreshTokenService,
    private readonly currentUser: CurrentUserService,
    private readonly storage: StorageService,
  ) {}

  /** One page of the roster plus the total, so the pager can size itself. */
  async list(
    query: ListUsersQueryDto,
  ): Promise<{ rows: UserResponse[]; total: number }> {
    const where: Prisma.UserWhereInput = { deletedAt: null };

    if (query.role) where.role = query.role;

    const search = query.search?.trim();
    if (search) {
      const contains = { contains: search, mode: 'insensitive' } as const;
      where.OR = [
        { name: contains },
        { email: contains },
        { username: contains },
        { jobTitle: contains },
        { phone: contains },
      ];
    }

    const [rows, total] = await Promise.all([
      this.prisma.user.findMany({
        where,
        select: USER_SELECT,
        orderBy: { [query.sort]: query.direction },
        skip: (query.page - 1) * query.size,
        take: query.size,
      }),
      this.prisma.user.count({ where }),
    ]);

    return {
      rows: await Promise.all(rows.map((r) => this.toResponse(r))),
      total,
    };
  }

  /**
   * The wizard's Role dropdown: the live named roles, built-ins first-seeded order. A held role
   * (RA-1) is still listed, marked, because the pipeline wizard grants access from this list.
   */
  async roles(): Promise<RoleOption[]> {
    const rows = await this.prisma.role.findMany({
      where: { deletedAt: null },
      select: { id: true, name: true, baseRole: true, systemKey: true },
      orderBy: { createdAt: 'asc' },
    });
    return rows.map(({ systemKey, ...row }) => {
      const holdReason = roleHold({ baseRole: row.baseRole, systemKey });
      return { ...row, assignable: holdReason === null, holdReason };
    });
  }

  /** The wizard's "Assign Lead Form" options. */
  leadForms(): Promise<{ id: string; name: string }[]> {
    return this.prisma.leadForm.findMany({
      where: { deletedAt: null },
      select: { id: true, name: true },
      orderBy: { createdAt: 'asc' },
    });
  }

  /** The permission matrix's shape: modules, labels and which cells are applicable. */
  permissionCatalog(): typeof PERMISSION_CATALOG {
    return PERMISSION_CATALOG;
  }

  /** The full wizard configuration for the edit drawer. */
  async detail(id: string): Promise<UserDetailResponse> {
    const row = await this.prisma.user.findFirst({
      where: { id, deletedAt: null },
      select: USER_DETAIL_SELECT,
    });
    if (!row) throw new NotFoundException('Team member not found.');
    return this.toDetailResponse(row);
  }

  async create(dto: CreateUserDto): Promise<UserDetailResponse> {
    // Derived rather than required: the reference's create form has no username field,
    // and the model needs a second unique credential (AUTH-01.1 AC5).
    const username = dto.username?.trim() || dto.email.split('@')[0];
    const name = `${dto.firstName} ${dto.lastName}`.trim();

    await this.assertCredentialsFree(dto.email, username);
    const actor = userActor(await this.currentUser.resolve());
    const baseRole = await this.resolveAssignableRole(
      dto.roleId,
      actor,
      'users.create',
      null,
    );
    await this.validateConfig(dto, null);

    const row = await this.prisma.$transaction(async (tx) => {
      let team: string | null = null;
      if (dto.team) {
        await lockTeams(tx);
        team = await this.teamFor(tx, dto.team, baseRole, name, null);
      }
      const created = await tx.user.create({
        data: {
          name,
          firstName: dto.firstName,
          lastName: dto.lastName,
          email: dto.email,
          username,
          passwordHash: await bcrypt.hash(dto.password, BCRYPT_ROUNDS),
          role: baseRole,
          roleId: dto.roleId,
          jobTitle: dto.jobTitle ?? null,
          phone: dto.phone,
          team,
          isActive: dto.isActive ?? true,
          reportingToId: dto.reportingToId ?? null,
          leadFormId: dto.leadFormId ?? null,
          pipelines: dto.pipelines ?? [],
          appAccess: dto.appAccess ?? false,
          includeInReporting: dto.includeInReporting ?? false,
          autoFollowUpPrompt: dto.autoFollowUpPrompt ?? false,
          whatsappInboxAccess: dto.whatsappInboxAccess ?? null,
          colorCode: dto.colorCode ?? null,
          monthlyGoalAmount: dto.monthlyGoalAmount ?? null,
        },
        select: { id: true },
      });
      await this.assertRoleUnchanged(tx, dto.roleId, baseRole);

      await this.writePermissions(tx, created.id, dto.permissions);
      await recordAuditEvents(tx, [
        userEvent(created.id, 'CREATED', actor, 'users.create', {
          after: await readUserAuditState(tx, created.id),
        }),
      ]);

      return tx.user.findUniqueOrThrow({
        where: { id: created.id },
        select: USER_DETAIL_SELECT,
      });
    });

    return this.toDetailResponse(row);
  }

  async update(id: string, dto: UpdateUserDto): Promise<UserDetailResponse> {
    const existing = await this.findLive(id);
    const { id: actorId } = await this.currentUser.resolve();

    // Locking yourself out is not recoverable from this screen, so it is refused here
    // rather than left to be discovered at the next login.
    if (id === actorId && dto.isActive === false) {
      throw new BadRequestException('You cannot deactivate your own account.');
    }
    if (dto.deactivationReason !== undefined && dto.isActive !== false) {
      throw new BadRequestException(
        'A deactivation reason is given only when deactivating.',
      );
    }
    if (
      id === actorId &&
      dto.roleId !== undefined &&
      dto.roleId !== existing.roleId
    ) {
      throw new BadRequestException('You cannot change your own role.');
    }

    if (dto.email && dto.email !== existing.email) {
      await this.assertCredentialsFree(dto.email, null, id);
    }

    // The internal role follows the named role only when the edit picks another one (ADR-0101):
    // the wizard re-sends the current role on every save, and re-reading it would silently move
    // a member whose role was re-pointed before roles with members were frozen. For the same
    // reason only a change of role meets the hold (RA-1): a member keeps a role they already hold.
    const baseRole =
      dto.roleId !== undefined && dto.roleId !== existing.roleId
        ? await this.resolveAssignableRole(
            dto.roleId,
            userActor({ id: actorId }),
            'users.update',
            id,
          )
        : undefined;
    await this.validateConfig(dto, id);

    // `name` stays the canonical display value, recomposed from whichever halves the
    // edit supplied plus the stored ones it did not.
    const firstName = dto.firstName ?? existing.firstName;
    const lastName = dto.lastName ?? existing.lastName;
    const name =
      dto.firstName !== undefined || dto.lastName !== undefined
        ? `${firstName ?? ''} ${lastName ?? ''}`.trim() || existing.name
        : undefined;

    // Deactivating, or moving to a role that is not Admin, can remove the last active Admin
    // (LA-1): such an edit takes the admin lock first and is decided under it.
    const removesAdmin =
      dto.isActive === false ||
      (baseRole !== undefined && baseRole !== UserRole.SUPERADMIN);

    const row = await this.prisma.$transaction(async (tx) => {
      // The admin lock comes first, then the team lock before the account's row lock, in the
      // order a team rename takes them, so these edits wait for each other instead of
      // deadlocking.
      if (removesAdmin) await lockAdminChanges(tx);
      if (dto.team) await lockTeams(tx);
      await lockUser(tx, id);
      if (removesAdmin && (await isLastActiveAdmin(tx, id))) return null;
      const before = await readUserAuditState(tx, id);
      const team = dto.team
        ? await this.teamFor(
            tx,
            dto.team,
            baseRole ?? existing.role,
            name ?? existing.name,
            existing.team,
          )
        : dto.team;

      await tx.user.update({
        where: { id },
        data: {
          name,
          firstName: dto.firstName,
          lastName: dto.lastName,
          email: dto.email,
          phone: dto.phone,
          role: baseRole,
          roleId: dto.roleId,
          jobTitle: dto.jobTitle,
          team,
          isActive: dto.isActive,
          reportingToId: dto.reportingToId,
          leadFormId: dto.leadFormId,
          pipelines: dto.pipelines,
          appAccess: dto.appAccess,
          includeInReporting: dto.includeInReporting,
          autoFollowUpPrompt: dto.autoFollowUpPrompt,
          whatsappInboxAccess: dto.whatsappInboxAccess,
          colorCode: dto.colorCode,
          monthlyGoalAmount: dto.monthlyGoalAmount,
        },
        select: { id: true },
      });
      if (dto.roleId !== undefined && baseRole !== undefined) {
        await this.assertRoleUnchanged(tx, dto.roleId, baseRole);
      }

      if (dto.permissions !== undefined) {
        await tx.userModulePermission.deleteMany({ where: { userId: id } });
        await this.writePermissions(tx, id, dto.permissions);
      }

      const events = userChangeEvents(
        id,
        before,
        await readUserAuditState(tx, id),
        userActor({ id: actorId }),
        'users.update',
      ).map((event) =>
        event.action === 'DEACTIVATED' && dto.deactivationReason
          ? { ...event, metadata: { reason: dto.deactivationReason } }
          : event,
      );
      if (events.length > 0) await recordAuditEvents(tx, events);

      return tx.user.findUniqueOrThrow({
        where: { id },
        select: USER_DETAIL_SELECT,
      });
    });
    if (row === null) {
      return this.refuseLastAdmin(
        id,
        'UPDATE_BLOCKED',
        actorId,
        'users.update',
        {
          ...(dto.isActive === false ? { isActive: false } : {}),
          ...(baseRole !== undefined ? { roleId: dto.roleId, baseRole } : {}),
        },
      );
    }

    // A deactivated account must not keep working on an existing session.
    if (dto.isActive === false) {
      await this.refreshTokens.revokeAllForUser(id);
    }

    return this.toDetailResponse(row);
  }

  /**
   * Stores the profile picture (PNG/JPG ≤ 5MB, the reference's rule) through the shared
   * storage port and replaces any previous one. Responses carry a signed URL only.
   */
  async setAvatar(
    id: string,
    file: Express.Multer.File | undefined,
  ): Promise<{ id: string; avatarUrl: string }> {
    if (!file) throw new BadRequestException('An image file is required.');

    const extension = extensionOf(file.originalname);
    if (!AVATAR_EXTENSIONS.has(extension)) {
      throw new BadRequestException(
        'Profile pictures must be PNG or JPG images.',
      );
    }
    if (file.size > AVATAR_MAX_BYTES) {
      throw new BadRequestException('Profile pictures must be 5MB or smaller.');
    }

    const existing = await this.findLive(id);
    const actor = userActor(await this.currentUser.resolve());

    const stored = await this.storage.put({
      body: file.buffer,
      originalFileName: file.originalname,
      contentType: file.mimetype,
      keyPrefix: 'avatars',
    });

    await this.prisma.$transaction([
      this.prisma.user.update({
        where: { id },
        data: { avatarKey: stored.key },
      }),
      recordAuditEvents(this.prisma, [
        userEvent(id, 'UPDATED', actor, 'users.avatar', {
          before: { avatarKey: existing.avatarKey },
          after: { avatarKey: stored.key },
        }),
      ]),
    ]);

    // Replaced, not orphaned — the old picture has no remaining reference.
    if (existing.avatarKey) {
      await this.storage.delete(existing.avatarKey);
    }

    const avatarUrl = await this.storage.getSignedDownloadUrl(stored.key, {
      inline: true,
    });
    return { id, avatarUrl };
  }

  /**
   * Soft-deletes a team member and kills their sessions, so removal takes effect at
   * once rather than whenever their access token happens to expire.
   */
  async remove(id: string): Promise<{ id: string }> {
    const { id: actorId } = await this.currentUser.resolve();
    if (id === actorId) {
      throw new BadRequestException('You cannot delete your own account.');
    }
    await this.findLive(id);

    // Conditional on still being live, so of two concurrent removals one deletes and records,
    // and the other is the same 404 as removing an account that is already gone. The last
    // active Admin is never removed (LA-1): the admin lock comes first, as in an update.
    const removed = await this.prisma.$transaction(async (tx) => {
      await lockAdminChanges(tx);
      await lockUser(tx, id);
      if (await isLastActiveAdmin(tx, id)) return false;
      const before = await readUserAuditState(tx, id);
      const deleted = await tx.user.updateMany({
        where: { id, deletedAt: null },
        data: { deletedAt: new Date() },
      });
      if (deleted.count !== 1) {
        throw new NotFoundException('Team member not found.');
      }
      await recordAuditEvents(tx, [
        userEvent(id, 'DELETED', userActor({ id: actorId }), 'users.delete', {
          before,
        }),
      ]);
      return true;
    });
    if (!removed) {
      return this.refuseLastAdmin(
        id,
        'DELETE_BLOCKED',
        actorId,
        'users.delete',
      );
    }
    await this.refreshTokens.revokeAllForUser(id);

    return { id };
  }

  /**
   * Sets another user's password (the roster's Change Password action). Every session
   * of that account is revoked, matching `resetPassword`: a password change the user
   * did not perform must not leave a live session behind.
   */
  async setPassword(id: string, password: string): Promise<{ id: string }> {
    await this.findLive(id);
    const actor = userActor(await this.currentUser.resolve());

    await this.prisma.$transaction([
      this.prisma.user.update({
        where: { id },
        data: { passwordHash: await bcrypt.hash(password, BCRYPT_ROUNDS) },
      }),
      recordAuditEvents(this.prisma, [
        userEvent(id, 'PASSWORD_CHANGED', actor, 'users.password'),
      ]),
    ]);
    await this.refreshTokens.revokeAllForUser(id);

    return { id };
  }

  private async findLive(id: string) {
    const user = await this.prisma.user.findFirst({
      where: { id, deletedAt: null },
      select: {
        id: true,
        role: true,
        roleId: true,
        email: true,
        name: true,
        firstName: true,
        lastName: true,
        avatarKey: true,
        team: true,
      },
    });
    if (!user) throw new NotFoundException('Team member not found.');
    return user;
  }

  /**
   * The team label a form value means (Teams v1): the stored spelling when it names a live team in
   * any case, otherwise the value as a new team. Only sales users join a team; a member keeping
   * the label they already carry is not re-checked, so an older account stays editable. The
   * caller holds `lockTeams`.
   */
  private async teamFor(
    tx: Prisma.TransactionClient,
    value: string,
    role: UserRole,
    name: string,
    current: string | null,
  ): Promise<string> {
    const normalized = normalizeTeamName(value);
    const team = (await findTeamLabel(tx, normalized)) ?? normalized;
    if (team !== current) assertTeamMemberRole(role, name);
    return team;
  }

  /**
   * Refuses (409) a change that would leave no active Admin (LA-1), recording it on the account
   * after the fact like a refused role edit (ADR-0101): nothing changed, and an audit outage never
   * turns the refusal into another answer. `requested` holds codes and ids only.
   */
  private async refuseLastAdmin(
    id: string,
    action: 'UPDATE_BLOCKED' | 'DELETE_BLOCKED',
    actorId: string,
    source: string,
    requested?: Prisma.InputJsonObject,
  ): Promise<never> {
    await recordAfterEffect(this.prisma, this.logger, {
      ...userEvent(id, action, userActor({ id: actorId }), source),
      metadata: { reason: 'LAST_ADMIN', ...(requested ? { requested } : {}) },
    });
    throw new ConflictException(LAST_ADMIN_MESSAGE);
  }

  /**
   * A named role must exist and be live; its baseRole is what authorization stores. A held role
   * (RA-1) is refused, and the attempt is recorded on the role after the fact, like a refused role
   * edit (ADR-0101): nothing changed, and an audit outage never turns the refusal into another
   * answer. The event carries codes and ids only, never what the form held about the person.
   */
  private async resolveAssignableRole(
    roleId: string,
    actor: AuditActor,
    source: string,
    userId: string | null,
  ): Promise<UserRole> {
    const role = await this.prisma.role.findFirst({
      where: { id: roleId, deletedAt: null },
      select: { baseRole: true, systemKey: true },
    });
    if (!role) throw new BadRequestException('That role does not exist.');
    const hold = roleHold(role);
    if (hold) {
      await recordAfterEffect(this.prisma, this.logger, {
        entityType: 'ROLE',
        entityId: roleId,
        leadId: null,
        action: 'ASSIGN_BLOCKED',
        actor,
        source,
        metadata: { reason: 'ROLE_HELD', hold, ...(userId ? { userId } : {}) },
      });
      throw new BadRequestException('This role cannot be assigned yet.');
    }
    return role.baseRole;
  }

  /**
   * Re-reads the assigned role after the account's write, inside the same transaction
   * (ADR-0101). The write's foreign-key check waits on a Roles & Permissions edit that holds the
   * role's row lock, so if that edit re-pointed the role (allowed only while nobody held it), this
   * read sees it and the assignment is refused rather than stored with the old base role.
   */
  private async assertRoleUnchanged(
    tx: Prisma.TransactionClient,
    roleId: string,
    baseRole: UserRole,
  ): Promise<void> {
    const role = await tx.role.findFirst({
      where: { id: roleId, baseRole, deletedAt: null },
      select: { id: true },
    });
    if (!role) {
      throw new ConflictException(
        'That role was changed while this was being saved. Reload and try again.',
      );
    }
  }

  /**
   * Cross-field checks the DTO cannot do alone: referenced rows must exist and be
   * live, pipeline values must come from the lookup, a member cannot report to
   * themselves, and no permission row may set a flag its module's catalogue marks
   * inapplicable — the server-side half of the matrix's disabled cells.
   */
  private async validateConfig(
    dto: {
      reportingToId?: string | null;
      leadFormId?: string | null;
      pipelines?: string[];
      permissions?: PermissionEntryDto[];
    },
    selfId: string | null,
  ): Promise<void> {
    if (dto.reportingToId) {
      if (selfId && dto.reportingToId === selfId) {
        throw new BadRequestException(
          'A team member cannot report to themselves.',
        );
      }
      const manager = await this.prisma.user.findFirst({
        where: { id: dto.reportingToId, deletedAt: null },
        select: { id: true },
      });
      if (!manager) {
        throw new BadRequestException('That reporting-to user does not exist.');
      }
    }

    if (dto.leadFormId) {
      const form = await this.prisma.leadForm.findFirst({
        where: { id: dto.leadFormId, deletedAt: null },
        select: { id: true },
      });
      if (!form) {
        throw new BadRequestException('That lead form does not exist.');
      }
    }

    // Pipelines are a managed catalogue now (ADR-0059), so the grants are checked against
    // the table the Settings screen writes rather than a static list that could drift.
    const wantedPipelines = dto.pipelines ?? [];
    if (wantedPipelines.length > 0) {
      const known = await this.prisma.pipeline.findMany({
        where: { name: { in: wantedPipelines } },
        select: { name: true },
      });
      const names = new Set(known.map((row) => row.name));
      for (const pipeline of wantedPipelines) {
        if (!names.has(pipeline)) {
          throw new BadRequestException(
            `"${pipeline}" is not a known pipeline.`,
          );
        }
      }
    }

    for (const entry of dto.permissions ?? []) {
      const catalog = PERMISSION_CATALOG.find(
        (row) => row.module === entry.module,
      );
      if (!catalog) {
        throw new BadRequestException(
          `"${entry.module}" is not a known module.`,
        );
      }
      if (
        (entry.canView && !catalog.view) ||
        (entry.canAdd && !catalog.add) ||
        (entry.canEdit && !catalog.edit)
      ) {
        throw new BadRequestException(
          `${catalog.label} does not support that permission.`,
        );
      }
    }
  }

  /** Persists the matrix rows that carry at least one flag; empty rows are not stored. */
  private async writePermissions(
    tx: Prisma.TransactionClient,
    userId: string,
    permissions: PermissionEntryDto[] | undefined,
  ): Promise<void> {
    const rows = (permissions ?? [])
      .filter((entry) => entry.canView || entry.canAdd || entry.canEdit)
      .map((entry) => ({
        userId,
        module: entry.module,
        canView: entry.canView ?? false,
        canAdd: entry.canAdd ?? false,
        canEdit: entry.canEdit ?? false,
      }));
    if (rows.length > 0) {
      await tx.userModulePermission.createMany({ data: rows });
    }
  }

  /**
   * Rejects a duplicate email or username before the write (AUTH-01.1 AC5).
   *
   * **Soft-deleted accounts are included deliberately.** `email` and `username` are
   * UNIQUE indexes on the table, and a soft delete only sets `deletedAt` — the row
   * keeps its credentials. Filtering them out here would report the address as free
   * and then hand Prisma a P2002 the caller sees as a 500.
   */
  private async assertCredentialsFree(
    email: string,
    username: string | null,
    exceptId?: string,
  ): Promise<void> {
    const clash = await this.prisma.user.findFirst({
      where: {
        ...(exceptId ? { NOT: { id: exceptId } } : {}),
        OR: [{ email }, ...(username ? [{ username }] : [])],
      },
      select: { email: true, username: true, deletedAt: true },
    });
    if (!clash) return;

    const field = clash.email === email ? 'email address' : 'username';
    throw new ConflictException(
      clash.deletedAt
        ? `That ${field} belonged to a removed team member and cannot be reused.`
        : `That ${field} is already in use.`,
    );
  }

  private async toResponse(row: UserRow): Promise<UserResponse> {
    const { orgRole, avatarKey, ...rest } = row;
    return {
      ...rest,
      roleName: orgRole?.name ?? null,
      avatarUrl:
        avatarKey && this.storage.enabled
          ? await this.storage.getSignedDownloadUrl(avatarKey, { inline: true })
          : null,
      lastLoginAt: row.lastLoginAt?.toISOString() ?? null,
      lastSeenAt: row.lastSeenAt?.toISOString() ?? null,
      createdAt: row.createdAt.toISOString(),
    };
  }

  private async toDetailResponse(
    row: UserDetailRow,
  ): Promise<UserDetailResponse> {
    const {
      reportingTo,
      modulePermissions,
      monthlyGoalAmount,
      whatsappInboxAccess,
      ...core
    } = row;
    const base = await this.toResponse(core);
    return {
      ...base,
      reportingToId: row.reportingToId,
      reportingToName: reportingTo?.name ?? null,
      leadFormId: row.leadFormId,
      pipelines: row.pipelines,
      appAccess: row.appAccess,
      includeInReporting: row.includeInReporting,
      autoFollowUpPrompt: row.autoFollowUpPrompt,
      whatsappInboxAccess:
        (whatsappInboxAccess as UserDetailResponse['whatsappInboxAccess']) ??
        null,
      monthlyGoalAmount: monthlyGoalAmount?.toString() ?? null,
      // A stored row for a module that has left the catalogue would round-trip through
      // the wizard and fail the DTO's @IsIn on the next save. The migration that drops a
      // module deletes its rows, but the code can deploy before that migration runs.
      permissions: modulePermissions
        .filter((entry) =>
          PERMISSION_CATALOG.some((row) => row.module === entry.module),
        )
        .map((entry): PermissionEntryResponse => ({
          module: entry.module as PermissionEntryResponse['module'],
          canView: entry.canView,
          canAdd: entry.canAdd,
          canEdit: entry.canEdit,
        })),
    };
  }
}
