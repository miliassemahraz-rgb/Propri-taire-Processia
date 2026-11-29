import { z } from 'zod';

// Exécuté par Next.js avant tout code de l'application, dans le navigateur (WP-25, ADR 0032).
// Zod compile ses schémas avec `new Function` quand c'est permis, et le sonde en l'essayant : la CSP
// sans `unsafe-eval` signale alors une violation (inoffensive mais bruyante). Le mode « jitless »
// supprime la sonde ; les schémas de réponse de l'API sont petits, le surcoût est négligeable.
z.config({ jitless: true });
