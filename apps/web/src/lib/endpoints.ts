import {
  aiConfigSchema,
  aiStatusSchema,
  assignableUserSchema,
  clientSchema,
  purgeReportSchema,
  retentionItemSchema,
  collabTokenResponseSchema,
  createInvitationResponseSchema,
  createMissionResponseSchema,
  dataPolicySchema,
  memberSchema,
  meResponseSchema,
  mfaConfirmResponseSchema,
  mfaEnrollResponseSchema,
  loginResponseSchema,
  missionSummarySchema,
  sessionOpenedResponseSchema,
  recoveryResponseSchema,
  userSummarySchema,
  type AcceptInvitationRequest,
  type AnswerQuestionResult,
  type ChunkDto,
  type ChunkViewDto,
  type CommentDto,
  type CommentTargetKind,
  type CommitResult,
  type DialogueDto,
  type ProposalDto,
  type RegenerateProposalResult,
  type SendDialogueMessageRequest,
  type SendDialogueResult,
  type CreateCommentRequest,
  type CreateSubmissionRequest,
  type DecisionRequest,
  type DecisionResult,
  type DeliverablesPreviewDto,
  type CascadePreviewDto,
  type CloseToBeResult,
  type ConfirmOptimisationResult,
  type DecideOptimisationRequest,
  type DecideOptimisationResult,
  type ProposeAlternativeResult,
  type ToBeReviewDto,
  type DiagnosticOverviewDto,
  type GenerationDetailDto,
  type GenerationDiffDto,
  type AppDocumentationDownloadDto,
  type AppPackageDownloadDto,
  type AppPackageDto,
  type EditVersionPlanDto,
  type RecetteDetailDto,
  type RecetteGateDto,
  type RecetteOverviewDto,
  type RecetteScenarioStatusDto,
  type VersionPlanDto,
  type VersionsOverviewDto,
  type GenerationDto,
  type GenerationOverviewDto,
  type OptimisationsOverviewDto,
  type StartDiagnosticResult,
  type StartOptimisationsResult,
  type AppDesignDto,
  type StartAppProposalResult,
  type StartMockupsResult,
  type MockupsOverviewDto,
  type AppDecisionRequest,
  type AppDecisionResult,
  type AppCascadeDto,
  type AppVersionDto,
  type AppRollbackResult,
  type AppDialogueDto,
  type SendAppMessageResult,
  type AppProposalDto,
  type ApplyAppProposalResult,
  type SubmissionMappingDto,
  type ExportArtifactDto,
  type BpmnZipScope,
  type ExportsOverviewDto,
  type FlowDecisionRequest,
  type FlowDecisionResult,
  type BpmnDiagramDto,
  type FlowOverviewDto,
  type ExportFormat,
  type NoticeDto,
  type NotificationDto,
  type PresignedUrlDto,
  type StartExportResult,
  type StartFlowRequest,
  type StartFlowResult,
  type SubmissionDto,
  type SubmissionElementDto,
  type SubmissionKind,
  type SubmissionMockupDto,
  type MockupDocumentDto,
  type SubmissionPreviewDto,
  type ValidateSubmissionResult,
  type QuestionDto,
  type RunDto,
  type SourceDto,
  type StartExtractionResult,
  type StartGuidedResult,
  type StopQuestionsResult,
  type UploadSourceResult,
  type VersionSummary,
  type AssignMemberRequest,
  type CreateClientRequest,
  type CreateInvitationRequest,
  type CreateMissionRequest,
  type UpdateUserRequest,
  type UpsertAiConfigRequest,
} from '@processia/contracts';
import type { BusinessModel, ModelDiff } from '@processia/model';
import { z } from 'zod';
import { apiDownload, apiRequest } from './api';

/** Réponse décrite par un type des contrats (sans schéma zod) : la forme est celle de l'API. */
const typed = <T>() => z.custom<T>(() => true);

/** Client API typé : un appel par route de l'API, validé par les schémas de `@processia/contracts`. */
/** Fil du dialogue : la cartographie (WP-20) ou les optimisations du TO-BE (WP-22). */
export type DialogueThread = 'mapping' | 'transformation';
const dialoguePath = (thread: DialogueThread): string =>
  thread === 'transformation' ? 'optimisations/dialogue' : 'dialogue';

export const endpoints = {
  // Authentification (WP-05)
  login: (body: { email: string; password: string }) =>
    apiRequest('/auth/login', { method: 'POST', body, schema: loginResponseSchema }),
  mfaVerify: (code: string) =>
    apiRequest('/auth/mfa/verify', {
      method: 'POST',
      body: { code },
      schema: sessionOpenedResponseSchema,
    }),
  mfaEnroll: () =>
    apiRequest('/auth/mfa/enroll', { method: 'POST', body: {}, schema: mfaEnrollResponseSchema }),
  mfaConfirm: (code: string) =>
    apiRequest('/auth/mfa/confirm', {
      method: 'POST',
      body: { code },
      schema: mfaConfirmResponseSchema,
    }),
  recovery: (code: string) =>
    apiRequest('/auth/recovery', {
      method: 'POST',
      body: { code },
      schema: recoveryResponseSchema,
    }),
  logout: () => apiRequest('/auth/logout', { method: 'POST', body: {} }),
  me: () => apiRequest('/me', { schema: meResponseSchema }),
  acceptInvitation: (token: string, body: AcceptInvitationRequest) =>
    apiRequest(`/invitations/${encodeURIComponent(token)}/accept`, {
      method: 'POST',
      body,
      schema: z.object({ email: z.string() }),
    }),
  createInvitation: (body: CreateInvitationRequest) =>
    apiRequest('/invitations', { method: 'POST', body, schema: createInvitationResponseSchema }),

  // Utilisateurs, clients (WP-06)
  listUsers: () => apiRequest('/users', { schema: z.array(userSummarySchema) }),
  updateUser: (id: string, body: UpdateUserRequest) =>
    apiRequest(`/users/${id}`, { method: 'PATCH', body, schema: userSummarySchema }),
  unlockUser: (id: string) =>
    apiRequest(`/users/${id}/unlock`, { method: 'POST', body: {}, schema: userSummarySchema }),
  listRetention: () => apiRequest('/admin/retention', { schema: z.array(retentionItemSchema) }),
  setRetention: (missionId: string, retentionUntil: string | null) =>
    apiRequest(`/missions/${missionId}/retention`, {
      method: 'PUT',
      body: { retentionUntil },
      schema: retentionItemSchema,
    }),
  purgeMission: (missionId: string, confirmName: string) =>
    apiRequest(`/missions/${missionId}/purge`, {
      method: 'POST',
      body: { confirmName },
      schema: purgeReportSchema,
    }),
  listClients: () => apiRequest('/clients', { schema: z.array(clientSchema) }),
  createClient: (body: CreateClientRequest) =>
    apiRequest('/clients', { method: 'POST', body, schema: clientSchema }),
  getAiConfig: (clientId: string) =>
    apiRequest(`/clients/${clientId}/ai-config`, { schema: aiConfigSchema }),
  putAiConfig: (clientId: string, body: UpsertAiConfigRequest) =>
    apiRequest(`/clients/${clientId}/ai-config`, { method: 'PUT', body, schema: aiConfigSchema }),
  dataPolicy: (provider: 'fake' | 'anthropic') =>
    apiRequest(`/ai-providers/${provider}/data-policy`, { schema: dataPolicySchema }),

  // Missions (WP-06)
  listMissions: () => apiRequest('/missions', { schema: z.array(missionSummarySchema) }),
  createMission: (body: CreateMissionRequest) =>
    apiRequest('/missions', { method: 'POST', body, schema: createMissionResponseSchema }),
  getMission: (id: string) => apiRequest(`/missions/${id}`, { schema: missionSummarySchema }),
  listMembers: (id: string) =>
    apiRequest(`/missions/${id}/members`, { schema: z.array(memberSchema) }),
  assignableUsers: (id: string) =>
    apiRequest(`/missions/${id}/assignable-users`, { schema: z.array(assignableUserSchema) }),
  assignMember: (id: string, body: AssignMemberRequest) =>
    apiRequest(`/missions/${id}/members`, {
      method: 'PUT',
      body,
      schema: z.array(memberSchema),
    }),
  removeMember: (id: string, userId: string) =>
    apiRequest(`/missions/${id}/members/${userId}`, { method: 'DELETE' }),
  aiStatus: (id: string) => apiRequest(`/missions/${id}/ai-status`, { schema: aiStatusSchema }),

  // Coédition (WP-10) : jeton court pour le serveur Hocuspocus
  collabToken: (id: string) =>
    apiRequest(`/missions/${id}/collab-token`, {
      method: 'POST',
      body: {},
      schema: collabTokenResponseSchema,
    }),

  // Modèle (WP-08) : tête de version, pour la complétude du tableau de bord
  headModel: (id: string) =>
    apiRequest(`/missions/${id}/model`, {
      schema: z.object({ version: z.number().int(), model: z.unknown() }),
    }),

  // Analyse (WP-12, WP-13)
  startExtraction: (id: string, sourceId?: string) =>
    apiRequest(`/missions/${id}/analysis/extractions`, {
      method: 'POST',
      body: sourceId === undefined ? {} : { sourceId },
      schema: typed<StartExtractionResult>(),
    }),
  getRun: (id: string, runId: string) =>
    apiRequest(`/missions/${id}/runs/${runId}`, { schema: typed<RunDto>() }),
  listSources: (id: string) =>
    apiRequest(`/missions/${id}/sources`, { schema: typed<SourceDto[]>() }),
  uploadDocument: (id: string, file: File) => {
    const form = new FormData();
    form.append('file', file);
    return apiRequest(`/missions/${id}/sources/documents`, {
      method: 'POST',
      form,
      schema: typed<UploadSourceResult>(),
    });
  },
  sourceChunks: (id: string, sourceId: string) =>
    apiRequest(`/missions/${id}/sources/${sourceId}/chunks`, { schema: typed<ChunkDto[]>() }),
  chunkView: (
    id: string,
    sourceId: string,
    ordinal: number,
    highlight?: { charStart: number; charEnd: number },
  ) =>
    apiRequest(
      `/missions/${id}/sources/${sourceId}/chunks/${ordinal}${
        highlight === undefined
          ? ''
          : `?charStart=${highlight.charStart}&charEnd=${highlight.charEnd}`
      }`,
      { schema: typed<ChunkViewDto>() },
    ),

  // Historique des versions (WP-08, WP-13)
  listVersions: (id: string) =>
    apiRequest(`/missions/${id}/model/versions`, { schema: typed<VersionSummary[]>() }),
  modelDiff: (id: string, from: number, to: number) =>
    apiRequest(`/missions/${id}/model/diff?from=${from}&to=${to}`, { schema: typed<ModelDiff>() }),
  modelAt: (id: string, version: number) =>
    apiRequest(`/missions/${id}/model?version=${version}`, {
      schema: typed<{ version: number; model: BusinessModel }>(),
    }),
  // Questionnement guidé, hypothèses et décisions (WP-14)
  listQuestions: (id: string) =>
    apiRequest(`/missions/${id}/questions`, { schema: typed<QuestionDto[]>() }),
  generateQuestions: (id: string) =>
    apiRequest(`/missions/${id}/questions/generate`, {
      method: 'POST',
      body: {},
      schema: typed<StartGuidedResult>(),
    }),
  answerQuestion: (id: string, questionId: string, text: string) =>
    apiRequest(`/missions/${id}/questions/${questionId}/answer`, {
      method: 'POST',
      body: { text },
      schema: typed<AnswerQuestionResult>(),
    }),
  skipQuestion: (id: string, questionId: string) =>
    apiRequest(`/missions/${id}/questions/${questionId}/skip`, {
      method: 'POST',
      body: {},
      schema: typed<QuestionDto>(),
    }),
  stopQuestions: (id: string) =>
    apiRequest(`/missions/${id}/questions/stop`, {
      method: 'POST',
      body: {},
      schema: typed<StopQuestionsResult>(),
    }),
  generateHypotheses: (id: string) =>
    apiRequest(`/missions/${id}/hypotheses/generate`, {
      method: 'POST',
      body: {},
      schema: typed<StartGuidedResult>(),
    }),
  generateSummary: (id: string) =>
    apiRequest(`/missions/${id}/summary/generate`, {
      method: 'POST',
      body: {},
      schema: typed<StartGuidedResult>(),
    }),
  decideElement: (id: string, elementId: string, decision: DecisionRequest) =>
    apiRequest(`/missions/${id}/elements/${elementId}/decision`, {
      method: 'POST',
      body: decision,
      schema: typed<DecisionResult>(),
    }),
  rollback: (id: string, toVersion: number) =>
    apiRequest(`/missions/${id}/model/rollback`, {
      method: 'POST',
      body: { toVersion },
      schema: typed<CommitResult>(),
    }),

  // Modification par dialogue (WP-20)
  dialogue: (id: string, thread: DialogueThread = 'mapping') =>
    apiRequest(`/missions/${id}/${dialoguePath(thread)}`, { schema: typed<DialogueDto>() }),
  sendDialogue: (
    id: string,
    body: SendDialogueMessageRequest,
    thread: DialogueThread = 'mapping',
  ) =>
    apiRequest(`/missions/${id}/${dialoguePath(thread)}/messages`, {
      method: 'POST',
      body,
      schema: typed<SendDialogueResult>(),
    }),
  proposal: (id: string, proposalId: string) =>
    apiRequest(`/missions/${id}/proposals/${proposalId}`, { schema: typed<ProposalDto>() }),
  applyProposal: (id: string, proposalId: string) =>
    apiRequest(`/missions/${id}/proposals/${proposalId}/apply`, {
      method: 'POST',
      body: {},
      schema: typed<{ result: CommitResult; proposal: ProposalDto }>(),
    }),
  discardProposal: (id: string, proposalId: string) =>
    apiRequest(`/missions/${id}/proposals/${proposalId}/discard`, {
      method: 'POST',
      body: {},
      schema: typed<ProposalDto>(),
    }),
  regenerateProposal: (
    id: string,
    proposalId: string,
    body: Pick<SendDialogueMessageRequest, 'focus'>,
    thread: DialogueThread = 'mapping',
  ) =>
    apiRequest(`/missions/${id}/${dialoguePath(thread)}/proposals/${proposalId}/regenerate`, {
      method: 'POST',
      body,
      schema: typed<RegenerateProposalResult>(),
    }),

  // Cartographie : BPMN d'un diagramme pour la visionneuse (WP-19)
  bpmnDiagram: (id: string, diagram: string) =>
    apiRequest(`/missions/${id}/bpmn/${encodeURIComponent(diagram)}`, {
      schema: typed<BpmnDiagramDto>(),
    }),
  // Cartographie : enchaînements des processus, niveaux 2 et 3 (WP-17)
  flowOverview: (id: string) =>
    apiRequest(`/missions/${id}/mapping/processes`, { schema: typed<FlowOverviewDto>() }),
  startFlows: (id: string, request: StartFlowRequest) =>
    apiRequest(`/missions/${id}/mapping/flows`, {
      method: 'POST',
      body: request,
      schema: typed<StartFlowResult>(),
    }),
  decideFlow: (id: string, processId: string, decision: FlowDecisionRequest) =>
    apiRequest(`/missions/${id}/mapping/processes/${processId}/decision`, {
      method: 'POST',
      body: decision,
      schema: typed<FlowDecisionResult>(),
    }),

  // Diagnostic de l'AS-IS validé (WP-21)
  diagnosticOverview: (id: string) =>
    apiRequest(`/missions/${id}/diagnostic`, { schema: typed<DiagnosticOverviewDto>() }),
  startDiagnostic: (id: string) =>
    apiRequest(`/missions/${id}/diagnostic/runs`, {
      method: 'POST',
      body: {},
      schema: typed<StartDiagnosticResult>(),
    }),

  // Génération du code de l'application (WP-33)
  generationOverview: (id: string) =>
    apiRequest(`/missions/${id}/application/generations`, {
      schema: typed<GenerationOverviewDto>(),
    }),
  generation: (id: string, generationId: string) =>
    apiRequest(`/missions/${id}/application/generations/${generationId}`, {
      schema: typed<GenerationDetailDto>(),
    }),
  startGeneration: (id: string, capEur?: number) =>
    apiRequest(`/missions/${id}/application/generations`, {
      method: 'POST',
      body: capEur === undefined ? {} : { capEur },
      schema: typed<GenerationDto>(),
    }),
  approveGeneration: (id: string, generationId: string) =>
    apiRequest(`/missions/${id}/application/generations/${generationId}/approve`, {
      method: 'POST',
      body: {},
      schema: typed<GenerationDto>(),
    }),
  generationDiff: (id: string, generationId: string) =>
    apiRequest(`/missions/${id}/application/generations/${generationId}/diff`, {
      schema: typed<GenerationDiffDto>(),
    }),
  approveGenerationCode: (id: string, generationId: string, acknowledgeFindings: boolean) =>
    apiRequest(`/missions/${id}/application/generations/${generationId}/approve-code`, {
      method: 'POST',
      body: { acknowledgeFindings },
      schema: typed<RecetteGateDto>(),
    }),
  requestGenerationCorrection: (
    id: string,
    generationId: string,
    message: string,
    capEur?: number,
  ) =>
    apiRequest(`/missions/${id}/application/generations/${generationId}/request-correction`, {
      method: 'POST',
      body: capEur === undefined ? { message } : { message, capEur },
      schema: typed<GenerationDto>(),
    }),
  resumeGeneration: (id: string, generationId: string, capEur?: number) =>
    apiRequest(`/missions/${id}/application/generations/${generationId}/resume`, {
      method: 'POST',
      body: capEur === undefined ? {} : { capEur },
      schema: typed<GenerationDto>(),
    }),
  cancelGeneration: (id: string, generationId: string) =>
    apiRequest(`/missions/${id}/application/generations/${generationId}/cancel`, {
      method: 'POST',
      body: {},
      schema: typed<GenerationDto>(),
    }),

  // Recette de l'application générée (WP-37)
  recetteOverview: (id: string) =>
    apiRequest(`/missions/${id}/application/recette`, { schema: typed<RecetteOverviewDto>() }),
  recette: (id: string, recetteId: string) =>
    apiRequest(`/missions/${id}/application/recette/${recetteId}`, {
      schema: typed<RecetteDetailDto>(),
    }),
  createRecette: (id: string) =>
    apiRequest(`/missions/${id}/application/recette`, {
      method: 'POST',
      body: {},
      schema: typed<RecetteDetailDto>(),
    }),
  recordRecetteResult: (
    id: string,
    recetteId: string,
    scenarioId: string,
    status: RecetteScenarioStatusDto,
    comment: string,
  ) =>
    apiRequest(`/missions/${id}/application/recette/${recetteId}/scenarios/${scenarioId}`, {
      method: 'PUT',
      body: comment === '' ? { status } : { status, comment },
      schema: typed<RecetteDetailDto>(),
    }),
  handleRecetteCorrections: (id: string, recetteId: string, message: string) =>
    apiRequest(`/missions/${id}/application/recette/${recetteId}/corrections`, {
      method: 'POST',
      body: message === '' ? {} : { message },
      schema: typed<GenerationDto>(),
    }),
  closeRecette: (id: string, recetteId: string, comment: string) =>
    apiRequest(`/missions/${id}/application/recette/${recetteId}/close`, {
      method: 'POST',
      body: comment === '' ? {} : { comment },
      schema: typed<RecetteDetailDto>(),
    }),

  // Versions de l'application, plan de migration et paquets (WP-38, WP-39)
  versionsOverview: (id: string) =>
    apiRequest(`/missions/${id}/application/versions`, { schema: typed<VersionsOverviewDto>() }),
  createVersionPlan: (id: string) =>
    apiRequest(`/missions/${id}/application/versions/plans`, {
      method: 'POST',
      body: {},
      schema: typed<VersionPlanDto>(),
    }),
  editVersionPlan: (id: string, planId: string, body: EditVersionPlanDto) =>
    apiRequest(`/missions/${id}/application/versions/plans/${planId}`, {
      method: 'PUT',
      body,
      schema: typed<VersionPlanDto>(),
    }),
  refreshVersionPlan: (id: string, planId: string) =>
    apiRequest(`/missions/${id}/application/versions/plans/${planId}/refresh`, {
      method: 'POST',
      body: {},
      schema: typed<VersionPlanDto>(),
    }),
  validateVersionPlan: (id: string, planId: string) =>
    apiRequest(`/missions/${id}/application/versions/plans/${planId}/validate`, {
      method: 'POST',
      body: {},
      schema: typed<VersionPlanDto>(),
    }),
  buildAppPackage: (id: string) =>
    apiRequest(`/missions/${id}/application/packages`, {
      method: 'POST',
      body: {},
      schema: typed<AppPackageDto>(),
    }),
  appPackageDocumentation: (id: string, packageId: string) =>
    apiRequest(`/missions/${id}/application/packages/${packageId}/documentation`, {
      schema: typed<AppDocumentationDownloadDto>(),
    }),
  appPackageDownload: (id: string, packageId: string) =>
    apiRequest(`/missions/${id}/application/packages/${packageId}/download`, {
      schema: typed<AppPackageDownloadDto>(),
    }),
  appPackageToolPath: (id: string) => `/api/missions/${id}/application/packages/tool`,

  // Optimisations du TO-BE (WP-22)
  optimisationsOverview: (id: string) =>
    apiRequest(`/missions/${id}/optimisations`, { schema: typed<OptimisationsOverviewDto>() }),
  startOptimisations: (id: string) =>
    apiRequest(`/missions/${id}/optimisations/runs`, {
      method: 'POST',
      body: {},
      schema: typed<StartOptimisationsResult>(),
    }),
  confirmOptimisation: (id: string, optimisationId: string) =>
    apiRequest(`/missions/${id}/optimisations/${optimisationId}/confirm`, {
      method: 'POST',
      body: {},
      schema: typed<ConfirmOptimisationResult>(),
    }),

  proposeAlternative: (id: string, optimisationId: string) =>
    apiRequest(`/missions/${id}/optimisations/${optimisationId}/alternative`, {
      method: 'POST',
      body: {},
      schema: typed<ProposeAlternativeResult>(),
    }),

  // Validation du TO-BE élément par élément (WP-23)
  toBeReview: (id: string, submissionId: string) =>
    apiRequest(`/missions/${id}/submissions/${submissionId}/to-be`, {
      schema: typed<ToBeReviewDto>(),
    }),
  toBeCascade: (id: string, submissionId: string, optimisationId: string) =>
    apiRequest(
      `/missions/${id}/submissions/${submissionId}/to-be/optimisations/${optimisationId}/cascade`,
      { schema: typed<CascadePreviewDto>() },
    ),
  decideOptimisation: (
    id: string,
    submissionId: string,
    optimisationId: string,
    body: DecideOptimisationRequest,
  ) =>
    apiRequest(
      `/missions/${id}/submissions/${submissionId}/to-be/optimisations/${optimisationId}/decision`,
      { method: 'POST', body, schema: typed<DecideOptimisationResult>() },
    ),
  closeToBe: (id: string, submissionId: string, comment?: string) =>
    apiRequest(`/missions/${id}/submissions/${submissionId}/to-be/close`, {
      method: 'POST',
      body: comment === undefined || comment === '' ? {} : { comment },
      schema: typed<CloseToBeResult>(),
    }),

  // Livrables de l'étape 1 et exports du dossier d'analyse (WP-15)
  deliverables: (id: string) =>
    apiRequest(`/missions/${id}/deliverables`, { schema: typed<DeliverablesPreviewDto>() }),
  listExports: (id: string) =>
    apiRequest(`/missions/${id}/exports`, { schema: typed<ExportArtifactDto[]>() }),
  startExport: (id: string, format: ExportFormat) =>
    apiRequest(`/missions/${id}/exports`, {
      method: 'POST',
      body: { format },
      schema: typed<StartExportResult>(),
    }),
  exportDownloadUrl: (id: string, artifactId: string) =>
    apiRequest(`/missions/${id}/exports/${artifactId}/download-url`, {
      schema: typed<PresignedUrlDto>(),
    }),
  // Page « Exports » : rapport de mission et ZIP BPMN (WP-24)
  exportsOverview: (id: string) =>
    apiRequest(`/missions/${id}/exports/overview`, { schema: typed<ExportsOverviewDto>() }),
  listReports: (id: string) =>
    apiRequest(`/missions/${id}/exports/report`, { schema: typed<ExportArtifactDto[]>() }),
  startReport: (id: string, format: ExportFormat) =>
    apiRequest(`/missions/${id}/exports/report`, {
      method: 'POST',
      body: { format },
      schema: typed<StartExportResult>(),
    }),
  downloadBpmnZip: (id: string, scope: BpmnZipScope) =>
    apiDownload(`/missions/${id}/exports/bpmn.zip?scope=${scope}`),
  // Circuit de validation, commentaires et signalements (WP-16)
  listSubmissions: (id: string) =>
    apiRequest(`/missions/${id}/submissions`, { schema: typed<SubmissionDto[]>() }),
  submissionPreview: (id: string, kind: SubmissionKind) =>
    apiRequest(`/missions/${id}/submissions/preview?kind=${kind}`, {
      schema: typed<SubmissionPreviewDto>(),
    }),
  submit: (id: string, body: CreateSubmissionRequest) =>
    apiRequest(`/missions/${id}/submissions`, {
      method: 'POST',
      body,
      schema: typed<SubmissionDto>(),
    }),
  withdrawSubmission: (id: string, submissionId: string) =>
    apiRequest(`/missions/${id}/submissions/${submissionId}/withdraw`, {
      method: 'POST',
      body: {},
      schema: typed<SubmissionDto>(),
    }),
  validateSubmission: (id: string, submissionId: string, comment?: string) =>
    apiRequest(`/missions/${id}/submissions/${submissionId}/validate`, {
      method: 'POST',
      body: comment === undefined || comment === '' ? {} : { comment },
      schema: typed<ValidateSubmissionResult>(),
    }),
  submissionDocument: (id: string, submissionId: string) =>
    apiRequest(`/missions/${id}/submissions/${submissionId}/document`, {
      schema: typed<DeliverablesPreviewDto>(),
    }),
  submissionMapping: (id: string, submissionId: string) =>
    apiRequest(`/missions/${id}/submissions/${submissionId}/mapping`, {
      schema: typed<SubmissionMappingDto>(),
    }),
  submissionBpmn: (id: string, submissionId: string, diagram: string) =>
    apiRequest(`/missions/${id}/submissions/${submissionId}/bpmn/${encodeURIComponent(diagram)}`, {
      schema: typed<BpmnDiagramDto>(),
    }),
  submissionElements: (id: string, submissionId: string) =>
    apiRequest(`/missions/${id}/submissions/${submissionId}/elements`, {
      schema: typed<SubmissionElementDto[]>(),
    }),
  submissionDownloadUrl: (id: string, submissionId: string, artifactId: string) =>
    apiRequest(`/missions/${id}/submissions/${submissionId}/exports/${artifactId}/download-url`, {
      schema: typed<PresignedUrlDto>(),
    }),
  startSubmissionExport: (id: string, submissionId: string, format: ExportFormat) =>
    apiRequest(`/missions/${id}/submissions/${submissionId}/exports`, {
      method: 'POST',
      body: { format },
      schema: typed<StartExportResult>(),
    }),
  listComments: (id: string, target?: { targetKind: CommentTargetKind; targetId: string }) =>
    apiRequest(
      `/missions/${id}/comments${
        target === undefined
          ? ''
          : `?targetKind=${target.targetKind}&targetId=${encodeURIComponent(target.targetId)}`
      }`,
      { schema: typed<CommentDto[]>() },
    ),
  createComment: (id: string, body: CreateCommentRequest) =>
    apiRequest(`/missions/${id}/comments`, {
      method: 'POST',
      body,
      schema: typed<CommentDto>(),
    }),
  resolveComment: (id: string, commentId: string, resolved: boolean) =>
    apiRequest(`/missions/${id}/comments/${commentId}/resolve`, {
      method: 'POST',
      body: { resolved },
      schema: typed<CommentDto>(),
    }),
  listNotices: (id: string) =>
    apiRequest(`/missions/${id}/notices`, { schema: typed<NoticeDto[]>() }),
  markNoticesSeen: (id: string, noticeIds: string[]) =>
    apiRequest(`/missions/${id}/notices/seen`, {
      method: 'POST',
      body: { noticeIds },
      schema: typed<{ updated: number }>(),
    }),

  // Maquettes de l'application et refus de la conception (WP-30)
  mockupsOverview: (id: string) =>
    apiRequest(`/missions/${id}/application/mockups`, { schema: typed<MockupsOverviewDto>() }),
  startMockups: (id: string) =>
    apiRequest(`/missions/${id}/application/mockups/runs`, {
      method: 'POST',
      body: {},
      schema: typed<StartMockupsResult>(),
    }),
  mockup: (id: string, screenId: string) =>
    apiRequest(`/missions/${id}/application/mockups/${screenId}`, {
      schema: typed<MockupDocumentDto>(),
    }),
  submissionMockups: (id: string, submissionId: string) =>
    apiRequest(`/missions/${id}/submissions/${submissionId}/mockups`, {
      schema: typed<SubmissionMockupDto[]>(),
    }),
  submissionMockup: (id: string, submissionId: string, screenId: string) =>
    apiRequest(`/missions/${id}/submissions/${submissionId}/mockups/${screenId}`, {
      schema: typed<MockupDocumentDto>(),
    }),
  refuseSubmission: (id: string, submissionId: string, comment: string) =>
    apiRequest(`/missions/${id}/submissions/${submissionId}/refuse`, {
      method: 'POST',
      body: { comment },
      schema: typed<SubmissionDto>(),
    }),

  // Conception de l'application (WP-29)
  appDesign: (id: string) =>
    apiRequest(`/missions/${id}/application`, { schema: typed<AppDesignDto>() }),
  startAppProposal: (id: string) =>
    apiRequest(`/missions/${id}/application/runs`, {
      method: 'POST',
      body: {},
      schema: typed<StartAppProposalResult>(),
    }),
  appHistory: (id: string) =>
    apiRequest(`/missions/${id}/application/history`, { schema: typed<AppVersionDto[]>() }),
  rollbackApp: (id: string, toVersion: number) =>
    apiRequest(`/missions/${id}/application/rollback`, {
      method: 'POST',
      body: { toVersion },
      schema: typed<AppRollbackResult>(),
    }),
  appCascade: (id: string, elementId: string) =>
    apiRequest(`/missions/${id}/application/elements/${elementId}/cascade`, {
      schema: typed<AppCascadeDto>(),
    }),
  decideAppElement: (id: string, elementId: string, decision: AppDecisionRequest) =>
    apiRequest(`/missions/${id}/application/elements/${elementId}/decision`, {
      method: 'POST',
      body: decision,
      schema: typed<AppDecisionResult>(),
    }),
  appDialogue: (id: string) =>
    apiRequest(`/missions/${id}/application/dialogue`, { schema: typed<AppDialogueDto>() }),
  sendAppMessage: (id: string, text: string) =>
    apiRequest(`/missions/${id}/application/dialogue/messages`, {
      method: 'POST',
      body: { text },
      schema: typed<SendAppMessageResult>(),
    }),
  regenerateAppProposal: (id: string, proposalId: string) =>
    apiRequest(`/missions/${id}/application/dialogue/proposals/${proposalId}/regenerate`, {
      method: 'POST',
      body: {},
      schema: typed<SendAppMessageResult>(),
    }),
  appProposal: (id: string, proposalId: string) =>
    apiRequest(`/missions/${id}/application/proposals/${proposalId}`, {
      schema: typed<AppProposalDto>(),
    }),
  applyAppProposal: (id: string, proposalId: string) =>
    apiRequest(`/missions/${id}/application/proposals/${proposalId}/apply`, {
      method: 'POST',
      body: {},
      schema: typed<ApplyAppProposalResult>(),
    }),
  discardAppProposal: (id: string, proposalId: string) =>
    apiRequest(`/missions/${id}/application/proposals/${proposalId}/discard`, {
      method: 'POST',
      body: {},
      schema: typed<AppProposalDto>(),
    }),

  // Notifications du compte
  listNotifications: () => apiRequest('/notifications', { schema: typed<NotificationDto[]>() }),
  readNotifications: (ids?: string[]) =>
    apiRequest('/notifications/read', {
      method: 'POST',
      body: ids === undefined ? {} : { ids },
      schema: typed<{ updated: number }>(),
    }),
};
