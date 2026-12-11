import { Module } from '@nestjs/common';
import { AiModule } from '../ai/ai.module.js';
import { ApplicationModule } from '../application/application.module.js';
import { AuthModule } from '../auth/auth.module.js';
import { StorageModule } from '../storage/storage.module.js';
import { GenerationController } from './generation.controller.js';
import { GenerationService } from './generation.service.js';

/** Génération du code de l'application : plan, écriture, contrôles, correction, budget (WP-33). */
@Module({
  imports: [AuthModule, AiModule, ApplicationModule, StorageModule],
  controllers: [GenerationController],
  providers: [GenerationService],
  exports: [GenerationService],
})
export class GenerationModule {}
