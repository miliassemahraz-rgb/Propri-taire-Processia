import { Module } from '@nestjs/common';
import { AiModule } from '../ai/ai.module.js';
import { AuthModule } from '../auth/auth.module.js';
import { DialogueModule } from '../dialogue/dialogue.module.js';
import { ModelModule } from '../model/model.module.js';
import { OptimisationsController } from './optimisations.controller.js';
import { OptimisationsService } from './optimisations.service.js';

/** Optimisations du TO-BE : proposition, gains, confirmation, dialogue de la phase (WP-22). */
@Module({
  imports: [AuthModule, AiModule, ModelModule, DialogueModule],
  controllers: [OptimisationsController],
  providers: [OptimisationsService],
  exports: [OptimisationsService],
})
export class OptimisationsModule {}
