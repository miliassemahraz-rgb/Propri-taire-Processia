import { Module } from '@nestjs/common';
import { AiModule } from '../ai/ai.module.js';
import { AuthModule } from '../auth/auth.module.js';
import { ModelModule } from '../model/model.module.js';
import { AppDesignService } from './app-design.service.js';
import { AppDialogueService } from './app-dialogue.service.js';
import { AppModelService } from './app-model.service.js';
import { ApplicationController } from './application.controller.js';

/**
 * Modèle de l'application (incrément 2) : persistance versionnée (WP-28), proposition par l'IA,
 * décisions, dialogue et historique (WP-29, routes sous `missions/:id/application`).
 */
@Module({
  imports: [AuthModule, AiModule, ModelModule],
  controllers: [ApplicationController],
  providers: [AppModelService, AppDesignService, AppDialogueService],
  exports: [AppModelService, AppDesignService, AppDialogueService],
})
export class ApplicationModule {}
