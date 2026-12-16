export type BuyerEvent = {
  id: string;
  at: string;
  kind: 'FIRST' | 'TRADE' | 'AWARD' | 'SOURCE' | 'ACCESS' | 'CONTACT' | 'DEMAND' | 'REVIEW' | 'FEEDBACK';
  text: string;
  url?: string;
  product?: string;
};
export type BuyerMemory = {
  country: string;
  name: string;
  registration?: string;
  firstSeen: string;
  lastSeen: string;
  events: BuyerEvent[];
};

export type PriorityTier = 'A' | 'B' | 'C';
export type OpportunityStage = 'QUALIFIED_REVIEW' | 'ACTIONABLE_OUTREACH' | 'ACTIVE_INVESTIGATION' | 'WATCH_ONLY';
export type BuyerArchetype = 'TENDER_OWNER' | 'TIER1_BIDDER_WINNER' | 'COMPONENT_IMPORTER' | 'LOCAL_INTEGRATOR' | 'DIRECT_BUYER';

export type DecisionMakerLead = {
  name: string;
  role: string;
  tier: 'SIGNER' | 'EXECUTIVE' | 'PROCUREMENT' | 'TECHNICAL' | 'DEPARTMENT';
  authorityStatus: string;
  contact?: string;
  sourceUrl: string;
};

export type VerifiedContactChannel = {
  kind: 'NAMED_EMAIL' | 'DEPARTMENT_EMAIL' | 'CORPORATE_EMAIL' | 'WEBMAIL_PUBLIC' | 'PHONE' | 'PORTAL' | 'PROJECT_RESTRICTED';
  value: string;
  mx?: 'FOUND' | 'MISSING' | 'UNKNOWN';
  permittedForOutreach: boolean;
  note: string;
  sourceUrl: string;
};

export type FollowUpMilestone = {
  when: string;
  stage: string;
  objective: string;
};

export type OutreachStrategy = {
  entryAngle: string;
  verifyFirst: string[];
  recommendedChannel: string;
  avoidChannels: string[];
  firstTouchOutline: string;
  followUpMilestones: FollowUpMilestone[];
};

export type DemandSnapshot = {
  openTenderCount: number;
  nearestDeadline?: string;
  estimatedVolume?: string;
  bundledPackage?: boolean;
  domesticOnly?: boolean;
  linkedMarketNoticeRefs?: string[];
};

export type PurchaseCheck = {
  product: string;
  sourcing: string;
  access: string;
  authority: string;
  contact: string;
  timing: string;
  next: string;
  reviewAt: string;
  status: 'RESEARCH' | 'REVIEW';
  sources: { url: string; note: string }[];
  priorityTier?: PriorityTier;
  priorityScore?: number;
  priorityReasons?: string[];
  opportunityStage?: OpportunityStage;
  buyerArchetype?: BuyerArchetype;
  demandSummary?: DemandSnapshot;
  decisionMakers?: DecisionMakerLead[];
  verifiedChannels?: VerifiedContactChannel[];
  outreachStrategy?: OutreachStrategy;
};

export type BuyerFile = {
  checks?: PurchaseCheck[];
  id: string;
  revision: number;
  basis: string;
  name: string;
  country: string;
  registration?: string;
  customerId?: string;
  firstSeen: string;
  lastSeen: string;
  status: 'DUE' | 'WATCH' | 'DEFERRED' | 'HOLD';
  reviewAt: string | null;
  suggestedReviewAt?: string;
  why: string;
  next: string;
  value: string;
  missing: string[];
  products: string[];
  sources: string[];
  suppliers: string[];
  contacts: string[];
  evidence: { url: string; title: string }[];
  events: BuyerEvent[];
};

export type BuyerOpportunityFunnel = {
  qualifiedReview: number;
  actionableOutreach: number;
  activeInvestigation: number;
  watchOnly: number;
  tierA: number;
  tierB: number;
  tierC: number;
};

export type BuyerFilePage = {
  totalDue?: number;
  tomorrow?: string;
  funnel?: BuyerOpportunityFunnel;
  items: BuyerFile[];
  total: number;
  due: number;
  held: number;
  offset: number;
  nextOffset: number | null;
};

export type BuyerReviewRequest = {
  id: string;
  revision: number;
  basis: string;
  action: 'REVIEWED' | 'DEFER';
  note?: string;
  reviewAt?: string;
};
