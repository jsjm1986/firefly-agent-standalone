import type { TradeAssessmentBriefSummary } from './trade-assessment.js';
import type { MarketPortfolioPriority, MarketPortfolioSource, MarketRolloutMode } from './discovery-frontier.js';

/** 工作区的当前业务依据。原文和待复核项不能混入已核准事实。 */
export type EnterpriseBrief = {
  company: { id: string; name: string; industry?: string };
  profileVersion: number | null;
  sourceCount: number;
  queueCounts: Record<string, number>;
  questions: Array<{ question: string; impact: string; status: string; threadId: string; runId: string; revisitAt: string }>;
  pendingCount: number;
  confirmedCount: number;
  products: Array<{
    name: string;
    confirmed: boolean;
    uses: string[];
    ready: boolean;
    pending: number;
    readiness?: { research: boolean; matching: boolean; outreach: boolean; quotation: boolean; missing: string[]; next: string };
  }>;
  markets: Array<{
    reportId: string;
    product: string;
    country: string;
    code: string;
    date: string;
    mode: string;
    selected: boolean;
    reason?: string;
    targetId?: string;
  }>;
  factSamples: Array<{
    id: string;
    text: string;
    product?: string;
    category: string;
    sourceId: string;
    source: string;
    excerpt: string;
    ordinal?: number;
    expiresOn?: string;
    sensitive: boolean;
  }>;
  opportunities: Array<{
    id: string;
    customerId: string;
    customer: string;
    title: string;
    next: string;
    due: string;
    status: string;
    confirmed: boolean;
  }>;
  counts: { customers: number; followUps: number; replies: number; opportunities: number; dueDeals: number };
  leads: Array<{ product: string; country: string; jobId: string; date: string; simulated: boolean; count: number }>;
  hints: { buyers: string[]; pastMarkets: string[]; gaps: string[]; boundaries: string[] };
  assessment?: TradeAssessmentBriefSummary | null;
  marketPortfolio?: {
    rolloutMode: MarketRolloutMode;
    focusRegions: string[];
    activeCount: number;
    pausedCount: number;
    excludedCount: number;
    activeCountries: Array<{
      code: string;
      name: string;
      priority: MarketPortfolioPriority;
      source: MarketPortfolioSource;
    }>;
  };
};

export type BuyerPlan = {
  targetId: string;
  reportId: string;
  product: string;
  country: string;
  dailyLimit: number;
  days: number;
  completed: number;
  total: number;
  status: 'ACTIVE' | 'PAUSED' | 'CANCELLED' | 'COMPLETED' | 'BLOCKED';
  revision: number;
  nextAt: string | null;
  message: string;
  lastJobId: string | null;
  lastCount: number;
  simulated: boolean;
};
