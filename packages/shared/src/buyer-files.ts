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
export type BuyerFile = {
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
export type BuyerFilePage = {
  totalDue?: number;
  tomorrow?: string;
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
