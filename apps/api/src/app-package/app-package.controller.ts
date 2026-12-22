import { Controller, Get, Inject, Param, Post, StreamableFile } from '@nestjs/common';
import type {
  AppDocumentationDownloadDto,
  AppPackageDownloadDto,
  AppPackageDto,
  AppPackageTrustDto,
  AppPackagesOverviewDto,
} from '@processia/contracts';
import { z } from 'zod';
import { CurrentAuth, ZodPipe } from '../auth/http.js';
import type { AuthContext } from '../auth/sessions.service.js';
import { Can, CurrentMission, MissionContext, RequiresPhase } from '../policy/index.js';
import { AppPackageService } from './app-package.service.js';

const idParam = new ZodPipe(z.string().uuid());

/**
 * Paquet signé de l'application générée (WP-38). Même verrou que la génération (`409 PHASE_LOCKED`
 * avant la phase de génération). Lecture et téléchargement pour les membres de la mission qui lisent
 * l'espace de travail ; construction pour qui peut éditer le modèle. Le validateur et le client
 * externe n'y ont pas accès.
 */
@Controller('missions/:missionId/application/packages')
export class AppPackageController {
  constructor(@Inject(AppPackageService) private readonly packages: AppPackageService) {}

  @Can('mission.read_workspace')
  @RequiresPhase('generation')
  @Get()
  overview(@CurrentMission() ctx: MissionContext): Promise<AppPackagesOverviewDto> {
    return this.packages.overview(ctx);
  }

  /** Construit et signe un paquet du code approuvé (tâche `app.package`). */
  @Can('model.edit')
  @RequiresPhase('generation')
  @Post()
  create(
    @CurrentMission() ctx: MissionContext,
    @CurrentAuth() auth: AuthContext,
  ): Promise<AppPackageDto> {
    return this.packages.create(ctx, auth.user.id);
  }

  /** Clé publique de la plateforme et son empreinte (ancre de confiance de `processia-app`). */
  @Can('mission.read_workspace')
  @RequiresPhase('generation')
  @Get('trust')
  trust(): AppPackageTrustDto {
    return this.packages.trust();
  }

  /** Outil `processia-app` (archive `.tar` avec la clé publique) : premier téléchargement. */
  @Can('mission.read_workspace')
  @RequiresPhase('generation')
  @Get('tool')
  async tool(): Promise<StreamableFile> {
    const { data, filename } = await this.packages.toolArchive();
    return new StreamableFile(data, {
      type: 'application/x-tar',
      disposition: `attachment; filename="${filename}"`,
      length: data.length,
    });
  }

  @Can('mission.read_workspace')
  @RequiresPhase('generation')
  @Get(':packageId')
  get(
    @CurrentMission() ctx: MissionContext,
    @Param('packageId', idParam) packageId: string,
  ): Promise<AppPackageDto> {
    return this.packages.get(ctx, packageId);
  }

  /** URL de téléchargement présignée (5 minutes), empreinte et taille du paquet. */
  @Can('mission.read_workspace')
  @RequiresPhase('generation')
  @Get(':packageId/download')
  download(
    @CurrentMission() ctx: MissionContext,
    @CurrentAuth() auth: AuthContext,
    @Param('packageId', idParam) packageId: string,
  ): Promise<AppPackageDownloadDto> {
    return this.packages.download(ctx, auth.user.id, packageId);
  }

  /** Documentation incluse dans le paquet (WP-40) : URL présignée de l'archive. */
  @Can('mission.read_workspace')
  @RequiresPhase('generation')
  @Get(':packageId/documentation')
  documentation(
    @CurrentMission() ctx: MissionContext,
    @CurrentAuth() auth: AuthContext,
    @Param('packageId', idParam) packageId: string,
  ): Promise<AppDocumentationDownloadDto> {
    return this.packages.documentation(ctx, auth.user.id, packageId);
  }
}
