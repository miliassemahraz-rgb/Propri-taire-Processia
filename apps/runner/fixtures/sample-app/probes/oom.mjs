// Réserve de la mémoire sans fin : le noyau tue le processus à la limite du conteneur.
const blocks = [];
for (;;) blocks.push(Buffer.alloc(32 * 1024 * 1024, 1));
