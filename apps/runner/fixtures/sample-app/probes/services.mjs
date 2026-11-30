// Joint les services éphémères du réseau interne : PostgreSQL et MinIO.
import net from 'node:net';

const out = { database: Boolean(process.env.DATABASE_URL), s3: Boolean(process.env.S3_ENDPOINT) };
const tcp = (host, port) =>
  new Promise((resolve) => {
    const socket = net.connect({ host, port, timeout: 3000 });
    socket.on('connect', () => {
      socket.destroy();
      resolve(true);
    });
    socket.on('error', () => resolve(false));
    socket.on('timeout', () => {
      socket.destroy();
      resolve(false);
    });
  });
if (out.database) out.postgresReachable = await tcp('postgres', 5432);
if (out.s3) {
  const response = await fetch(`${process.env.S3_ENDPOINT}/minio/health/live`).catch(() => null);
  out.minioHealth = response?.status ?? 0;
}
console.log(`SERVICES ${JSON.stringify(out)}`);
