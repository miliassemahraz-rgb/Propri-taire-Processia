import { Controller, Get, Inject } from '@nestjs/common';
import { DbService } from './db/db.service.js';
import { StorageService } from './documents/storage.service.js';
import { loadEnv } from './config/env.js';
import { Public } from './policy/decorators.js';

@Controller('health')
export class HealthController {
  constructor(
    @Inject(DbService) private readonly db: DbService,
    @Inject(StorageService) private readonly storage: StorageService,
  ) {}

  @Get()
  @Public()
  async health() {
    const [db, s3] = await Promise.all([
      this.db.query('SELECT 1').then(
        () => 'ok',
        () => 'error',
      ),
      this.storage.ping().then((ok) => (ok ? 'ok' : 'error')),
    ]);
    // Version de l'application : lue par l'aiguillage et les contrôles de mise à jour.
    return { db, s3, version: loadEnv().APP_VERSION };
  }
}
