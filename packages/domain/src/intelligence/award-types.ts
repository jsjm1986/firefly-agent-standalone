import type { AwardLink } from '@firefly/shared';
export type { AwardLink };
export type AwardQuery = {
  country: string;
  product: string;
  keyword: string;
  buyer: string;
  buyerRegistration?: string;
  noticeId?: string;
  signal: AbortSignal;
};
export type AwardResult = { links: AwardLink[]; partial: boolean; gap?: string; sources?: { url: string; title: string }[] };
export type AwardReader = (input: AwardQuery, fetcher?: typeof fetch) => Promise<AwardResult>;
