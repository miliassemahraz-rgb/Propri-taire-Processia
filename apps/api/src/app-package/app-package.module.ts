import { Module } from '@nestjs/common';
import { AiModule } from '../ai/ai.module.js';
import { ApplicationModule } from '../application/application.module.js';
import { AuthModule } from '../auth/auth.module.js';
import { GenerationModule } from '../generation/generation.module.js';
import { StorageModule } from '../storage/storage.module.js';
import { AppPackageController } from './app-package.controller.js';
import { AppPackageService } from './app-package.service.js';

/** Paquet signé de l'application générée : construction, signature, téléchargement (WP-38). */
@Module({
  imports: [AuthModule, AiModule, ApplicationModule, GenerationModule, StorageModule],
  controllers: [AppPackageController],
  providers: [AppPackageService],
  exports: [AppPackageService],
})
export class AppPackageModule {}
