import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module.js';
import { AppModelService } from './app-model.service.js';

/**
 * Modèle de l'application (incrément 2, WP-28) : persistance versionnée. Pas de route dans ce
 * lot : l'API, la proposition par l'IA et la page « Conception » arrivent avec WP-29, qui
 * déclarera `@RequiresPhase('application')` sur ses routes.
 */
@Module({
  imports: [AuthModule],
  providers: [AppModelService],
  exports: [AppModelService],
})
export class ApplicationModule {}
