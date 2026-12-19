/**
 * 入池主体质量闸（BE-04 / BE-00 合并实施）。
 *
 * 12-18 生产事故实证：自动入池仅有 matchScore≥65 一道门槛，AI 提取噪声直进客户池——
 * `mtcp.com.sa`（域名字符串）、`Tempered/Toughed Glass`（产品描述）、
 * `Chiller & AC Spare Parts Saudi Arabia`（品类短语）堂而皇之成为「客户」。
 *
 * 设计纪律：高精确度机械规则——宁可漏拦、不可冤拦。只拦截「无论如何都不可能是
 * 法人主体名称」的形态；一切语义模糊的判断留给 AI 研判与人工复核。演练（EXERCISE）
 * 来源按用户决策豁免——演示数据诚实分区保留，但非演练来源不得夹带占位数据。
 */

export type IntakeQualityInput = {
  legalName: string;
  domain?: string | null | undefined;
  email?: string | null | undefined;
  sourceType?: string | null | undefined;
};

export type IntakeQualityVerdict = { ok: true } | { ok: false; reason: string };

/** 纯域名形态：`mtcp.com.sa` / `eps-ltd.kz`——域名永远不是法人主体名称。 */
const DOMAIN_SHAPED_RE = /^[a-z0-9][a-z0-9.-]*\.[a-z]{2,}(\.[a-z]{2,})?$/i;

/**
 * 实体指称词（多语种，词边界匹配）：名称含任一即视为「自称是某个组织」。
 * 刻意收窄——只做拒否规则的豁免依据，不做通过依据。
 */
const ENTITY_DESIGNATOR_RE =
  /(?:^|[\s(«"'])((gmbh|llc|ltd|limited|inc|incorporated|company|co|group|corp|corporation|enterprises|industries|industrial|holdings|trading|contracting|sdn|bhd|aktiebolag|ab|oy|sarl|sa|ag|kg|ao|ао|ооо|зао|شركة|مؤسسة|مصنع)(?:[.,\s)»"']|$))/i;

/** 结构性噪声：斜杠并列（`Tempered/Toughed Glass`）或连词并列（`A & B`）。 */
function hasStructuralNoise(name: string): boolean {
  if (name.includes('/')) return true;
  if (/\s&\s/.test(name)) return true;
  return false;
}

/** 占位域名（真实生成器模式）：fake 网关 `.example`、补全管线 `.invalid`、保留文档 example.com 系。 */
export function isPlaceholderDomain(domain: string): boolean {
  const d = domain.trim().toLowerCase();
  if (!d) return false;
  return d.endsWith('.invalid') || d.endsWith('.example') || /^example\.(com|org|net)$/.test(d);
}

/** 占位邮箱：域部分命中占位域名即视为占位（本地部分不臆测——真实企业也会有 info@ 类常规前缀）。 */
export function isPlaceholderEmail(email: string): boolean {
  const at = email.lastIndexOf('@');
  if (at < 0) return false;
  return isPlaceholderDomain(email.slice(at + 1));
}

/**
 * 入池质量评估。返回 `{ ok: false, reason }` 时调用方必须拒绝入池并如实告知原因——
 * 不得静默丢弃（静默丢弃与静默入池是同一种不诚实）。
 */
export function assessIntakeQuality(input: IntakeQualityInput): IntakeQualityVerdict {
  // 演练来源豁免（用户决策：演练数据分区保留演示能力，不占位黑名单）
  if (input.sourceType === 'EXERCISE') return { ok: true };

  const name = input.legalName.trim();
  if (DOMAIN_SHAPED_RE.test(name)) {
    return { ok: false, reason: `「${name}」是域名字符串而非企业名称——AI 提取噪声，不具备入池资格` };
  }
  if (hasStructuralNoise(name) && !ENTITY_DESIGNATOR_RE.test(name)) {
    return {
      ok: false,
      reason: `「${name}」是产品/品类描述短语而非企业名称（无任何实体指称）——AI 提取噪声，不具备入池资格`,
    };
  }
  if (input.domain && isPlaceholderDomain(input.domain)) {
    return { ok: false, reason: `域名 ${input.domain} 是占位数据——非真实企业不得入池` };
  }
  return { ok: true };
}
