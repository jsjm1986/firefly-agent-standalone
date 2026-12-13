import type { UiBlock } from './ui.js';

export type BusinessGuideAction =
  | { kind: 'upload' }
  | { kind: 'focus'; blockId: string; intakeRevision?: number }
  | { kind: 'draft'; text: string }
  | { kind: 'review'; block: UiBlock }
  | { kind: 'link'; to: string };

export type BusinessGuide = {
  title: string;
  detail: string;
  canDefer?: boolean;
  companyId?: string;
  choices?: Array<{ label: string; to: string }>;
  action?: BusinessGuideAction & { label: string };
};
