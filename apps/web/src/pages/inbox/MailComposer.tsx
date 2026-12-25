/**
 * 邮件中心内联 AI 双语写信/回复编辑器（MailComposer）：
 * - 同时用于「客户时间线下方内联回复」与「写新邮件抽屉」；
 * - 面向零外贸经验老板设计：支持直接输入中文想法，一键由 AI 生成地道多语种商务邮件与中文回译；
 * - 支持一键按往来上下文拟回复、多种语气改写（更正式/更简洁/礼貌跟进/寄样方案/推进报价）；
 * - 支持勾选附带企业资料库画册/认证 PDF 与正式报价单/形式发票（PI）PDF 直发；
 * - 发送前弹出收件人/主题/附件确认卡，防误发；未连接企业邮箱时可先存为待复核草稿。
 */
import {
  CheckOutlined,
  CopyOutlined,
  DownOutlined,
  EyeOutlined,
  FilePdfOutlined,
  PaperClipOutlined,
  PlusOutlined,
  SaveOutlined,
  SendOutlined,
  ThunderboltOutlined,
  TranslationOutlined,
} from '@ant-design/icons';
import { App, Button, Input, Modal, Select, Tag } from 'antd';
import { FocusPicker } from './FocusPicker';
import type { OutreachFocus } from '@firefly/shared';
import { useEffect, useMemo, useRef, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import type { InboxCustomer } from '../../api/inbox';
import {
  toSelectLanguage,
  aiComposeMail,
  defaultMailLanguageForCountry,
  MAIL_LANGUAGES,
  sendMailCenterEmail,
  type AiComposeMode,
  type AiRewriteStyle,
  type MailCenterEmailChannel,
  type MailCenterMailboxStatus,
  type MailCenterQuoteAttachment,
  type MailCenterSourceAttachment,
} from '../../api/mail-center';
import type { ComposerDraftPayload } from './InboxEmail';
import { getToken } from '../../api/client';

// 写信内容跨页面存取——零外贸经验的老板写信慢,跳转查资料/误触导航是常态,
// 未存草稿的内容不应随组件卸载蒸发。会话级快照按客户键控,发送/存稿成功后随字段重置自动清空。
type ComposerSnapshot = { subject: string; localizedText: string; chineseText: string; targetLanguage: string };
const composerSnapshotKey = (customerId: string) => `firefly-mail-composer:${customerId}`;
function readComposerSnapshot(customerId: string): ComposerSnapshot | null {
  try {
    const raw = window.sessionStorage.getItem(composerSnapshotKey(customerId));
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<ComposerSnapshot>;
    if (!parsed.subject && !parsed.localizedText && !parsed.chineseText) return null;
    return {
      subject: parsed.subject ?? '',
      localizedText: parsed.localizedText ?? '',
      chineseText: parsed.chineseText ?? '',
      targetLanguage: parsed.targetLanguage ?? '',
    };
  } catch {
    return null;
  }
}

export type MailComposerProps = {
  companyId: string;
  customer: InboxCustomer;
  hasHistory: boolean;
  emailChannels: MailCenterEmailChannel[];
  mailbox: MailCenterMailboxStatus | null;
  attachableSources: MailCenterSourceAttachment[];
  quotes: MailCenterQuoteAttachment[];
  scopedSettingsUrl: string;
  blocked?: boolean;
  /** 拦截的具体原因文案（核验中/已排除/暂停联系）——缺省回落通用话术 */
  blockedReason?: string;
  isExercise?: boolean;
  variant?: 'inline' | 'drawer';
  /** 外部载入的草稿、快捷回复主题或底部直写栏传入的中文意图 */
  externalSeed?: {
    nonce: number;
    draft?: ComposerDraftPayload;
    replySubject?: string | null;
    autoAiDraft?: boolean;
    chineseIntent?: string;
    autoTranslateIntent?: boolean;
  } | null;
  inlineIntent?: string;
  onInlineIntentChange?: (text: string) => void;
  onCollapse?: () => void;
  onRegisterEmail?: () => void;
  onSentOrSaved: (result: { sent: boolean; savedAsDraft?: boolean }) => void;
};

type ComposeTab = 'zh' | 'edit';

const REWRITE_ACTIONS: Array<{ style: AiRewriteStyle; label: string }> = [
  { style: 'formal', label: '更正式' },
  { style: 'concise', label: '更简洁' },
  { style: 'follow_up', label: '礼貌跟进' },
  { style: 'sample_offer', label: '寄样方案' },
  { style: 'quotation_push', label: '推进报价' },
];

export function MailComposer({
  companyId,
  customer,
  hasHistory,
  emailChannels,
  mailbox,
  attachableSources,
  quotes,
  scopedSettingsUrl,
  blocked = false,
  blockedReason,
  isExercise = false,
  variant = 'inline',
  externalSeed,
  inlineIntent,
  onInlineIntentChange,
  onCollapse,
  onRegisterEmail,
  onSentOrSaved,
}: MailComposerProps) {
  const { message, modal } = App.useApp();
  const navigate = useNavigate();

  const confirmedChannels = useMemo(
    () => emailChannels.filter((c) => ['VERIFIED', 'OPERATOR_CONFIRMED'].includes(c.verificationStatus)),
    [emailChannels],
  );
  // 候选渠道上浮（12-29 实证断点）：系统深抓已掌握的未核实邮箱此前在写信区完全不可见——
  // 用户面对「尚无已确认邮箱」只能重复手打系统已知的地址。零确认时如实列出候选并指引确认路径。
  const pendingChannels = useMemo(
    () => emailChannels.filter((c) => !['VERIFIED', 'OPERATOR_CONFIRMED'].includes(c.verificationStatus)),
    [emailChannels],
  );

  const [focus, setFocus] = useState<OutreachFocus[]>([]);
  const [tab, setTab] = useState<ComposeTab>('zh');
  const [from, setFrom] = useState('');
  const simulation = mailbox?.simulation === true;
  const sender = from || mailbox?.senderEmail;
  useEffect(() => setFrom(''), [companyId, customer.id]);
  const [channelId, setChannelId] = useState<string>('');
  const [targetLanguage, setTargetLanguage] = useState<string>(
    () => readComposerSnapshot(customer.id)?.targetLanguage || defaultMailLanguageForCountry(customer.countryCode),
  );
  /* 语种契约：预填值只是展示兜底，绝不冒充用户选择上报——否则服务端把国码兜底
   * 当显式指定，买家来信检测层永远跑不到（越南语来信被回英语的生产缺陷根因）。
   * 只有用户亲手改过选择器才上报 targetLanguage；未触碰时服务端按
   * 「来信检测 > 国码映射」裁决，生成后 res.targetLanguage 回同步选择器。 */
  const [langTouched, setLangTouched] = useState(false);
  const [localIntent, setLocalIntent] = useState('');
  const chineseIntent = inlineIntent ?? localIntent;
  const setChineseIntent = onInlineIntentChange ?? setLocalIntent;
  const [subject, setSubject] = useState(() => readComposerSnapshot(customer.id)?.subject ?? '');
  const [localizedText, setLocalizedText] = useState(() => readComposerSnapshot(customer.id)?.localizedText ?? '');
  const [chineseText, setChineseText] = useState(() => readComposerSnapshot(customer.id)?.chineseText ?? '');
  const [rationale, setRationale] = useState<string[]>([]);
  const [warnings, setWarnings] = useState<string[]>([]);
  const [sourceDraft, setSourceDraft] = useState<{ id: string; kind: 'reply' | 'outreach' } | null>(null);

  const [attachOpen, setAttachOpen] = useState(false);
  const [selectedSourceIds, setSelectedSourceIds] = useState<string[]>([]);
  const [selectedQuoteId, setSelectedQuoteId] = useState<string>('');
  const [selectedDocType, setSelectedDocType] = useState<'QUOTATION' | 'PI'>('QUOTATION');
  const [preview, setPreview] = useState<{ title: string; note: string } | null>(null);
  const [previewUrl, setPreviewUrl] = useState('');
  const [previewLoading, setPreviewLoading] = useState(false);
  const [previewError, setPreviewError] = useState('');

  const [composing, setComposing] = useState(false);
  const [backTranslating, setBackTranslating] = useState(false);
  const [sending, setSending] = useState(false);

  // 切换客户时重置草稿编辑器。首挂载跳过:初始态已由快照还原/空值正确给出,
  // 此时重置会把刚还原的写信内容抹掉(实测快照即毁于此);key 重挂载场景本也不需要它。
  const skipFirstResetRef = useRef(true);
  useEffect(() => {
    if (skipFirstResetRef.current) {
      skipFirstResetRef.current = false;
      return;
    }
    setFocus([]);
    setTargetLanguage(defaultMailLanguageForCountry(customer.countryCode));
    setChannelId(confirmedChannels.length === 1 ? confirmedChannels[0]!.id : '');
    setChineseIntent('');
    setSubject('');
    setLocalizedText('');
    setChineseText('');
    setRationale([]);
    setWarnings([]);
    setSourceDraft(null);
    setSelectedSourceIds([]);
    setSelectedQuoteId('');
    setSelectedDocType('QUOTATION');
    setTab('zh');
  }, [customer.id, customer.countryCode]);

  // 多个地址必须主动选择，禁止回退到另一位联系人。
  useEffect(() => {
    if (!confirmedChannels.some((c) => c.id === channelId)) {
      setChannelId(confirmedChannels.length === 1 ? confirmedChannels[0]!.id : '');
    }
  }, [confirmedChannels, channelId]);

  // 响应外部「载入编辑器修改」、「回复此封」、快捷栏「AI 一键拟回复」或底部直写中文转外语
  useEffect(() => {
    try {
      if (!subject && !localizedText && !chineseText) {
        window.sessionStorage.removeItem(composerSnapshotKey(customer.id));
      } else {
        const snapshot: ComposerSnapshot = { subject, localizedText, chineseText, targetLanguage };
        window.sessionStorage.setItem(composerSnapshotKey(customer.id), JSON.stringify(snapshot));
      }
    } catch {
      // sessionStorage 不可用(隐私模式等)时静默降级——内容保护是增强,不是硬依赖。
    }
  }, [subject, localizedText, chineseText, targetLanguage, customer.id]);

  useEffect(() => {
    if (!externalSeed) return;
    if (externalSeed.draft) {
      setSubject(externalSeed.draft.subject);
      setLocalizedText(externalSeed.draft.localizedText);
      setChineseText(externalSeed.draft.chineseText);
      setSourceDraft({ id: externalSeed.draft.id, kind: externalSeed.draft.kind });
      // 附件选择随草稿回补水：源文件逐项恢复、报价单按版本引用复原；
      // 有附件即展开托盘——让用户看见「这封草稿带单」，而非藏在折叠后。
      const seedSources = externalSeed.draft.attachmentSourceIds ?? [];
      setSelectedSourceIds(seedSources);
      if (externalSeed.draft.quoteAttachment) {
        setSelectedQuoteId(externalSeed.draft.quoteAttachment.quoteVersionId);
        if (externalSeed.draft.quoteAttachment.documentType) setSelectedDocType(externalSeed.draft.quoteAttachment.documentType);
      } else {
        setSelectedQuoteId('');
      }
      if (seedSources.length || externalSeed.draft.quoteAttachment) setAttachOpen(true);
      setTab('edit');
    } else if (externalSeed.chineseIntent) {
      const intent = externalSeed.chineseIntent.trim();
      setChineseIntent(intent);
      setTab('zh');
      if (externalSeed.autoTranslateIntent && intent && !blocked) {
        void runAiComposeWithIntent(intent);
      }
    } else if (externalSeed.replySubject !== undefined) {
      const clean = (externalSeed.replySubject || '').trim();
      if (clean) {
        setSubject(/^re:/i.test(clean) ? clean : `Re: ${clean}`);
      }
      setTab('zh');
    } else if (externalSeed.autoAiDraft && !blocked) {
      void runAiCompose(hasHistory ? 'reply_thread' : 'new_outreach');
    }
  }, [externalSeed]);

  const orderedQuotes = useMemo(() => quotes.filter((q) => q.customerId === customer.id), [quotes, customer.id]);
  const activeChannel = confirmedChannels.find((c) => c.id === channelId);
  const selectedQuote = orderedQuotes.find((q) => q.id === selectedQuoteId);
  const totalAttachments = selectedSourceIds.length + (selectedQuote ? 1 : 0);

  const toggleSourceAttachment = (sourceId: string) => {
    setSelectedSourceIds((prev) => {
      if (prev.includes(sourceId)) return prev.filter((id) => id !== sourceId);
      if (prev.length >= 3) {
        message.warning('单封邮件最多附带 3 份企业资料');
        return prev;
      }
      return [...prev, sourceId];
    });
  };

  /** 附件预览：鉴权拉取真实字节——报价单为服务端按不可变版本现场渲染的 PDF 真身，企业资料为原始文件。 */
  const openAttachmentPreview = async (target: { url: string; title: string; note: string }) => {
    if (previewUrl) URL.revokeObjectURL(previewUrl);
    setPreview({ title: target.title, note: target.note });
    setPreviewUrl('');
    setPreviewError('');
    setPreviewLoading(true);
    try {
      const token = getToken();
      const res = await fetch(target.url, { headers: token ? { authorization: `Bearer ${token}` } : {} });
      if (!res.ok) {
        const body = (await res.json().catch(() => null)) as { message?: string } | null;
        throw new Error(body?.message || `预览加载失败（${res.status}）`);
      }
      const blob = await res.blob();
      setPreviewUrl(URL.createObjectURL(blob));
    } catch (cause) {
      setPreviewError(cause instanceof Error ? cause.message : '预览加载失败，请稍后重试');
    } finally {
      setPreviewLoading(false);
    }
  };

  const closeAttachmentPreview = () => {
    if (previewUrl) URL.revokeObjectURL(previewUrl);
    setPreviewUrl('');
    setPreview(null);
    setPreviewError('');
  };

  const previewQuote = (quoteId: string, docType: 'QUOTATION' | 'PI') => {
    const quote = orderedQuotes.find((q) => q.id === quoteId);
    if (!quote) return;
    const docLabel = docType === 'PI' ? '形式发票 PI' : '正式报价单';
    void openAttachmentPreview({
      url: `/api/v1/companies/${encodeURIComponent(companyId)}/quotations/${encodeURIComponent(quoteId)}/documents/preview?type=${docType}`,
      title: `附件预览 · 报价 V${quote.revision} ${docLabel}`,
      note: '预览内容即实际发送的附件（服务端按不可变报价版本实时渲染）。',
    });
  };

  const previewSource = (source: MailCenterSourceAttachment) => {
    void openAttachmentPreview({
      url: `/api/v1/companies/${encodeURIComponent(companyId)}/sources/${encodeURIComponent(source.id)}/original`,
      title: `附件预览 · ${source.title}`,
      note: '预览内容即实际发送的附件原始文件。',
    });
  };

  const runAiComposeWithIntent = async (intentText: string) => {
    setComposing(true);
    try {
      const res = await aiComposeMail(companyId, {
        customerId: customer.id,
        focus,
        mode: 'zh_to_foreign',
        ...(langTouched ? { targetLanguage } : {}),
        chineseIntent: intentText,
        ...(subject.trim() ? { currentSubject: subject.trim() } : {}),
      });
      setSubject(res.subject);
      setLocalizedText(res.localizedText);
      setChineseText(res.chineseText);
      setTargetLanguage(toSelectLanguage(res.targetLanguage));
      setRationale(res.rationale);
      setWarnings(res.warnings);
      setTab('edit');
      if (!res.aiPowered || res.chineseText.includes('【待翻译】')) message.warning('请人工核对外语正文和中文含义');
      else message.success('已生成外语商务邮件与中文回译');
    } catch (error) {
      message.error(error instanceof Error ? error.message : 'AI 起草失败');
    } finally {
      setComposing(false);
    }
  };

  const runAiCompose = async (mode: AiComposeMode, rewriteStyle?: AiRewriteStyle) => {
    if (mode === 'zh_to_foreign' && !chineseIntent.trim()) {
      message.warning('请先用中文写下想跟客户说的内容');
      return;
    }
    if (mode === 'rewrite' && !localizedText.trim()) {
      message.warning('请先生成或填写邮件正文再润色');
      return;
    }
    setComposing(true);
    try {
      const res = await aiComposeMail(companyId, {
        customerId: customer.id,
        focus,
        mode,
        ...(langTouched ? { targetLanguage } : {}),
        ...(chineseIntent.trim() ? { chineseIntent: chineseIntent.trim() } : {}),
        ...(subject.trim() ? { currentSubject: subject.trim() } : {}),
        ...(localizedText.trim() ? { currentBody: localizedText.trim() } : {}),
        ...(rewriteStyle ? { rewriteStyle } : {}),
      });
      setSubject(res.subject);
      setLocalizedText(res.localizedText);
      setChineseText(res.chineseText);
      setTargetLanguage(toSelectLanguage(res.targetLanguage));
      setRationale(res.rationale);
      setWarnings(res.warnings);
      setTab('edit');
      if (!res.aiPowered || res.chineseText.includes('【待翻译】')) message.warning('请人工核对外语正文和中文含义');
      else message.success(mode === 'zh_to_foreign' ? '已生成外语商务邮件与中文回译' : 'AI 已完成起草，请核对后发送');
    } catch (error) {
      message.error(error instanceof Error ? error.message : 'AI 起草失败');
    } finally {
      setComposing(false);
    }
  };

  const runBackTranslate = async () => {
    if (!localizedText.trim()) {
      message.warning('请先填写外语正文再回译');
      return;
    }
    setBackTranslating(true);
    try {
      const res = await aiComposeMail(companyId, {
        customerId: customer.id,
        mode: 'translate_to_zh',
        ...(langTouched ? { targetLanguage } : {}),
        ...(subject.trim() ? { currentSubject: subject.trim() } : {}),
        currentBody: localizedText.trim(),
      });
      setChineseText(res.chineseText);
      message.success('已刷新中文回译，请核对发前口径');
    } catch (error) {
      message.error(error instanceof Error ? error.message : '中文回译失败');
    } finally {
      setBackTranslating(false);
    }
  };

  const handleCopyMail = async () => {
    const content = [subject.trim() ? `Subject: ${subject.trim()}` : '', localizedText.trim()].filter(Boolean).join('\n\n');
    if (!content) {
      message.warning('当前没有可复制的主题或正文');
      return;
    }
    try {
      await navigator.clipboard.writeText(content);
      message.success('已复制邮件主题与外语正文，可直接粘贴到任意邮箱客户端发送');
    } catch {
      message.warning('浏览器未允许自动复制，请手动全选外语正文复制');
    }
  };

  const doDispatch = async (saveDraftOnly: boolean) => {
    if (!activeChannel) {
      message.warning(confirmedChannels.length ? '请选择收件邮箱' : '该客户尚无已确认邮箱，请先登记客户邮箱');
      return;
    }
    if (!subject.trim() || !localizedText.trim()) {
      message.warning('请先填写或由 AI 生成邮件主题和正文');
      return;
    }
    if (
      !saveDraftOnly &&
      (selectedSourceIds.some((id) => !attachableSources.some((s) => s.id === id)) || (selectedQuoteId && !selectedQuote))
    ) {
      message.error('所选附件已变化，请移除后重新核对。');
      return;
    }
    if (!saveDraftOnly && totalAttachments && mailbox?.provider === 'ZOHO') {
      message.error(
        '您当前绑定的邮箱服务暂不支持带附件发送，邮件未发出。可以去掉附件直接发，或到「邮箱设置」改绑通用企业邮箱（可联系实施顾问协助）。',
      );
      return;
    }
    setSending(true);
    try {
      const res = await sendMailCenterEmail(companyId, {
        customerId: customer.id,
        channelId: activeChannel.id,
        toEmail: activeChannel.address,
        ...(!saveDraftOnly && sender ? { expectedFrom: sender } : {}),
        subject: subject.trim(),
        localizedText: localizedText.trim(),
        ...(chineseText.trim() ? { chineseText: chineseText.trim() } : {}),
        targetLanguage,
        ...(selectedSourceIds.length ? { attachmentSourceIds: selectedSourceIds } : {}),
        ...(selectedQuote ? { quoteAttachment: { quoteVersionId: selectedQuote.id, documentType: selectedDocType } } : {}),
        ...(sourceDraft ? { draftId: sourceDraft.id, draftKind: sourceDraft.kind } : {}),
        simulateOnly: simulation,
        saveDraftOnly,
      });

      if (res.simulated) {
        message.success('模拟发送完成，未联系客户，也未记录为已发送。正文已保留。');
        return;
      }
      if (saveDraftOnly) {
        // 草稿落库≠用户找得到——toast 必须自带「前往查看」直达链（沟通中心对应客户会话），
        // 否则 3 秒即逝后草稿在界面上再无痕迹，形同蒸发（12-24 实测实证的用户迷路点）。
        // 纪律：antd 消息 portal 挂在 AntdApp 层、在 BrowserRouter 之外——toast 内禁用 <Link>
        //（useInRouterContext 为假即抛错整树卸载白屏，12-24 实证复现）。须用作曲器自身闭包里的
        // navigate（作曲器必在路由树内），href 仅作硬导航兜底。
        const inboxUrl = '/inbox?customerId=' + customer.id;
        message.open({
          type: 'success',
          // 15s——行动型 toast 须给足「读完文案+决策+点击」的时间，默认 3s 对用户是赛跑。
          duration: 15,
          content: (
            <span>
              {totalAttachments ? '已保存邮件正文草稿，发送前需重新选择附件。' : '已存为待复核草稿。'}
              <a
                href={inboxUrl}
                style={{ marginLeft: 8, fontWeight: 600 }}
                onClick={(e) => {
                  e.preventDefault();
                  navigate(inboxUrl);
                }}
              >
                前往查看
              </a>
            </span>
          ),
        });
      } else {
        const attachNote = res.attachedFiles?.length ? `（已附 ${res.attachedFiles.length} 个 PDF）` : '';
        message.success(`邮件已发出至 ${res.toEmail || activeChannel.address}${attachNote}`);
        if (res.warning) message.warning(res.warning);
        setChineseIntent('');
        setSubject('');
        setLocalizedText('');
        setChineseText('');
        setRationale([]);
        setWarnings([]);
        setSourceDraft(null);
        setSelectedSourceIds([]);
        setSelectedQuoteId('');
      }
      onSentOrSaved({ sent: res.sent, savedAsDraft: res.savedAsDraft });
    } catch (error) {
      message.error(error instanceof Error ? error.message : saveDraftOnly ? '保存草稿失败' : '发送邮件失败');
    } finally {
      setSending(false);
    }
  };

  const confirmAndSend = () => {
    if (!activeChannel) {
      message.warning(confirmedChannels.length ? '请选择收件邮箱' : '该客户尚无已确认邮箱，请先登记客户邮箱');
      return;
    }
    if (!subject.trim() || !localizedText.trim()) {
      message.warning('请先填写或由 AI 生成邮件主题和外语正文');
      return;
    }
    const attachNames = [
      ...attachableSources.filter((s) => selectedSourceIds.includes(s.id)).map((s) => s.title),
      ...(selectedQuote
        ? [
            `${selectedDocType === 'PI' ? '形式发票 PI' : '正式报价单'} V${selectedQuote.revision} (${selectedQuote.term} ${selectedQuote.currency} ${selectedQuote.computedTotal})`,
          ]
        : []),
    ];

    modal.confirm({
      title: simulation ? '模拟发送邮件（不会联系客户）' : '确认发送外贸邮件',
      okText: simulation ? '确认模拟' : '确认发送',
      cancelText: '返回核对',
      width: 520,
      content: (
        <div className="mc-confirm-summary">
          <div className="mc-confirm-row">
            <span>发件邮箱</span>
            <strong>{simulation ? '模拟通道' : sender || '企业邮箱'}</strong>
          </div>
          <div className="mc-confirm-row">
            <span>收件人</span>
            <strong>
              {customer.legalName} &lt;{activeChannel.address}&gt;
            </strong>
          </div>
          <div className="mc-confirm-row">
            <span>邮件主题</span>
            <strong>{subject.trim()}</strong>
          </div>
          {attachNames.length > 0 ? (
            <div className="mc-confirm-row">
              <span>附带文件</span>
              <strong>{attachNames.join('、')}</strong>
            </div>
          ) : null}
          {chineseText.trim() ? (
            <div className="mc-confirm-zh">
              <span>中文回译核对</span>
              <p>
                {chineseText.trim().slice(0, 260)}
                {chineseText.trim().length > 260 ? '…' : ''}
              </p>
            </div>
          ) : null}
        </div>
      ),
      onOk: () => doDispatch(false),
    });
  };

  return (
    <section className={`mc-composer ${variant === 'drawer' ? 'is-drawer' : 'is-inline'}`} aria-label="写信与回复编辑器">
      <header className="mc-composer-head">
        <div className="mc-composer-tabs" role="tablist">
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'zh'}
            className={tab === 'zh' ? 'is-active' : ''}
            onClick={() => setTab('zh')}
          >
            <TranslationOutlined />
            <span>中文写意 · AI 转外语</span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'edit'}
            className={tab === 'edit' ? 'is-active' : ''}
            onClick={() => setTab('edit')}
          >
            <SendOutlined />
            <span>外语正文与发送{localizedText.trim() ? '（已就绪）' : ''}</span>
          </button>
        </div>

        <div className="mc-composer-controls">
          <Button
            size="small"
            icon={<ThunderboltOutlined />}
            loading={composing}
            disabled={blocked}
            onClick={() => void runAiCompose(hasHistory ? 'reply_thread' : 'new_outreach')}
          >
            {hasHistory ? 'AI 按往来拟回复' : 'AI 拟邮件'}
          </Button>
          <Select
            size="small"
            value={targetLanguage}
            onChange={(v) => {
              setLangTouched(true);
              setTargetLanguage(v);
            }}
            options={MAIL_LANGUAGES}
            style={{ width: 148 }}
            aria-label="目标语种"
          />
          {onCollapse ? (
            <Button size="small" type="text" icon={<DownOutlined />} onClick={onCollapse}>
              收起
            </Button>
          ) : null}
        </div>
      </header>
      <FocusPicker value={focus} onChange={setFocus} disabled={blocked || composing || sending} />

      {mailbox?.connected && mailbox.senderEmail && (
        <div className="mc-composer-to-row">
          <span className="mc-to-label">发件邮箱</span>
          <Select
            aria-label="发件邮箱"
            labelRender={({ value }) => String(value)}
            value={sender}
            disabled={sending}
            onChange={setFrom}
            size="small"
            style={{ flex: 1, minWidth: 150 }}
            options={[
              { value: mailbox.senderEmail, label: mailbox.senderEmail + ' · 主邮箱' },
              ...(mailbox.senders ?? []).map((s) => ({
                value: s.address,
                label: s.address + ' · ' + s.sentToday + '/' + s.limit + (s.available ? '' : ' · 暂不可用'),
                disabled: !s.available,
              })),
            ]}
          />
        </div>
      )}
      <div className="mc-composer-to-row">
        <span className="mc-to-label">收件邮箱</span>
        {confirmedChannels.length > 0 ? (
          <Select
            size="small"
            aria-label="收件邮箱"
            labelRender={({ label }) => activeChannel?.address || label}
            value={channelId || undefined}
            placeholder="请选择收件邮箱"
            onChange={setChannelId}
            style={{ flex: 1, minWidth: 220 }}
            options={confirmedChannels.map((c) => ({
              value: c.id,
              label: c.displayName && c.displayName !== c.address ? `${c.displayName} <${c.address}>` : c.address,
            }))}
          />
        ) : (
          <div className="mc-no-email-inline">
            <span>该客户尚无已确认邮箱</span>
            {pendingChannels.length > 0 ? (
              <span
                className="mc-no-email-candidates"
                title={
                  '系统已发现的候选邮箱（归属待核实）：' +
                  pendingChannels.map((c) => c.address).join('、') +
                  '。在核验面板逐条「确认归属」后，此处立即可选——不必重复登记系统已掌握的地址。'
                }
              >
                系统已发现 {pendingChannels.length} 个候选（
                {pendingChannels
                  .slice(0, 2)
                  .map((c) => c.address)
                  .join('、')}
                {pendingChannels.length > 2 ? ' 等' : ''}）——在核验面板确认归属后即恢复可用
              </span>
            ) : null}
            {onRegisterEmail ? (
              <Button size="small" icon={<PlusOutlined />} onClick={onRegisterEmail}>
                立即登记客户邮箱
              </Button>
            ) : null}
          </div>
        )}
        <Button
          size="small"
          icon={<PaperClipOutlined />}
          onClick={() => setAttachOpen((v) => !v)}
          type={totalAttachments > 0 ? 'primary' : 'default'}
          ghost={totalAttachments > 0}
        >
          附件{totalAttachments > 0 ? ` (${totalAttachments})` : ''}
        </Button>
      </div>

      {attachOpen ? (
        <div className="mc-attach-tray">
          <div className="mc-attach-group">
            <span className="mc-attach-title">企业画册 / 资质资料（最多选 3 份）</span>
            {attachableSources.length > 0 ? (
              <div className="mc-attach-chips">
                {attachableSources.map((src) => {
                  const active = selectedSourceIds.includes(src.id);
                  return (
                    <span key={src.id} className={`mc-attach-chip-wrap ${active ? 'is-selected' : ''}`}>
                      <button
                        type="button"
                        className={`mc-attach-chip ${active ? 'is-selected' : ''}`}
                        onClick={() => toggleSourceAttachment(src.id)}
                      >
                        {active ? <CheckOutlined /> : <FilePdfOutlined />}
                        <span>{src.title}</span>
                      </button>
                      <button
                        type="button"
                        className="mc-attach-preview-btn"
                        title={`预览 ${src.title}`}
                        aria-label={`预览 ${src.title}`}
                        onClick={() => previewSource(src)}
                      >
                        <EyeOutlined />
                      </button>
                    </span>
                  );
                })}
              </div>
            ) : (
              <span className="mc-attach-empty">企业资料库暂无可附带文件（上传 PDF 画册或资质后自动出现）。</span>
            )}
          </div>

          <div className="mc-attach-group">
            <span className="mc-attach-title">附带正式报价单 / 形式发票（PI）PDF</span>
            {orderedQuotes.length > 0 ? (
              <div className="mc-attach-quote-row">
                <Select
                  size="small"
                  allowClear
                  placeholder="不附带报价单"
                  value={selectedQuoteId || undefined}
                  onChange={(v) => setSelectedQuoteId(v ?? '')}
                  style={{ flex: 1, minWidth: 240 }}
                  options={orderedQuotes.map((q) => ({
                    value: q.id,
                    disabled: q.simulation,
                    label: `报价 V${q.revision} · ${q.term} ${q.currency} ${q.computedTotal}${q.simulation ? '（演示·不可外发）' : ''}`,
                  }))}
                />
                {selectedQuoteId ? (
                  <>
                    <Select
                      size="small"
                      value={selectedDocType}
                      onChange={setSelectedDocType}
                      style={{ width: 140 }}
                      options={[
                        { value: 'QUOTATION', label: '正式报价单 PDF' },
                        { value: 'PI', label: '形式发票 PI PDF' },
                      ]}
                    />
                    <Button size="small" icon={<EyeOutlined />} onClick={() => previewQuote(selectedQuoteId, selectedDocType)}>
                      预览
                    </Button>
                  </>
                ) : null}
              </div>
            ) : (
              <span className="mc-attach-empty">暂无已保存正式报价单，可到「报价与外贸单证」页生成后一键附带。</span>
            )}
          </div>
        </div>
      ) : null}

      {blocked ? (
        <div className="mc-composer-blocked" role="alert">
          {blockedReason ?? '当前客户已停联或被排除，已禁止对外发信。如需继续沟通，请先在上方或右侧解除限制。'}
        </div>
      ) : null}

      {tab === 'zh' ? (
        <div className="mc-zh-compose">
          <Input.TextArea
            rows={variant === 'drawer' ? 5 : 3}
            aria-label="中文回复内容"
            value={chineseIntent}
            disabled={blocked}
            onChange={(e) => setChineseIntent(e.target.value)}
            onKeyDown={(e) => {
              if ((e.metaKey || e.ctrlKey) && e.key === 'Enter' && chineseIntent.trim() && !blocked && !composing) {
                e.preventDefault();
                void runAiCompose('zh_to_foreign');
              } else if (e.key === 'Escape' && onCollapse) {
                onCollapse();
              }
            }}
            placeholder="输入中文回复要点，按 Ctrl 或 ⌘ + Enter 转为外语草稿"
          />
          <div className="mc-zh-actions">
            <span className="mc-zh-hint">
              {composing ? 'AI 撰写中，通常 10-30 秒，请稍候…' : '自动结合企业已核准事实、红线口径与历史往来生成双语邮件'}
            </span>
            <Button
              type="primary"
              size="small"
              icon={<TranslationOutlined />}
              loading={composing}
              disabled={blocked || !chineseIntent.trim()}
              onClick={() => void runAiCompose('zh_to_foreign')}
            >
              AI 转外语
            </Button>
          </div>
        </div>
      ) : (
        <div className="mc-edit-compose">
          <Input
            size="small"
            className="mc-subject-input"
            prefix={<span className="mc-input-prefix">主题</span>}
            aria-label="邮件主题"
            value={subject}
            disabled={blocked}
            onChange={(e) => setSubject(e.target.value)}
            placeholder="输入外语邮件主题，或点击上方 AI 拟稿自动生成"
          />
          <div className="mc-bilingual-editor-grid">
            <div className="mc-editor-col">
              <div className="mc-editor-col-head">
                <span>外语发信正文（{targetLanguage}）</span>
                <div className="mc-rewrite-bar">
                  {REWRITE_ACTIONS.map((item) => (
                    <button
                      key={item.style}
                      type="button"
                      className="mc-rewrite-chip"
                      disabled={blocked || composing || !localizedText.trim()}
                      onClick={() => void runAiCompose('rewrite', item.style)}
                    >
                      {item.label}
                    </button>
                  ))}
                </div>
              </div>
              <Input.TextArea
                rows={variant === 'drawer' ? 9 : 6}
                aria-label="外语发信正文"
                value={localizedText}
                disabled={blocked}
                onChange={(e) => setLocalizedText(e.target.value)}
                placeholder="外语邮件正文将在此生成，您也可以直接编辑修改…"
              />
            </div>

            <div className="mc-editor-col is-zh-preview">
              <div className="mc-editor-col-head">
                <span>中文对照核对（仅留存档案）</span>
                <button
                  type="button"
                  className="mc-rewrite-chip"
                  disabled={blocked || backTranslating || composing || !localizedText.trim()}
                  onClick={() => void runBackTranslate()}
                >
                  {backTranslating ? '回译中…' : '外语回译中文'}
                </button>
              </div>
              <Input.TextArea
                rows={variant === 'drawer' ? 9 : 6}
                aria-label="中文对照"
                value={chineseText}
                disabled={blocked}
                onChange={(e) => setChineseText(e.target.value)}
                placeholder="AI 自动生成的中文回译会显示在这里，方便不懂外语直接核对每一句话。"
              />
            </div>
          </div>

          {warnings.length > 0 ? (
            <div className="mc-ai-warnings" role="alert">
              <strong>AI 发前提醒：</strong>
              {warnings.join('；')}
            </div>
          ) : null}
          {rationale.length > 0 ? (
            <div className="mc-ai-rationale">
              <strong>AI 写作说明：</strong>
              {rationale.join(' · ')}
            </div>
          ) : null}
        </div>
      )}

      {totalAttachments > 0 ? (
        <div className="mc-selected-attachments">
          <PaperClipOutlined />
          {attachableSources
            .filter((s) => selectedSourceIds.includes(s.id))
            .map((s) => (
              <Tag key={s.id} closable onClose={() => toggleSourceAttachment(s.id)}>
                {s.title}
              </Tag>
            ))}
          {selectedQuote ? (
            <Tag color="blue" closable onClose={() => setSelectedQuoteId('')}>
              {selectedDocType === 'PI' ? '形式发票 PI' : '正式报价单'} V{selectedQuote.revision} PDF
            </Tag>
          ) : null}
        </div>
      ) : null}

      <footer className="mc-composer-foot">
        <div className="mc-composer-foot-left">
          {isExercise ? (
            <span className="mc-foot-warn">
              当前为内置演示客户（虚拟邮箱），支持体验 AI 写作、回译、复制全文与存草稿，不会触发真实外发。
            </span>
          ) : simulation ? (
            <span className="mc-foot-hint">模拟外发，不会联系客户。需要留存请存为草稿。</span>
          ) : !mailbox?.connected ? (
            <span className="mc-foot-warn">
              尚未绑定企业邮箱，目前可「复制全文」或「存为草稿」；
              <Link to={scopedSettingsUrl}>前往绑定邮箱</Link> 后即可直发。
            </span>
          ) : mailbox.circuitOpen ? (
            <span className="mc-foot-warn is-alert">
              发信已自动暂停：{mailbox.circuitReason || '近期退信偏多，继续发会伤害企业邮箱信誉'}。请到
              <Link to={scopedSettingsUrl}>邮箱设置</Link>查看原因并恢复。
            </span>
          ) : (
            <span className="mc-foot-hint">经 {sender} 发出 · 发送前会二次确认收件人与附件</span>
          )}
        </div>

        <div className="mc-composer-foot-actions">
          <Button
            size="small"
            icon={<CopyOutlined />}
            disabled={!subject.trim() && !localizedText.trim()}
            onClick={() => void handleCopyMail()}
          >
            复制全文
          </Button>
          <Button
            size="small"
            icon={<SaveOutlined />}
            loading={sending}
            disabled={blocked || !activeChannel || !subject.trim() || !localizedText.trim()}
            onClick={() => void doDispatch(true)}
          >
            存为草稿
          </Button>
          <Button
            size="small"
            type="primary"
            icon={<SendOutlined />}
            loading={sending}
            disabled={
              blocked ||
              isExercise ||
              (!simulation && !mailbox?.connected) ||
              mailbox?.circuitOpen ||
              !activeChannel ||
              !subject.trim() ||
              !localizedText.trim()
            }
            onClick={confirmAndSend}
          >
            {simulation ? '模拟发送' : '发送邮件'}
          </Button>
        </div>
      </footer>

      <Modal open={preview !== null} title={preview?.title} width="min(880px, 96vw)" footer={null} onCancel={closeAttachmentPreview}>
        {preview ? <p className="mc-attach-preview-note">{preview.note}</p> : null}
        {previewLoading ? <div className="mc-attach-preview-loading">正在生成附件预览…</div> : null}
        {previewError ? (
          <div className="mc-attach-preview-error" role="alert">
            {previewError}
          </div>
        ) : null}
        {previewUrl ? <iframe className="mc-attach-preview-frame" title="附件预览" src={previewUrl} /> : null}
      </Modal>
    </section>
  );
}
