import { Module } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import { AuditModule } from './audit/audit.module.js';
import { AuthModule } from './auth/auth.module.js';
import { CasesModule } from './cases/cases.module.js';
import { DbModule } from './db/db.module.js';
import { DelegationsModule } from './delegations/delegations.module.js';
import { DocumentsModule } from './documents/documents.module.js';
import { HealthController } from './health.controller.js';
import { NotificationsModule } from './notifications/notifications.module.js';
import { PolicyGuard } from './policy/policy.guard.js';
import { RetentionModule } from './retention/retention.module.js';
import { UsersModule } from './users/users.module.js';

/** Modules de l'API HTTP. Un nouveau module est ajouté ici ; ses routes déclarent leur politique. */
@Module({
  imports: [
    DbModule,
    AuditModule,
    AuthModule,
    NotificationsModule,
    CasesModule,
    DocumentsModule,
    UsersModule,
    RetentionModule,
    DelegationsModule,
  ],
  controllers: [HealthController],
  providers: [{ provide: APP_GUARD, useClass: PolicyGuard }],
})
export class AppModule {}
