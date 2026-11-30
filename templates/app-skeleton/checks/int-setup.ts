// Prépare l'environnement des tests d'intégration : `.env` puis `.env.example` (sans écraser les
// variables déjà posées, par exemple par la CI). Les services viennent de `compose.yaml`.
import { existsSync } from 'node:fs';

for (const file of ['.env', '.env.example']) {
  if (existsSync(file)) process.loadEnvFile(file);
}
// Les tests enchaînent des dizaines de connexions : la limite de débit est relevée.
process.env['AUTH_RATE_LIMIT_PER_MINUTE'] = '5000';
process.env['NODE_ENV'] = 'development';
