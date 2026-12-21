/**
 * 模型原生联系方式提取——语义理解交给模型，裁判权留在确定性代码。
 *
 * 架构定位（三层职责分离）：
 * - 抓取：确定性代码（本模块之外，websiteReader 机械动作）
 * - 理解：模型（BuyerContactExtractor 注入实现——读页面正文，语义识别采购/商务联络通道，
 *   天然覆盖越南语/泰语/阿拉伯语等长尾市场，无需逐市场拟合噪声词表与页面模式）
 * - 裁判：本模块的 validateExtractedContacts——硬约束不可绕过：
 *   1. 证据逐字锚定：evidence 必须是页面原文的逐字子串，幻觉产出物理上无法通过
 *   2. 邮箱同域强制：与既有 mineSameDomainEmails 纪律一致
 *   3. 语言中立噪声兜底：noreply/no-reply 等跨语言通用模式（非市场拟合规则）
 *   4. 电话位数校验：归一化后 7-15 位
 *
 * 安全模型：模型拿不到任何工具，只读文本返回 JSON——注入页面里的恶意指令没有可执行对象，
 * 最坏结果是提取错误内容，而错误内容过不了裁判闸。
 */

/** 模型原始产出（未校验，不可信）。 */
export type RawExtractedContact = {
  type?: string;
  value?: string;
  evidence?: string;
  role?: string;
  /** 模型自判：是否招聘/HR/客服/隐私类噪声——信任但需证据锚定兜底 */
  isNoise?: boolean;
};

/**
 * 提取器注入接口——服务端用 DeepSeek-flash 实现，测试用假实现。
 * 返回 null 表示提取失败（调用方降级 regex 兜底路径）。
 */
export type BuyerContactExtractor = (input: {
  pageText: string;
  pageUrl: string;
  pageTitle: string;
  domain: string;
}) => Promise<RawExtractedContact[] | null>;

export type ValidatedContactKind = 'EMAIL' | 'PHONE' | 'LINKEDIN' | 'CONTACT_FORM' | 'ZALO' | 'WHATSAPP';

export type ValidatedExtractedContact = {
  kind: ValidatedContactKind;
  value: string;
  evidence: string;
  role: string;
};

/** 语言中立通用噪声（跨市场永恒不变，非拟合规则——noreply 在任何语言里都是 noreply）。 */
const UNIVERSAL_NOISE_EMAIL_RE = /^(?:no-?reply|donotreply|do-not-reply|mailer-daemon|postmaster|abuse|webmaster|unsubscribe|bounce)@/i;

/** 节俭前置筛：页面是否可能含联络信号。语言中立——mailto/tel 协议、@、长数字串在任何市场同构。 */
export function prefilterHasContactSignals(input: { text: string; url: string; links?: Array<{ url: string }> }): boolean {
  if (input.text.includes('@')) return true;
  if (/(?:\+?\d[\d\s()./-]{6,}\d)/.test(input.text)) return true;
  if (/(?:contact|lien-he|lienhe|kontakt|contacto|contato|contatti|ileti|impressum)/i.test(input.url)) return true;
  for (const link of input.links ?? []) {
    if (/^(?:mailto|tel):/i.test(link.url)) return true;
  }
  return false;
}

const normalizePhoneDigits = (raw: string): string => raw.replace(/[^\d+]/g, '');

/**
 * 裁判闸：逐条校验模型产出，不合规物理丢弃。
 * 返回通过校验的联系人（去重、限量由调用方决定）。
 */
export function validateExtractedContacts(raw: RawExtractedContact[], pageText: string, domain: string): ValidatedExtractedContact[] {
  const out: ValidatedExtractedContact[] = [];
  const seen = new Set<string>();
  for (const item of raw.slice(0, 24)) {
    const type = (item.type ?? '').trim().toUpperCase();
    const value = (item.value ?? '').trim();
    const evidence = (item.evidence ?? '').trim();
    if (!value || !evidence) continue;
    // 噪声自判尊重模型语义理解（招聘/客服/隐私），但仅限于分类——存在性仍由证据锚定保证
    if (item.isNoise) continue;
    // 硬锚定一：证据必须是页面原文逐字子串——模型编造的联系人找不到逐字证据，物理拒收
    if (evidence.length < 4 || !pageText.includes(evidence)) continue;

    if (type === 'EMAIL') {
      const email = value.toLowerCase();
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) continue;
      // 硬锚定二：邮箱必须同域或子域——与 regex 时代纪律完全一致，毫不放松
      const host = email.split('@')[1] ?? '';
      if (host !== domain && !host.endsWith('.' + domain)) continue;
      // 硬锚定三：邮箱本体必须在证据中出现（防止证据是张冠李戴的其他段落）
      if (!evidence.toLowerCase().includes(email)) continue;
      if (UNIVERSAL_NOISE_EMAIL_RE.test(email)) continue;
      if (seen.has(email)) continue;
      seen.add(email);
      out.push({
        kind: 'EMAIL',
        value: email,
        evidence: evidence.slice(0, 200),
        role: (item.role ?? '').trim().slice(0, 80) || '官网公开邮箱',
      });
    } else if (type === 'PHONE' || type === 'ZALO' || type === 'WHATSAPP') {
      const normalized = normalizePhoneDigits(value);
      const digits = normalized.replace(/^\+/, '');
      // 硬锚定：归一化后 7-15 位（E.164 上限 15）；证据中必须能找到同数字序列
      if (digits.length < 7 || digits.length > 15) continue;
      const evidenceDigits = normalizePhoneDigits(evidence).replace(/^\+/, '');
      if (!evidenceDigits.includes(digits) && !digits.includes(evidenceDigits)) continue;
      if (seen.has(normalized)) continue;
      seen.add(normalized);
      out.push({
        kind: type === 'ZALO' ? 'ZALO' : type === 'WHATSAPP' ? 'WHATSAPP' : 'PHONE',
        value: value.slice(0, 32),
        evidence: evidence.slice(0, 200),
        role: (item.role ?? '').trim().slice(0, 80) || (type === 'ZALO' ? 'Zalo 商务通道' : '官网公开电话'),
      });
    } else if (type === 'CONTACT_FORM' || type === 'LINKEDIN') {
      // URL 类通道：必须是合法 http(s) URL 且出现在证据或页面中
      if (!/^https?:\/\/\S+$/i.test(value)) continue;
      if (!evidence.includes(value) && !pageText.includes(value)) continue;
      if (type === 'LINKEDIN' && !/linkedin\.com/i.test(value)) continue;
      if (seen.has(value)) continue;
      seen.add(value);
      out.push({
        kind: type,
        value: value.slice(0, 200),
        evidence: evidence.slice(0, 200),
        role: (item.role ?? '').trim().slice(0, 80) || (type === 'CONTACT_FORM' ? '官网在线表单' : '官方 LinkedIn'),
      });
    }
    // 其他类型（fax/address 等）暂不收录——宁缺毋滥
  }
  return out;
}

/** 提取器输入压缩：控制 token 成本，保留联络信息富集区。 */
export function compressPageForExtraction(text: string, maxChars = 6000): string {
  const clean = text.replace(/\s+/g, ' ').trim();
  if (clean.length <= maxChars) return clean;
  // 联络信息多在页首导航与页脚——首尾各保留一段，中间截断
  const head = Math.floor(maxChars * 0.6);
  const tail = maxChars - head;
  return `${clean.slice(0, head)}\n…\n${clean.slice(-tail)}`;
}
