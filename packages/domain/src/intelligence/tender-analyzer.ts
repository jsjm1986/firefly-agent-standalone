/**
 * 跨行业通用公共采购标书与清单（BOQ）结构化分析器。
 * 仅从明确的公开原文提取数量折算、成套/分项范围与换供/合规条件，绝不编造缺失数字或授权。
 */

export type TenderQuantityLine = {
  itemNo?: string;
  specCode?: string;
  packageCount: number;
  unitsPerPackage: number;
  totalUnits: number;
  unitLabel: string;
  bundledWithAccessories: boolean;
  rawText: string;
};

export type TenderQuantitySummary = {
  lines: TenderQuantityLine[];
  grandTotalUnits: number;
  bySpec: Record<string, number>;
  hasBundledScope: boolean;
};

export type TenderConditionGate =
  | 'PRIOR_CONSENT'
  | 'EXCLUSIVE'
  | 'TECHNICAL'
  | 'QUALIFICATION'
  | 'REPRESENTATIVE'
  | 'ALTERNATIVES'
  | 'NO_BUY';

export type TenderConditionHit = {
  gate: TenderConditionGate;
  excerpt: string;
};

export type TenderScopeAnalysis = {
  bundledPackage: boolean;
  domesticOnly: boolean;
  contractDuration?: string;
  conditions: TenderConditionHit[];
};

const clean = (s: string) => s.normalize('NFC').replace(/\s+/g, ' ').trim();

const BUNDLED_PATTERN =
  /\b(?:kèm\s+phụ\s+kiện|và\s+phụ\s+kiện|chuỗi\s+cách\s+điện|with\s+(?:accessories|fittings|hardware|installation)|turnkey|epc|complete\s+assembly|fornecimento\s+e\s+instalação|com\s+acessórios|con\s+accesorios)\b|配套|成套|含金具|含配件|总包|交钥匙/iu;

const DOMESTIC_PATTERN =
  /\b(?:trong\s+nước|domestic\s+only|local\s+bidders?\s+only|participação\s+exclusiva\s+de\s+me\/epp|nacional\s+exclusiv[ao])\b|当地采购|国内招标|仅限本地/iu;

const SPEC_PATTERN = /\b([A-Z]{1,4}\d{2,5}(?:\s?[A-Z]{1,3})?)\b/;

function parseNumber(raw: string): number {
  const s = raw.trim();
  if (/^\d{1,3}(?:\.\d{3})+(?:,\d+)?$/.test(s)) return Number(s.replace(/\./g, '').replace(',', '.'));
  if (/^\d{1,3}(?:,\d{3})+(?:\.\d+)?$/.test(s)) return Number(s.replace(/,/g, ''));
  return Number(s.replace(',', '.'));
}

/**
 * 解析包含明确数量与组串/套系倍率的清单行（跨行业通用）。
 * 支持显式组合如 `124` 串 × `(1x9 bát U70 BP)`、`42` 串 × `(2x10)`、`500 sets (12 pcs/set)`、`3.100 pcs`。
 */
export function analyzeTenderQuantities(
  items: Array<{ itemNo?: string; packageCount?: number; description: string; unitLabel?: string }>,
): TenderQuantitySummary {
  const lines: TenderQuantityLine[] = [];
  const bySpec: Record<string, number> = {};
  let grandTotalUnits = 0;
  let hasBundledScope = false;

  for (const item of items) {
    const raw = clean(item.description);
    if (!raw) continue;
    const bundled = BUNDLED_PATTERN.test(raw);
    if (bundled) hasBundledScope = true;

    let packageCount =
      typeof item.packageCount === 'number' && Number.isFinite(item.packageCount) && item.packageCount > 0 ? item.packageCount : 0;
    let unitsPerPackage = 1;

    // 显式倍率表达式：(1x9 ...), (2x10 ...), (2×9), (12 pcs/set)
    const mult = /\(\s*(\d{1,3})\s*[x×*]\s*(\d{1,3})\b/i.exec(raw);
    if (mult) {
      const a = Number(mult[1]);
      const b = Number(mult[2]);
      if (a > 0 && b > 0 && a * b <= 10_000) unitsPerPackage = a * b;
    } else {
      const perSet = /\b(\d{1,4})\s*(?:pcs|units?|pieces?|bát|cái|chiếc|片|件|只)\s*\/\s*(?:set|string|chuỗi|bộ|pack|kit|串|套)\b/i.exec(
        raw,
      );
      if (perSet) {
        const n = Number(perSet[1]);
        if (n > 0 && n <= 10_000) unitsPerPackage = n;
      }
    }

    if (!packageCount) {
      const qtyMatch =
        /\b(\d{1,3}(?:[.,]\d{3})+|\d{1,7})\s*(?:chuỗi|bộ|sets?|strings?|pcs|pieces?|units?|pç|unid\.?|ea|ea\.|片|串|套|台|件)(?![\p{L}\p{N}])/iu.exec(
          raw,
        );
      if (qtyMatch) {
        const parsed = parseNumber(qtyMatch[1]!);
        if (Number.isFinite(parsed) && parsed > 0) packageCount = parsed;
      }
    }

    if (!packageCount) continue;
    const totalUnits = Math.round(packageCount * unitsPerPackage);
    const specMatch =
      /\b(U\d{2,3}\s?[A-Z]{1,3})\b/i.exec(raw) ??
      /\b(?:model|type|code|spec|型号|规格)\s*[:#-]?\s*([A-Z0-9][A-Z0-9-]{2,18})\b/i.exec(raw) ??
      SPEC_PATTERN.exec(raw);
    const specCode = specMatch?.[1]?.replace(/\s+/g, ' ').toUpperCase();
    const unitLabel = item.unitLabel?.trim() || (unitsPerPackage > 1 ? 'units' : 'pcs');

    lines.push({
      ...(item.itemNo ? { itemNo: item.itemNo } : {}),
      ...(specCode ? { specCode } : {}),
      packageCount,
      unitsPerPackage,
      totalUnits,
      unitLabel,
      bundledWithAccessories: bundled,
      rawText: raw.slice(0, 320),
    });
    grandTotalUnits += totalUnits;
    if (specCode) bySpec[specCode] = (bySpec[specCode] ?? 0) + totalUnits;
  }

  return { lines, grandTotalUnits, bySpec, hasBundledScope };
}

const CONDITION_RULES: Array<{ gate: TenderConditionGate; pattern: RegExp }> = [
  {
    gate: 'PRIOR_CONSENT',
    pattern:
      /(?:não\s+poderá\s+subcontratar[^.]{0,180}(?:anuência|autorização|aprovação)|subcontract(?:ing)?[^.]{0,140}(?:prior\s+(?:written\s+)?(?:consent|approval|notice))|chuyển\s+nhượng\s+thầu[^.]{0,120}(?:chấp\s+thuận|đồng\s+ý)|分包[^。]{0,60}(?:事先|提前|书面)(?:通知|同意|批准))/iu,
  },
  {
    gate: 'TECHNICAL',
    pattern:
      /(?:ensaios?\s+fornecidos\s+pelo\s+fabricante|certificado\s+de\s+inspeção|type\s+test\s+(?:report|certificate)|manufacturer(?:'s)?\s+test\s+(?:report|data)|chứng\s+chỉ\s+(?:co\/cq|type\s+test)|biên\s+bản\s+thử\s+nghiệm\s+điển\s+hình|型式试验|制造商试验|试样验收)/iu,
  },
  {
    gate: 'EXCLUSIVE',
    pattern:
      /(?:đại\s+lý\s+độc\s+quyền|nhà\s+phân\s+phối\s+độc\s+quyền|sole\s+(?:source|authorized\s+distributor)|exclusive\s+(?:agency|distributor|brand|manufacturer)|marca\s+exclusiva|独家代理|单一品牌|指定唯一品牌)/iu,
  },
  {
    gate: 'REPRESENTATIVE',
    pattern:
      /(?:representante\s+legal\s+no\s+brasil|local\s+representative\s+(?:is\s+)?required|authorized\s+local\s+agent|当地代表|本地代理)/iu,
  },
  {
    gate: 'QUALIFICATION',
    pattern:
      /(?:vendor\s+(?:pre-?qualification|registration)|foreign\s+(?:suppliers?|manufacturers?)\s+registration|cadastro\s+de\s+fornecedores|pre-?qualified\s+vendors?|供应商(?:准入|预审|注册))/iu,
  },
  {
    gate: 'ALTERNATIVES',
    pattern:
      /(?:or\s+approved\s+equal|equivalent\s+(?:brand|manufacturer)\s+(?:allowed|accepted)|hoặc\s+tương\s+đương|ou\s+equivalente|备选(?:供应商|品牌)|等效替代)/iu,
  },
  {
    gate: 'NO_BUY',
    pattern: /(?:not\s+accepting\s+new\s+suppliers|in-?house\s+manufactured\s+only|暂停(?:新)?供应商准入|仅自产不外采)/iu,
  },
];

/**
 * 从跨语种标书、合同范本或企业官网文本提取采购范围与换供/准入条件。
 */
export function analyzeTenderScopeAndConditions(text: string): TenderScopeAnalysis {
  const normalized = clean(text);
  const bundledPackage = BUNDLED_PATTERN.test(normalized);
  const domesticOnly = DOMESTIC_PATTERN.test(normalized);

  const durationMatch =
    /(?:prazo\s+de\s+vigência\s*[:\-]?\s*([^.;]{3,40})|thời\s+gian\s+thực\s+hiện\s+(?:gói\s+thầu|hợp\s+đồng)\s*[:\-]?\s*([^.;]{2,40})|contract\s+(?:duration|period|term)\s*[:\-]?\s*([^.;]{3,40}))/iu.exec(
      normalized,
    );
  const contractDuration = clean(durationMatch?.[1] ?? durationMatch?.[2] ?? durationMatch?.[3] ?? '') || undefined;

  const conditions: TenderConditionHit[] = [];
  const seen = new Set<TenderConditionGate>();
  for (const rule of CONDITION_RULES) {
    if (seen.has(rule.gate)) continue;
    const m = rule.pattern.exec(normalized);
    if (!m) continue;
    seen.add(rule.gate);
    const start = Math.max(0, m.index - 24);
    const end = Math.min(normalized.length, m.index + m[0].length + 40);
    conditions.push({ gate: rule.gate, excerpt: clean(normalized.slice(start, end)).slice(0, 220) });
  }

  return {
    bundledPackage,
    domesticOnly,
    ...(contractDuration ? { contractDuration } : {}),
    conditions,
  };
}
