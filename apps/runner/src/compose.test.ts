import { describe, expect, it } from 'vitest';
import { hardenCompose, precheckComposeText } from './compose.js';
import type { ComposeConfig } from './driver.js';

const options = { imagePrefixes: ['node:', 'postgres:'], entryService: 'web' };

function base(): ComposeConfig {
  return {
    name: 'runner-normalize',
    services: {
      web: {
        image: 'node:22',
        command: ['node', 'server.js'],
        environment: { A: 'b' },
        networks: { default: null },
        ports: [{ mode: 'ingress', target: 3000, published: '3000', protocol: 'tcp' }],
        labels: { 'processia.runner.kind': 'gateway' },
        container_name: 'x',
        volumes: [{ type: 'volume', source: 'data', target: '/data' }],
      },
      db: { image: 'postgres:17', networks: { default: null } },
    },
    networks: { default: { name: 'runner-normalize_default', ipam: {} } },
    volumes: { data: { name: 'runner-normalize_data' } },
  };
}

function withService(extra: Record<string, unknown>): ComposeConfig {
  const config = base();
  Object.assign((config.services as Record<string, Record<string, unknown>>).web ?? {}, extra);
  return config;
}

describe('compose de recette : durcissement', () => {
  it('réécrit un compose sain : réseaux internes, limites, sans ports ni étiquettes', () => {
    const { refusals, config } = hardenCompose(base(), options);
    expect(refusals).toEqual([]);
    const services = (config?.services ?? {}) as Record<string, Record<string, unknown>>;
    const web = services.web ?? {};
    expect(web.ports).toBeUndefined();
    expect(web.labels).toBeUndefined();
    expect(web.container_name).toBeUndefined();
    expect(web.mem_limit).toBe(512 * 1024 * 1024);
    expect(web.memswap_limit).toBe(512 * 1024 * 1024);
    expect(web.pids_limit).toBe(256);
    expect(web.cpus).toBe(1);
    expect(web.security_opt).toEqual(['no-new-privileges:true']);
    expect(config?.networks).toEqual({ default: { internal: true } });
    // Les noms issus de la résolution (projet « runner-normalize ») sont retirés.
    expect(config?.volumes).toEqual({ data: {} });
    expect(config?.name).toBeUndefined();
  });

  it('ne laisse la valeur du compose que réduire les plafonds', () => {
    const small = hardenCompose(
      withService({ mem_limit: 64 * 1024 * 1024, cpus: 0.5, pids_limit: 32 }),
      options,
    );
    const web =
      ((small.config?.services ?? {}) as Record<string, Record<string, unknown>>).web ?? {};
    expect([web.mem_limit, web.cpus, web.pids_limit]).toEqual([64 * 1024 * 1024, 0.5, 32]);
    const big = hardenCompose(
      withService({ mem_limit: 64 * 1024 ** 3, cpus: 64, pids_limit: 99999 }),
      options,
    );
    const capped =
      ((big.config?.services ?? {}) as Record<string, Record<string, unknown>>).web ?? {};
    expect([capped.mem_limit, capped.cpus, capped.pids_limit]).toEqual([512 * 1024 * 1024, 1, 256]);
  });

  it.each([
    ['privileged', { privileged: true }],
    ['cap_add', { cap_add: ['SYS_ADMIN'] }],
    ['devices', { devices: ['/dev/sda:/dev/sda'] }],
    ['pid', { pid: 'host' }],
    ['ipc', { ipc: 'host' }],
    ['network_mode', { network_mode: 'host' }],
    ['userns_mode', { userns_mode: 'host' }],
    ['volumes_from', { volumes_from: ['other'] }],
    ['sysctls', { sysctls: { 'net.core.somaxconn': 1 } }],
    ['build', { build: { context: '.' } }],
    ['runtime', { runtime: 'nvidia' }],
    ['secrets', { secrets: ['s'] }],
  ])('refuse « %s »', (key, extra) => {
    const result = hardenCompose(withService(extra), options);
    expect(result.config).toBeUndefined();
    expect(
      result.refusals.some(
        (refusal) => refusal.code === 'COMPOSE_FORBIDDEN' && refusal.detail.includes(`« ${key} »`),
      ),
    ).toBe(true);
  });

  it('refuse les montages de l’hôte mais pas les volumes nommés ni tmpfs', () => {
    const bind = hardenCompose(
      withService({ volumes: [{ type: 'bind', source: '/', target: '/host' }] }),
      options,
    );
    expect(bind.refusals[0]?.code).toBe('COMPOSE_FORBIDDEN');
    const undeclared = hardenCompose(
      withService({ volumes: [{ type: 'volume', source: 'ghost', target: '/g' }] }),
      options,
    );
    expect(undeclared.refusals[0]?.code).toBe('COMPOSE_FORBIDDEN');
    const tmpfs = hardenCompose(
      withService({ volumes: [{ type: 'tmpfs', target: '/t' }] }),
      options,
    );
    expect(tmpfs.refusals).toEqual([]);
  });

  it('refuse une image hors liste et un service sans image', () => {
    const image = hardenCompose(withService({ image: 'evil/miner:latest' }), options);
    expect(image.refusals[0]).toMatchObject({
      code: 'IMAGE_NOT_ALLOWED',
      subject: 'evil/miner:latest',
    });
    const none = hardenCompose(withService({ image: undefined }), options);
    expect(none.refusals[0]?.code).toBe('COMPOSE_FORBIDDEN');
  });

  it('refuse volumes et réseaux externes ou configurés, et les sections inconnues', () => {
    const external = base();
    external.volumes = { data: { external: true } };
    expect(hardenCompose(external, options).refusals[0]?.code).toBe('COMPOSE_FORBIDDEN');
    const driverOpts = base();
    driverOpts.volumes = { data: { driver_opts: { type: 'none', o: 'bind', device: '/' } } };
    expect(hardenCompose(driverOpts, options).refusals[0]?.code).toBe('COMPOSE_FORBIDDEN');
    const network = base();
    network.networks = { default: { external: true } };
    expect(hardenCompose(network, options).refusals[0]?.code).toBe('COMPOSE_FORBIDDEN');
    const configs = base();
    configs.configs = { c: { file: '/etc/passwd' } };
    expect(hardenCompose(configs, options).refusals[0]?.code).toBe('COMPOSE_FORBIDDEN');
  });

  it('exige que le service d’entrée existe', () => {
    const result = hardenCompose(base(), { ...options, entryService: 'absent' });
    expect(result.refusals[0]?.code).toBe('COMPOSE_INVALID');
  });

  it('refuse un compose sans service', () => {
    expect(hardenCompose({}, options).refusals.map((refusal) => refusal.code)).toContain(
      'COMPOSE_INVALID',
    );
  });
});

describe('compose de recette : lecture de fichiers de l’hôte', () => {
  it.each([
    'env_file: /etc/passwd',
    '    - env_file: x',
    'include:\n  - other.yml',
    '    extends:\n      file: x',
    'secrets:\n  s:\n    file: /etc/shadow',
    'configs:\n  c:\n    file: /root/x',
  ])('refuse %j', (text) => {
    expect(precheckComposeText(`services:\n  web:\n    image: node:22\n${text}\n`)?.code).toBe(
      'COMPOSE_FORBIDDEN',
    );
  });

  it('laisse passer un compose ordinaire', () => {
    expect(
      precheckComposeText(
        'services:\n  web:\n    image: node:22\n    environment:\n      A: env_file\n',
      ),
    ).toBeNull();
  });
});
