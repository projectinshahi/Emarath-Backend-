import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import appConfig from './config/configuration';
import authConfig from './config/auth.config';
import mailConfig from './config/mail.config';
import storageConfig from './config/storage.config';
import tawseelConfig from './config/tawseel.config';
import doubletickConfig from './config/doubletick.config';
import { WhatsappModule } from './whatsapp/whatsapp.module';
import { AppController } from './app.controller';
import { AppService } from './app.service';
import { AccountsModule } from './accounts/accounts.module';
import { ActivitiesModule } from './activities/activities.module';
import { AuditModule } from './audit/audit.module';
import { AuthModule } from './auth/auth.module';
import { CallsModule } from './calls/calls.module';
import { DashboardModule } from './dashboard/dashboard.module';
import { DocumentsModule } from './documents/documents.module';
import { HealthModule } from './health/health.module';
import { IntegrationsModule } from './integrations/integrations.module';
import { LeadCustomFieldsModule } from './lead-custom-fields/lead-custom-fields.module';
import { LeadFormsModule } from './lead-forms/lead-forms.module';
import { LeadsModule } from './leads/leads.module';
import { LeadsBoardModule } from './leads/board/leads-board.module';
import { LeadsBulkModule } from './leads/bulk/leads-bulk.module';
import { LeadsExportModule } from './leads/export/leads-export.module';
import { LeadsImportModule } from './leads/import/leads-import.module';
import { LeadsRowActionsModule } from './leads/row-actions/leads-row-actions.module';
import { LeadsTagsModule } from './leads/tags/leads-tags.module';
import { LogisticsModule } from './logistics/logistics.module';
import { LookupsModule } from './lookups/lookups.module';
import { PrismaModule } from './prisma/prisma.module';
import { RolesModule } from './roles/roles.module';
import { ReportsModule } from './reports/reports.module';
import { StagesModule } from './stages/stages.module';
import { StorageModule } from './storage/storage.module';
import { UsersModule } from './users/users.module';
import { SavedFiltersModule } from './saved-filters/saved-filters.module';
import { CategoriesModule } from './categories/categories.module';
import { PipelinesModule } from './pipelines/pipelines.module';
import { LeadSourcesModule } from './lead-sources/lead-sources.module';
import { AssignmentRulesModule } from './assignment-rules/assignment-rules.module';
import { MessageTemplatesModule } from './message-templates/message-templates.module';
import { TagAccessModule } from './tag-access/tag-access.module';
import { TagsModule } from './tags/tags.module';
import { SettingsModule } from './settings/settings.module';
import { ViewPreferencesModule } from './view-preferences/view-preferences.module';

const nodeEnv = process.env.NODE_ENV ?? 'development';

@Module({
  imports: [
    ConfigModule.forRoot({
      isGlobal: true,
      cache: true,
      load: [
        appConfig,
        authConfig,
        mailConfig,
        storageConfig,
        tawseelConfig,
        doubletickConfig,
      ],
      // Environment is selected via NODE_ENV, without code changes.
      // Files are optional; on hosted platforms (Render/Vercel) values come
      // from real environment variables. Load order: most specific wins.
      envFilePath: [`.env.${nodeEnv}.local`, `.env.${nodeEnv}`, '.env'],
    }),
    PrismaModule,
    RolesModule,
    StorageModule,
    AccountsModule,
    ActivitiesModule,
    CategoriesModule,
    PipelinesModule,
    LeadSourcesModule,
    AssignmentRulesModule,
    MessageTemplatesModule,
    TagsModule,
    TagAccessModule,
    AuditModule,
    AuthModule,
    CallsModule,
    DashboardModule,
    DocumentsModule,
    HealthModule,
    IntegrationsModule,
    // The sibling /leads/* modules (static paths) must register BEFORE LeadsModule:
    // its GET /leads/:id is a single-segment catch-all that would otherwise shadow a
    // static route like /leads/export and 400 it on the ParseUUIDPipe. Keep LeadsModule
    // last among the /leads/* group.
    LeadsBoardModule,
    LeadsBulkModule,
    LeadsExportModule,
    LeadsImportModule,
    LeadsRowActionsModule,
    LeadsTagsModule,
    LogisticsModule,
    WhatsappModule,
    LeadsModule,
    // Top-level /api/lead-custom-fields — not under /leads/, so route order is moot.
    LeadCustomFieldsModule,
    LeadFormsModule,
    LookupsModule,
    ReportsModule,
    SavedFiltersModule,
    SettingsModule,
    StagesModule,
    UsersModule,
    ViewPreferencesModule,
  ],
  controllers: [AppController],
  providers: [AppService],
})
export class AppModule {}
