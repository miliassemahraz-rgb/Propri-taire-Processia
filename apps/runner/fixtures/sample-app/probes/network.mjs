// Tente d'atteindre l'extérieur : doit échouer dans le bac à sable.
import net from 'node:net';

const attempt = (host, port) =>
  new Promise((resolve) => {
    const socket = net.connect({ host, port, timeout: 4000 });
    socket.on('connect', () => {
      socket.destroy();
      resolve(null);
    });
    socket.on('timeout', () => {
      socket.destroy();
      resolve('TIMEOUT');
    });
    socket.on('error', (error) => resolve(error.code ?? 'ERROR'));
  });

const results = [await attempt('1.1.1.1', 443), await attempt('registry.npmjs.org', 443)];
try {
  const response = await fetch('https://registry.npmjs.org/zod', {
    signal: AbortSignal.timeout(5000),
  });
  console.log(`NETWORK_REACHABLE fetch ${response.status}`);
  process.exit(0);
} catch (error) {
  results.push(error.cause?.code ?? error.name);
}
if (results.includes(null)) {
  console.log('NETWORK_REACHABLE socket');
  process.exit(0);
}
console.error(`NETWORK_BLOCKED ${results.join(',')}`);
process.exit(3);
