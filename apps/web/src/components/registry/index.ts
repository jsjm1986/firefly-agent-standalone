/**
 * 前端组件镜像表：注册表组件名 → React 实现。
 * 覆盖通用组件、业务组件与资料任务。
 */
import type { ComponentType } from 'react';
import {
  ActionBarBlock,
  ApprovalCardBlock,
  DataTableBlock,
  ErrorRecoveryCardBlock,
  KeyValueGridBlock,
  MarkdownTextBlock,
  MetricRowBlock,
  NoticeBlock,
  ProgressStepsBlock,
  SchemaFormBlock,
  WorkflowProgressBlock,
} from './generic';
import { ChartBlockBlock, ComparisonMatrixBlock, EditableTableBlock } from './universal-cards';
import { ClaimReviewListBlock, CompanyProfileSummaryBlock, EvidenceListBlock } from './profile';
import { MarketComparisonTableBlock, TargetMarketSelectorBlock } from './market';
import { CustomerCardBlock, CustomerDetailPanelBlock, CustomerTableBlock, LeadTableBlock } from './customers';
import { ConversationTimelineBlock, FollowUpListBlock, OutreachDraftEditorBlock, TaskChecklistBlock } from './engagement';
import { DocumentChecklistBlock, OpportunityChecklistBlock, QuotationIssuesBlock } from './trade';
import { ContentProjectCardBlock, IntegrationStatusListBlock, ReviewReportCardBlock } from './growth';
import { ProfileClarificationBlock } from './profile-clarification';
import { SourceIntakeBlock } from './source-intake';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type RegistryImplementation = ComponentType<any>;

export const componentImplementations: Record<string, RegistryImplementation> = {
  // 通用（14）
  MarkdownText: MarkdownTextBlock,
  KeyValueGrid: KeyValueGridBlock,
  MetricRow: MetricRowBlock,
  Notice: NoticeBlock,
  ProgressSteps: ProgressStepsBlock,
  WorkflowProgress: WorkflowProgressBlock,
  ApprovalCard: ApprovalCardBlock,
  ErrorRecoveryCard: ErrorRecoveryCardBlock,
  ActionBar: ActionBarBlock,
  DataTable: DataTableBlock,
  SchemaForm: SchemaFormBlock,
  ComparisonMatrix: ComparisonMatrixBlock,
  ChartBlock: ChartBlockBlock,
  EditableTable: EditableTableBlock,
  // 业务
  CompanyProfileSummary: CompanyProfileSummaryBlock,
  ClaimReviewList: ClaimReviewListBlock,
  EvidenceList: EvidenceListBlock,
  MarketComparisonTable: MarketComparisonTableBlock,
  TargetMarketSelector: TargetMarketSelectorBlock,
  LeadTable: LeadTableBlock,
  CustomerCard: CustomerCardBlock,
  CustomerTable: CustomerTableBlock,
  CustomerDetailPanel: CustomerDetailPanelBlock,
  ConversationTimeline: ConversationTimelineBlock,
  OutreachDraftEditor: OutreachDraftEditorBlock,
  FollowUpList: FollowUpListBlock,
  OpportunityChecklist: OpportunityChecklistBlock,
  QuotationIssues: QuotationIssuesBlock,
  DocumentChecklist: DocumentChecklistBlock,
  ContentProjectCard: ContentProjectCardBlock,
  ReviewReportCard: ReviewReportCardBlock,
  IntegrationStatusList: IntegrationStatusListBlock,
  TaskChecklist: TaskChecklistBlock,
  SourceIntake: SourceIntakeBlock,
  ProfileClarification: ProfileClarificationBlock,
};
