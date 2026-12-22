import { Module } from '@nestjs/common';
import { ApplicationModule } from '../application/application.module.js';
import { AuthModule } from '../auth/auth.module.js';
import { GenerationModule } from '../generation/generation.module.js';
import { StorageModule } from '../storage/storage.module.js';
import { AppVersionsController } from './app-versions.controller.js';
import { AppVersionsService } from './app-versions.service.js';

/** Versions de l'application : correspondance d'états, plan de migration, script testé (WP-39). */
@Module({
  imports: [AuthModule, ApplicationModule, GenerationModule, StorageModule],
  controllers: [AppVersionsController],
  providers: [AppVersionsService],
  exports: [AppVersionsService],
})
export class AppVersionsModule {}
