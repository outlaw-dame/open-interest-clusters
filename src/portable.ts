// Runtime-neutral entry point (package subpath "./portable"). Re-exports only, no code of its own.
// Everything here is the same function or type as the root export, taken from modules whose static
// import graph names no Node built-in. tests/portable-subpaths.test.ts enforces that.

export {
  RECOMMENDATION_INTEREST_ACTIONS,
  RECOMMENDATION_INTEREST_POLARITIES,
  RECOMMENDATION_INTEREST_PRIVACY_BOUNDARIES,
  RECOMMENDATION_INTEREST_TARGET_KINDS,
  type RecommendationInterestAction,
  type RecommendationInterestEvidence,
  type RecommendationInterestPolarity,
  type RecommendationInterestPrivacyBoundary,
  type RecommendationInterestSignal,
  type RecommendationInterestSignalFromSourceInput,
  type RecommendationInterestSignalInput,
  type RecommendationInterestTarget,
  type RecommendationInterestTargetKind,
  createRecommendationInterestSignalFromSource,
  isRecommendationInterestSignal,
  normalizeRecommendationInterestSignal
} from "./recommendation/interest-signal.js";

export {
  RECOMMENDATION_CATALOG_ENTITY_SOURCES,
  RECOMMENDATION_CATALOG_POPULARITY_TIERS,
  RECOMMENDATION_CATALOG_SCHEMA_VERSION,
  RECOMMENDATION_CATALOG_TOPIC_KINDS,
  RECOMMENDATION_HASHTAG_FOLLOW_PLAN_SCHEMA_VERSION,
  RECOMMENDATION_ONBOARDING_SELECTION_SCHEMA_VERSION,
  RECOMMENDATION_PREFERENCE_STORAGE_TARGETS,
  type RecommendationCanonicalTag,
  type RecommendationCatalog,
  type RecommendationCatalogEntityRef,
  type RecommendationCatalogEntitySource,
  type RecommendationCatalogPopularityTier,
  type RecommendationCatalogTopic,
  type RecommendationCatalogTopicKind,
  type RecommendationHashtagFollowPlan,
  type RecommendationHashtagFollowPlanInput,
  type RecommendationOnboardingSelectionInput,
  type RecommendationOnboardingSelectionRecord,
  type RecommendationPreferenceStorageTarget,
  createRecommendationHashtagFollowPlan,
  createRecommendationOnboardingSelection,
  findRecommendationCanonicalTag,
  findRecommendationCatalogTopic,
  normalizeRecommendationCatalog,
  resolveRecommendationCanonicalTagForHashtag
} from "./recommendation/catalog.js";

export {
  type RecommendationCatalogIndex,
  type RecommendationCatalogIndexOptions,
  type RecommendationCatalogTagTokenCollision,
  createRecommendationCatalogIndex,
  findRecommendationCanonicalTagInIndex,
  findRecommendationCatalogTopicInIndex,
  resolveRecommendationCanonicalTagFromIndex,
  resolveRecommendationCatalogEntityFromIndex
} from "./recommendation/catalog-index.js";

export {
  RECOMMENDATION_GLOBAL_CATALOG_ID,
  RECOMMENDATION_GLOBAL_CATALOG_LOCALE,
  RECOMMENDATION_GLOBAL_CATALOG_V1
} from "./recommendation/global-catalog.js";

export {
  RECOMMENDATION_ONBOARDING_PROFILE_SEED_SCHEMA_VERSION,
  type RecommendationOnboardingProfileSeedInput,
  type RecommendationOnboardingProfileSeedResult,
  type RecommendationOnboardingSignalBuild,
  buildRecommendationOnboardingSignals,
  createRecommendationOnboardingProfileSeed
} from "./recommendation/onboarding-profile-seed.js";

export {
  RECOMMENDATION_ONBOARDING_PROFILE_BOOTSTRAP_SCHEMA_VERSION,
  type RecommendationOnboardingProfileBootstrapInput,
  type RecommendationOnboardingProfileBootstrapPersistenceOptions,
  type RecommendationOnboardingProfileBootstrapResult,
  bootstrapRecommendationProfileFromOnboarding
} from "./recommendation/onboarding-profile-bootstrap.js";

export {
  type RecommendationFirstSessionEligibilityContext,
  type RecommendationFirstSessionEligibilityEvaluator,
  type RecommendationFirstSessionOrchestrator,
  type RecommendationFirstSessionOrchestratorOptions,
  type RecommendationFirstSessionRecommendation,
  type RecommendationFirstSessionRequest,
  type RecommendationFirstSessionResult,
  createRecommendationFirstSessionOrchestrator
} from "./recommendation/first-session-orchestrator.js";

export {
  RECOMMENDATION_COLD_START_LANGUAGE_COMPATIBILITY,
  RECOMMENDATION_COLD_START_SOURCE_FAILURE_CODES,
  type RecommendationColdStartCandidateGenerationInput,
  type RecommendationColdStartCandidateGenerationResult,
  type RecommendationColdStartCandidateSignals,
  type RecommendationColdStartGeneratedCandidate,
  type RecommendationColdStartLanguageCompatibility,
  type RecommendationColdStartMatchFeatures,
  type RecommendationColdStartMatchedProfileTarget,
  type RecommendationColdStartSourceFailure,
  type RecommendationColdStartSourceFailureCode,
  generateRecommendationColdStartCandidates
} from "./recommendation/cold-start-candidate-generation.js";

export {
  type RecommendationColdStartScoringCandidate,
  type RecommendationColdStartScoringFeatureResolver,
  type RecommendationColdStartScoringFeatureSet,
  type RecommendationColdStartScoringInputBuilderOptions,
  type RecommendationColdStartScoringInputContext,
  type RecommendationColdStartScoringInputResult,
  type RecommendationColdStartScoringResolverContext,
  buildColdStartScoringInput
} from "./recommendation/cold-start-scoring-input-builder.js";

export {
  type InMemoryRecommendationProfileStoreOptions,
  RECOMMENDATION_PROFILE_SCHEMA_VERSION,
  type RecommendationProfileEntry,
  type RecommendationProfileSignalIngestInput,
  type RecommendationProfileSignalIngestResult,
  type RecommendationProfileSnapshot,
  type RecommendationProfileStore,
  createInMemoryRecommendationProfileStore
} from "./recommendation/profile-store.js";

export {
  DEFAULT_RECOMMENDATION_PROFILE_SUBJECT_KEY_NAMESPACE,
  type HardenedRecommendationProfilePersistenceDeleteInput,
  type HardenedRecommendationProfilePersistenceReadInput,
  type HardenedRecommendationProfilePersistenceWriteInput,
  type HardenedRecommendationProfilePersistenceWriteResult,
  RECOMMENDATION_PROFILE_PERSISTENCE_STORAGE_TARGETS,
  RECOMMENDATION_PROFILE_PERSISTENCE_VERIFICATION_CONSISTENCIES,
  RECOMMENDATION_PROFILE_STORE_RECORD_SCHEMA_VERSION,
  RECOMMENDATION_PROFILE_SUBJECT_KEY_PREFIX,
  type RecommendationProfilePersistenceAdapter,
  type RecommendationProfilePersistenceConsentInput,
  type RecommendationProfilePersistenceDeleteInput,
  RecommendationProfilePersistenceError,
  type RecommendationProfilePersistenceOperation,
  type RecommendationProfilePersistenceReadInput,
  type RecommendationProfilePersistenceReasonCode,
  type RecommendationProfilePersistenceStorageTarget,
  type RecommendationProfilePersistenceVerificationConsistency,
  type RecommendationProfilePersistenceWriteInput,
  type RecommendationProfileStoreRecord,
  type RecommendationProfileStoreRecordInput,
  type RecommendationProfileStoreRecordParseOptions,
  type RecommendationProfileSubjectKeyInput,
  assertRecommendationProfilePersistenceAdapter,
  assertValidRecommendationProfileSubjectId,
  assertValidRecommendationProfileSubjectKey,
  createEmptyRecommendationProfileSnapshot,
  createRecommendationProfileStoreRecord,
  createRecommendationProfileSubjectKey,
  deleteRecommendationProfileStoreRecord,
  deleteRecommendationProfileStoreRecordSafely,
  deserializeRecommendationProfileStoreRecord,
  normalizeRecommendationProfileSnapshot,
  normalizeRecommendationProfileStoreRecord,
  readRecommendationProfileStoreRecord,
  readRecommendationProfileStoreRecordSafely,
  serializeRecommendationProfileStoreRecord,
  writeRecommendationProfileStoreRecord,
  writeRecommendationProfileStoreRecordSafely
} from "./recommendation/profile-store-persistence.js";

export {
  RECOMMENDATION_STATE_DOMAINS,
  RECOMMENDATION_STATE_PERSISTENCE_MODES,
  RECOMMENDATION_STATE_PLACEMENT_REASONS,
  type RecommendationStateDomain,
  type RecommendationStateDomainMetadata,
  type RecommendationStatePersistenceMode,
  type RecommendationStatePlacementEvaluation,
  type RecommendationStatePlacementReason,
  type RecommendationStateStorageAdapterManifest,
  type RecommendationStateStorageManifestEvaluation,
  assertRecommendationStateStorageManifest,
  evaluateRecommendationStatePlacement,
  evaluateRecommendationStateStorageManifest,
  getRecommendationStateDomainMetadata,
  isRecommendationStateDomain,
  normalizeRecommendationStateStorageAdapterManifest
} from "./recommendation/state-placement-policy.js";

export {
  RECOMMENDATION_STORAGE_AUTHORITIES,
  RECOMMENDATION_STORAGE_AUTHORITY_REASONS,
  type RecommendationProcessingBoundary,
  type RecommendationStorageAuthority,
  type RecommendationStorageAuthorityEvaluation,
  type RecommendationStorageAuthorityEvaluationInput,
  type RecommendationStorageAuthorityReason,
  evaluateRecommendationStorageAuthority,
  inferLegacyRecommendationStorageAuthority,
  isRecommendationProcessingBoundary,
  isRecommendationStorageAuthority
} from "./recommendation/storage-authority.js";

export {
  type PrivacySafeRecommendationConsentEvent,
  RECOMMENDATION_ACCESS_BASES,
  RECOMMENDATION_DATA_USES,
  RECOMMENDATION_DERIVED_DATA_TARGETS,
  RECOMMENDATION_PROTOCOLS,
  RECOMMENDATION_SOURCE_VISIBILITIES,
  type RecommendationAccessBasis,
  type RecommendationConsentDecision,
  type RecommendationConsentEvaluation,
  type RecommendationConsentPolicy,
  type RecommendationConsentReasonCode,
  type RecommendationConsentRequest,
  type RecommendationDataUse,
  type RecommendationDerivedDataDeletionIntent,
  type RecommendationDerivedDataTarget,
  type RecommendationProtocol,
  type RecommendationSourceVisibility,
  createRecommendationDerivedDataDeletionIntent,
  evaluateRecommendationConsent,
  markRecommendationConsentForDeletion
} from "./recommendation/consent.js";

export {
  RecommendationConsentAuditError,
  type RecommendationConsentAuditFailureMode,
  type RecommendationConsentAuditSink,
  RecommendationConsentDeniedError,
  type RecommendationConsentEnforcementOptions,
  type RecommendationDerivedDataDeleter,
  RecommendationDerivedDataDeletionError,
  type RecommendationDerivedDataDeletionResult,
  executeRecommendationDerivedDataDeletion,
  requireRecommendationConsent,
  withRecommendationConsent
} from "./recommendation/consent-enforcement.js";

export {
  RECOMMENDATION_CANDIDATE_AVAILABILITY_STATES,
  RECOMMENDATION_CANDIDATE_KINDS,
  RECOMMENDATION_CANDIDATE_PROVENANCE_KINDS,
  RECOMMENDATION_CANDIDATE_VERIFICATION_STATES,
  type RecommendationCandidate,
  type RecommendationCandidateAvailabilityState,
  type RecommendationCandidateIdentityInput,
  type RecommendationCandidateKind,
  type RecommendationCandidateMetadata,
  type RecommendationCandidateProvenance,
  type RecommendationCandidateProvenanceKind,
  type RecommendationCandidateVerification,
  type RecommendationCandidateVerificationState,
  createRecommendationCandidateId,
  normalizeRecommendationCandidate,
  normalizeRecommendationCandidateMetadata,
  normalizeRecommendationCandidateProvenance,
  normalizeRecommendationCandidateSet,
  normalizeRecommendationCandidateVerification
} from "./recommendation/candidate-domain.js";

export {
  RECOMMENDATION_CANDIDATE_ELIGIBILITY_REASON_CODES,
  RECOMMENDATION_RESOLVED_ACCOUNT_POLICY_RESTRICTIONS,
  type RecommendationAccountCandidateEligibilityEvidence,
  type RecommendationCandidateEligibilityEvidence,
  type RecommendationCandidateEligibilityInput,
  type RecommendationCandidateEligibilityReasonCode,
  type RecommendationCandidateEligibilityResult,
  type RecommendationCandidatePolicyEvaluationContext,
  type RecommendationCandidatePolicyGate,
  type RecommendationCandidateProviderPolicyEvaluator,
  type RecommendationCandidateViewerSafetyEvaluator,
  type RecommendationCandidateViewerSafetyGate,
  type RecommendationCommunityCandidateEligibilityEvidence,
  type RecommendationFeedCandidateEligibilityEvidence,
  type RecommendationHashtagCandidateEligibilityEvidence,
  type RecommendationInstanceCandidateEligibilityEvidence,
  type RecommendationLabelerCandidateEligibilityEvidence,
  type RecommendationListCandidateEligibilityEvidence,
  type RecommendationPostCandidateEligibilityEvidence,
  type RecommendationResolvedAccountPolicyEvaluator,
  type RecommendationResolvedAccountPolicyGate,
  type RecommendationResolvedAccountPolicyRestriction,
  type RecommendationStarterPackCandidateEligibilityEvidence,
  type RecommendationTopicCandidateEligibilityEvidence,
  evaluateRecommendationCandidateEligibility
} from "./recommendation/candidate-eligibility.js";

export {
  RECOMMENDATION_ACCOUNT_MAX_INACTIVITY_DAYS,
  type RecommendationAccountEligibilityReason,
  type RecommendationAccountEligibilityResult,
  type RecommendationAccountProfile,
  type RecommendationAccountProfileResolver,
  evaluateRecommendationAccountEligibility
} from "./recommendation/account-recommendation-eligibility.js";

export {
  type BanditArmState,
  type BanditUpdateOptions,
  type FeedbackEventType,
  applyFeedbackEvent,
  createBanditArmState,
  decayBanditState,
  getBanditObservationCount,
  getBanditPreference,
  scoreBanditState
} from "./scoring/bandit.js";

export {
  type ProtocolContext,
  type RankingContext,
  type TimeBucket,
  type TimelineKind,
  contextKey,
  contextualArmKey,
  createRankingContext,
  getTimeBucket
} from "./scoring/context.js";

export {
  ContextualBanditStore
} from "./scoring/contextual-store.js";

export {
  type HybridScoreInput,
  type HybridScoreResult,
  hybridScore
} from "./scoring/hybrid.js";

export {
  type MultiObjectiveRankResult,
  type MultiObjectiveWeights,
  type RankedCluster,
  rerankMultiObjective
} from "./scoring/multi-objective.js";

export {
  type RewardNormalizationOptions,
  applyDecay,
  normalizeScore
} from "./scoring/reward-normalization.js";

export {
  SessionBandit
} from "./scoring/session.js";

export {
  type CandidateServingRequest,
  type CandidateServingResponse,
  type ServedCandidate,
  serveCandidates
} from "./serving/candidates.js";

export {
  MAX_RECOMMENDATION_STRUCTURED_EXPLANATION_SOURCES,
  MAX_RECOMMENDATION_STRUCTURED_EXPLANATION_TARGETS,
  RECOMMENDATION_STRUCTURED_EXPLANATION_REASON_CODES,
  RECOMMENDATION_STRUCTURED_EXPLANATION_SCHEMA_VERSION,
  RECOMMENDATION_STRUCTURED_EXPLANATION_SCORE_COMPONENTS,
  type RecommendationStructuredExplanation,
  type RecommendationStructuredExplanationInput,
  type RecommendationStructuredExplanationReasonCode,
  type RecommendationStructuredExplanationScoreComponent,
  type RecommendationStructuredExplanationScoreEntry,
  type RecommendationStructuredExplanationSource,
  type RecommendationStructuredExplanationTarget,
  createRecommendationStructuredExplanation,
  normalizeRecommendationStructuredExplanation
} from "./recommendation/structured-explanation.js";

export {
  RECOMMENDATION_ONBOARDING_WITHDRAWAL_REASONS,
  type RecommendationOnboardingCandidateReportInput,
  type RecommendationOnboardingCandidateReportResult,
  type RecommendationOnboardingCandidateReportResultWithEvidence,
  type RecommendationOnboardingLifecycle,
  type RecommendationOnboardingLifecycleOptions,
  type RecommendationOnboardingLifecycleWithCandidateEvents,
  type RecommendationOnboardingPlanAssessmentInput,
  type RecommendationOnboardingRefreshInput,
  type RecommendationOnboardingRefreshResult,
  type RecommendationOnboardingRefreshResultWithSetExclusions,
  type RecommendationOnboardingSelectionChangeInput,
  type RecommendationOnboardingSelectionChangeResult,
  type RecommendationOnboardingWithdrawalInput,
  type RecommendationOnboardingWithdrawalReason,
  createRecommendationOnboardingLifecycle
} from "./recommendation/onboarding-lifecycle.js";

export {
  DEFAULT_RECOMMENDATION_CANDIDATE_EVENT_RETENTION_MS,
  MAX_RECOMMENDATION_CANDIDATE_EVENT_RETENTION_MS,
  MAX_RECOMMENDATION_CANDIDATE_SET_EXCLUSION_RETENTION_MS,
  RECOMMENDATION_CANDIDATE_EVENT_RECORD_SCHEMA_VERSION,
  RECOMMENDATION_CANDIDATE_EVENT_STATE_DOMAIN,
  type RecommendationCandidateEventCompareAndSetCheck,
  RecommendationCandidateEventConflictError,
  type RecommendationCandidateEventRecord,
  type RecommendationCandidateEventStore,
  type RecommendationCandidateEventStoreLimits,
  type RecommendationStoredCandidateEvent,
  assertRecommendationCandidateEventStore,
  buildRecommendationCandidateEventRecord,
  checkRecommendationCandidateEventStoreCompareAndSet,
  createInMemoryRecommendationCandidateEventStore,
  createRecommendationCandidateEventDeletionInvalidator,
  mergeRecommendationCandidateEventEntries,
  normalizeRecommendationCandidateEventStoreLimits,
  readRecommendationCandidateEventRecord,
  recommendationCandidateEventRecordDigest,
  selectNewRecommendationCandidateEvents
} from "./recommendation/candidate-event-store.js";

export {
  MAX_RECOMMENDATION_DEVICE_RECORD_BYTES,
  RecommendationDeviceRecordConflictError,
  type RecommendationDeviceRecordStore,
  type RecommendationDeviceSubjectExport,
  assertRecommendationDeviceRecordKey,
  assertRecommendationDeviceRecordValue,
  assertRecommendationDeviceStoreManifest,
  createInMemoryRecommendationDeviceRecordStore,
  createRecommendationDeviceCandidateEventStore,
  createRecommendationDeviceEventKey,
  createRecommendationDeviceProfilePersistenceAdapter,
  exportRecommendationDeviceSubjectData
} from "./recommendation/device-record-store.js";

export {
  DEFAULT_RECOMMENDATION_EVIDENCE_ATTESTATION_MAX_AGE_MS,
  MAX_RECOMMENDATION_EVIDENCE_ATTESTATIONS_PER_CALL,
  MAX_RECOMMENDATION_EVIDENCE_ATTESTATION_MAX_AGE_MS,
  MAX_RECOMMENDATION_EVIDENCE_ATTESTATION_SOURCE_IDS,
  RECOMMENDATION_EVIDENCE_ATTESTATION_MECHANISMS,
  RECOMMENDATION_EVIDENCE_ATTESTATION_SCHEMA_VERSION,
  type RecommendationAttestationEvidenceVerifierOptions,
  type RecommendationEvidenceAttestation,
  type RecommendationEvidenceAttestationInput,
  type RecommendationEvidenceAttestationMechanism,
  type RecommendationEvidenceAttestationPolicyOptions,
  type RecommendationEvidenceAttestationProof,
  type RecommendationEvidenceAttestationRejection,
  type RecommendationEvidenceAttestationRequirement,
  type RecommendationEvidenceAttestationResult,
  type RecommendationEvidenceVerificationOptions,
  assertRecommendationEvidenceAttestationList,
  createRecommendationAttestationEvidenceVerifier,
  createRecommendationEvidenceAttestation,
  evaluateRecommendationEvidenceAttestation,
  isIssuedRecommendationEvidenceAttestation,
  normalizeRecommendationEvidenceVerificationOptions,
  recommendationEvidenceAttestationProof,
  recommendationEvidenceAttestationSourceIds,
  recommendationEvidenceContentDigest
} from "./recommendation/evidence-attestation.js";

export {
  type RecommendationCuratedAccountSetChangeInput,
  type RecommendationCuratedAccountSetChangeReport,
  type RecommendationCuratedAccountSetFreshRead,
  diffRecommendationCuratedAccountSet
} from "./recommendation/curated-account-set-change-diff.js";

export {
  RECOMMENDATION_HTTP_SIGNATURE_ALGORITHMS,
  RECOMMENDATION_HTTP_SIGNATURE_FAILURES,
  RECOMMENDATION_HTTP_SIGNATURE_STANDARDS,
  type RecommendationHttpSignatureAlgorithm,
  type RecommendationHttpSignatureFailure,
  type RecommendationHttpSignatureKeyRequest,
  type RecommendationHttpSignatureMessage,
  type RecommendationHttpSignatureNonceInfo,
  type RecommendationHttpSignaturePolicy,
  type RecommendationHttpSignatureKeyObjectLike,
  type RecommendationHttpSignatureResolvedKey,
  type RecommendationHttpSignatureResult,
  type RecommendationHttpSignatureStandard,
  type RecommendationHttpSignatureVerified,
  verifyRecommendationHttpMessageSignature
} from "./recommendation/http-message-signature.js";

export {
  type CryptoEcdsaCurve,
  type CryptoHashAlgorithm,
  type CryptoMaybePromise,
  type CryptoProvider,
  CryptoProviderError,
  type CryptoProviderErrorCode,
  type CryptoPublicKey,
  type CryptoPublicKeyInput,
  type CryptoSignatureAlgorithm,
  guardCryptoProvider
} from "./runtime/crypto-provider.js";

export {
  type WebCryptoProviderOptions,
  createWebCryptoProvider
} from "./runtime/crypto-provider-webcrypto.js";

export {
  bytesToHex,
  sha256Bytes,
  sha256Fingerprint,
  sha256FingerprintAsync,
  sha256Hex,
  sha256HexAsync
} from "./runtime/hash.js";
