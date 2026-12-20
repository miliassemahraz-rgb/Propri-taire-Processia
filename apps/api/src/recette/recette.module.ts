import { Module } from '@nestjs/common';
import { AiModule } from '../ai/ai.module.js';
import { ApplicationModule } from '../application/application.module.js';
import { AuthModule } from '../auth/auth.module.js';
import { GenerationModule } from '../generation/generation.module.js';
import { RecetteController } from './recette.controller.js';
import { RecetteService } from './recette.service.js';

/** Recette de l'application générée : scénarios, données fictives, résultats, corrections (WP-37). */
@Module({
  imports: [AuthModule, AiModule, ApplicationModule, GenerationModule],
  controllers: [RecetteController],
  providers: [RecetteService],
  exports: [RecetteService],
})
export class RecetteModule {}
