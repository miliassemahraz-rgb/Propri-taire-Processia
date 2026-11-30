import type { RunnerRefusal } from '@processia/contracts';
import type { ComposeConfig } from './driver.js';

/**
 * Validation et durcissement d'un fichier compose de recette (WP-32, ADR 0043).
 *
 * Le compose vient d'un projet écrit par l'IA : il est traité comme du code hostile. Il est d'abord
 * résolu par `docker compose config` (sans interpolation, sans lecture de fichier de l'hôte), puis
 * ce module refuse tout ce qui sortirait du conteneur (privilèges, montages de l'hôte, réseau de
 * l'hôte, construction d'image avec accès réseau) et réécrit le reste : réseaux internes sans
 * sortie, limites de ressources, étiquettes retirées. Ce qui est lancé est la configuration
 * réécrite, pas le texte d'origine.
 */

export interface ComposeLimits {
  /** Mémoire maximale par service, en Mo. */
  memoryMb: number;
  cpus: number;
  pids: number;
  maxServices: number;
}

export const DEFAULT_COMPOSE_LIMITS: ComposeLimits = {
  memoryMb: 512,
  cpus: 1,
  pids: 256,
  maxServices: 12,
};

/**
 * Clés que le texte du compose ne doit pas contenir : elles lisent des fichiers de l'hôte au
 * moment de la résolution (`env_file`, `include`, `extends`, `secrets`, `configs`).
 */
const FILE_READING_KEYS = /^\s*-?\s*(env_file|include|extends|secrets|configs|develop)\s*:/m;

export function precheckComposeText(text: string): RunnerRefusal | null {
  const match = FILE_READING_KEYS.exec(text);
  if (match?.[1] === undefined) return null;
  return {
    code: 'COMPOSE_FORBIDDEN',
    subject: match[1],
    detail: `« ${match[1]} » lit des fichiers de l'hôte : refusé dans un compose de recette.`,
  };
}

/** Clés de service refusées : chacune donne un accès à l'hôte ou à d'autres conteneurs. */
const FORBIDDEN_SERVICE_KEYS = [
  'privileged',
  'cap_add',
  'devices',
  'device_cgroup_rules',
  'pid',
  'ipc',
  'uts',
  'network_mode',
  'userns_mode',
  'volumes_from',
  'sysctls',
  'cgroup',
  'cgroup_parent',
  'runtime',
  'gpus',
  'build',
  'env_file',
  'extends',
  'secrets',
  'configs',
  'models',
  'provider',
  'use_api_socket',
] as const;

/** Clés retirées sans refus : sans effet utile en recette, ou dangereuses (étiquettes du runner). */
const STRIPPED_SERVICE_KEYS = [
  'ports',
  'labels',
  'label_file',
  'container_name',
  'extra_hosts',
  'dns',
  'dns_search',
  'dns_opt',
  'deploy',
  'scale',
  'shm_size',
  'security_opt',
  'annotations',
  'external_links',
  'links',
  'pull_policy',
  'logging',
  'mac_address',
  'domainname',
] as const;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export interface HardenOptions {
  imagePrefixes: readonly string[];
  entryService: string;
  limits?: ComposeLimits;
}

export function hardenCompose(
  input: ComposeConfig,
  options: HardenOptions,
): { refusals: RunnerRefusal[]; config?: ComposeConfig } {
  const limits = options.limits ?? DEFAULT_COMPOSE_LIMITS;
  const refusals: RunnerRefusal[] = [];
  const refuse = (code: RunnerRefusal['code'], subject: string, detail: string): void => {
    refusals.push({ code, subject: subject.slice(0, 100), detail: detail.slice(0, 400) });
  };

  for (const key of Object.keys(input)) {
    if (key === 'services' || key === 'networks' || key === 'volumes' || key === 'name') continue;
    if (key.startsWith('x-')) continue;
    refuse(
      'COMPOSE_FORBIDDEN',
      key,
      `Section « ${key} » non autorisée dans un compose de recette.`,
    );
  }

  const services = isRecord(input.services) ? input.services : {};
  const names = Object.keys(services);
  if (names.length === 0) refuse('COMPOSE_INVALID', 'services', 'Aucun service déclaré.');
  if (names.length > limits.maxServices) {
    refuse('COMPOSE_INVALID', 'services', `Au plus ${String(limits.maxServices)} services.`);
  }
  if (!names.includes(options.entryService)) {
    refuse(
      'COMPOSE_INVALID',
      options.entryService,
      `Le service d'entrée « ${options.entryService} » n'existe pas.`,
    );
  }

  const declaredVolumes = isRecord(input.volumes) ? input.volumes : {};
  const volumes: Record<string, unknown> = {};
  for (const [name, volume] of Object.entries(declaredVolumes)) {
    const v = isRecord(volume) ? volume : {};
    if (v.external === true || (isRecord(v.driver_opts) && Object.keys(v.driver_opts).length > 0)) {
      refuse('COMPOSE_FORBIDDEN', name, `Volume « ${name} » externe ou configuré : refusé.`);
    }
    if (v.driver !== undefined && v.driver !== 'local') {
      refuse('COMPOSE_FORBIDDEN', name, `Volume « ${name} » : pilote autre que « local ».`);
    }
    volumes[name] = {};
  }

  const hardened: Record<string, Record<string, unknown>> = {};
  const usedNetworks = new Set<string>();
  const memoryBytes = limits.memoryMb * 1024 * 1024;

  for (const [name, raw] of Object.entries(services)) {
    if (!isRecord(raw)) {
      refuse('COMPOSE_INVALID', name, `Service « ${name} » illisible.`);
      continue;
    }
    const service: Record<string, unknown> = { ...raw };
    for (const key of FORBIDDEN_SERVICE_KEYS) {
      const value = service[key];
      if (value === undefined || value === false || value === null) continue;
      if (Array.isArray(value) && value.length === 0) continue;
      if (isRecord(value) && Object.keys(value).length === 0) continue;
      refuse('COMPOSE_FORBIDDEN', name, `Service « ${name} » : « ${key} » est refusé.`);
    }
    if (typeof service.image !== 'string' || service.image === '') {
      refuse(
        'COMPOSE_FORBIDDEN',
        name,
        `Service « ${name} » : une image déjà construite est obligatoire.`,
      );
    } else if (
      !options.imagePrefixes.some((prefix) => (service.image as string).startsWith(prefix))
    ) {
      refuse(
        'IMAGE_NOT_ALLOWED',
        service.image,
        `Service « ${name} » : image hors de la liste autorisée.`,
      );
    }
    if (Array.isArray(service.volumes)) {
      for (const entry of service.volumes) {
        const type = isRecord(entry) ? entry.type : undefined;
        if (type === 'bind' || (type !== 'volume' && type !== 'tmpfs')) {
          refuse(
            'COMPOSE_FORBIDDEN',
            name,
            `Service « ${name} » : seuls les volumes nommés et tmpfs sont admis (pas de montage de l'hôte).`,
          );
        } else if (type === 'volume') {
          const source = (entry as { source?: unknown }).source;
          if (typeof source !== 'string' || !(source in volumes)) {
            refuse(
              'COMPOSE_FORBIDDEN',
              name,
              `Service « ${name} » : volume non déclaré dans la section « volumes ».`,
            );
          }
        }
      }
    }
    for (const key of STRIPPED_SERVICE_KEYS) delete service[key];
    for (const key of Object.keys(service)) if (key.startsWith('x-')) delete service[key];

    // Ressources : plafonds imposés, la valeur du compose ne peut que les réduire.
    const asked = typeof service.mem_limit === 'number' ? service.mem_limit : memoryBytes;
    service.mem_limit = Math.min(asked, memoryBytes);
    service.memswap_limit = service.mem_limit;
    const askedCpus = typeof service.cpus === 'number' ? service.cpus : limits.cpus;
    service.cpus = Math.min(askedCpus, limits.cpus);
    const askedPids = typeof service.pids_limit === 'number' ? service.pids_limit : limits.pids;
    service.pids_limit = Math.min(askedPids, limits.pids);
    service.security_opt = ['no-new-privileges:true'];
    service.logging = { driver: 'json-file', options: { 'max-size': '5m', 'max-file': '2' } };

    const networks = isRecord(service.networks) ? Object.keys(service.networks) : ['default'];
    for (const network of networks) usedNetworks.add(network);
    hardened[name] = service;
  }

  // Tous les réseaux sont internes : ni route vers l'extérieur, ni publication de port. Le seul
  // accès est la passerelle du runner, rattachée au réseau après le démarrage.
  const networks: Record<string, unknown> = {};
  const declaredNetworks = isRecord(input.networks) ? input.networks : {};
  for (const [name, network] of Object.entries(declaredNetworks)) {
    const n = isRecord(network) ? network : {};
    if (n.external === true) {
      refuse('COMPOSE_FORBIDDEN', name, `Réseau « ${name} » externe : refusé.`);
    }
    if (n.driver !== undefined && n.driver !== 'bridge') {
      refuse(
        'COMPOSE_FORBIDDEN',
        name,
        `Réseau « ${name} » : seul le pilote « bridge » est admis.`,
      );
    }
    networks[name] = { internal: true };
  }
  for (const name of usedNetworks) networks[name] ??= { internal: true };

  if (refusals.length > 0) return { refusals };
  return {
    refusals,
    config: { services: hardened, networks, volumes },
  };
}
