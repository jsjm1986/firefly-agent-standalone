/** @firefly/domain 集中导出。 */
export { AppError } from './errors.js';
export * as tradeCore from './trade/index.js';
export { accountAction, accountQueues } from './queue/account-queue.js';
export type { AccountActionInput } from './queue/account-queue.js';
export { domainKey, intakeRows, addMemory } from './intake/customer-intake.js';
export type { IntakeRow, IntakeCustomer, MemoryEntry } from './intake/customer-intake.js';
export * from './market/market-scope.js';
export * from './research/research-origin.js';
export { buyerSite } from './intelligence/notice-review.js';
export { reviewPublicPages, differentEntity, isDealerListing } from './research/source-check.js';
export { sourceDate } from './research/source-date.js';
export * from './directory/integration-directory.js';
export type { PublicResearchEvidence } from './gateways/model-gateway.js';
export {
  createPublicProcurement,
  procurementStage,
  nationalProcurementProvider,
  supportsPublicProcurement,
} from './intelligence/public-procurement.js';
export type { ProcurementLookup, ProcurementNotice, ProcurementScope } from './intelligence/public-procurement.js';
export { createTradeIntelligence } from './intelligence/trade-intelligence.js';
export type { TradeIntelligenceClient, TradeIntelligenceOptions, TradeSeries, TradeSnapshot } from './intelligence/trade-intelligence.js';
export { hashPassword, verifyPassword } from './auth/password.js';
export * as schemas from './schemas/index.js';
export {
  ModelProviderError,
  providerHttpError,
  providerOutputError,
  providerTransportError,
  shouldFallbackModelProvider,
  isModelQuotaExhausted,
  redactSecrets,
} from './gateways/model-provider-error.js';
export type * from './gateways/model-gateway.js';
export { FakeModelGateway } from './gateways/fake-model-gateway.js';
export {
  OpenAiModelGateway,
  OpenAIModelGateway,
  deepSeekCompatibleSchema,
  extractOutputText,
  collectSourceUrls,
  collectResearchEvidence,
  normalizeUrl,
  normalizeDomain,
  normalizeName,
  buyerLegalNameKey,
} from './gateways/openai-model-gateway.js';
export { HybridModelGateway } from './gateways/hybrid-model-gateway.js';
export type { FallbackNotice, HybridModelGatewayOptions, HybridModelGatewayStatus } from './gateways/hybrid-model-gateway.js';
export { ConversationScreenshotParser } from './gateways/conversation-screenshot-parser.js';
export type { ScreenshotParseInput, ScreenshotParseResult, ScreenshotMessage } from './gateways/conversation-screenshot-parser.js';
export { parseDocument } from './source/document-parser.js';
export type { ParseDocumentInput, ParsedDocument } from './source/document-parser.js';
export { SafeWebsiteSourceFetcher, assertPublicHttpUrl, isPrivateAddress, htmlToText } from './source/website-fetcher.js';
export type { WebsiteFetchResult } from './source/website-fetcher.js';
export {
  OpenAISourceContentExtractor,
  FallbackSourceContentExtractor,
  DisabledSourceContentExtractor,
} from './source/content-extractor.js';
export type { SourceContentExtractor, ExtractInput, ExtractResult } from './source/content-extractor.js';
export { seedAnboDemo, buildAnboDemoLeads } from './demo/anbo-demo.js';
export type { AnboDemoRepository, DemoPrincipal, DemoRecord } from './demo/anbo-demo.js';
export {
  isAnboSpace,
  privateCase,
  caseWorkspace,
  glassInsulatorArchiveScope,
  industryReference,
  caseOriginals,
  companyMedia,
  referenceBuyers,
  referenceMarket,
  prepareAnbo,
  connectTrainingCase,
} from './demo/anbo-reference.js';
export type { AnboReferenceRepository, AnboPrincipal } from './demo/anbo-reference.js';
export * from './state-machines/index.js';
export * from './assessment/trade-capability.js';

export { buyerTypeIsUnverified, buyerTypeMatches } from './market/buyer-segments.js';

export type * from './intelligence/award-types.js';
export { checkMailDomains, departmentCards, linkedContactFindings, sharedMailbox } from './research/procurement-research.js';
export { inspectSourcing, registrationWarning } from './research/sourcing-signals.js';
export { parseVietnamAwardPages, vietnamArchiveLinks } from './intelligence/vietnam-awards.js';
export { analyzeTenderQuantities, analyzeTenderScopeAndConditions } from './intelligence/tender-analyzer.js';
export type {
  TenderQuantityLine,
  TenderQuantitySummary,
  TenderConditionGate,
  TenderConditionHit,
  TenderScopeAnalysis,
} from './intelligence/tender-analyzer.js';
export { publicSubpage } from './source/website-fetcher.js';
export { gradeRole, directoryPage, historicalPage } from './research/procurement-authority.js';

export { parsePurchaseImport } from './intelligence/purchase-import.js';

export { commercialShipments } from './intelligence/commercial-shipments.js';
export { renderTradeDocumentPdf } from './trade/document-pdf.js';
export type { TradeDocumentPdfInput } from './trade/document-pdf.js';
export { probeBuyerAuthoritativeSources, isStrongNameMatch, cleanDomainHost } from './intelligence/buyer-authority.js';
export type {
  BuyerDnsResolver,
  BuyerWebsiteReader,
  BuyerAuthorityProbeOptions,
  BuyerAuthorityProbeResult,
} from './intelligence/buyer-authority.js';
export {
  validateExtractedContacts,
  phonesEquivalent,
  dedupePhonesByEquivalence,
  prefilterHasContactSignals,
  compressPageForExtraction,
  isMaskedOrFormatDocEmail,
  filterTemplateResidueEmails,
  mergeProspectContacts,
} from './intelligence/contact-extraction.js';
export type { BuyerContactExtractor, RawExtractedContact, ValidatedExtractedContact } from './intelligence/contact-extraction.js';
export {
  buildGlobalDiscoveryPlan,
  harvestGlobalBuyerSeeds,
  verifyDiscoveryLeadsWithAuthority,
} from './intelligence/global-buyer-discovery.js';
export type {
  GlobalDiscoveryChannelKey,
  GlobalDiscoveryPlanInput,
  GlobalDiscoveryPlan,
  GlobalBuyerSeed,
  GlobalDiscoveryCoverageItem,
  GlobalSeedHarvestResult,
  LeadAuthorityVerification,
} from './intelligence/global-buyer-discovery.js';
export { createDeepSeekWebTools } from './intelligence/deepseek-search.js';
export type { DeepSeekSearchResultItem, DeepSeekWebQueryPack, DeepSeekWebTools } from './intelligence/deepseek-search.js';
export {
  applyAiBlueprintToFrontier,
  buildNegativeExcludedQuery,
  buildSnowballSlice,
  deepEnrichFrontierProspect,
  executeFrontierExplorationRound,
  initializeDiscoveryFrontier,
  makeFrontierKey,
  shouldAutoSpawnContactInvestigation,
  CONTACT_INVESTIGATION_MIN_SCORE,
  type ExecuteFrontierRoundOptions,
  type ExecuteFrontierRoundResult,
} from './intelligence/discovery-frontier.js';
export {
  buyerUtcOffsetHours,
  isBuyerWorkHours,
  nextBuyerWorkSlot,
  effectiveDailySendCap,
  randomSendIntervalSec,
  hourlyUsage,
  HOURLY_MAILBOX_CAP,
  HOURLY_DOMAIN_CAP,
  BOUNCE_ROLLING_WINDOW,
  BOUNCE_WARN_PCT,
  BOUNCE_STOP_PCT,
  evaluateBounceCircuit,
  classifyInboundIntent,
  requestsNoContact,
  stripQuotedLines,
  catalogMatches,
  promisesAttachment,
  quoteGap,
  prefillQuoteFromRfq,
  appendComplianceFooter,
} from './outreach/delivery-policy.js';
export type { InboundIntentKind, InboundIntentResult } from './outreach/delivery-policy.js';

export { siteLookup, type SiteLookup } from './intelligence/buyer-sites.js';
export { supplierSelectionTerms } from './intelligence/supplier-selection.js';
