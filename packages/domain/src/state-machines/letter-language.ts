/**
 * 买家实际来信语言检测（安全终审 Wave 2）。
 *
 * 事故背景：回复语言此前只看国码窄映射（inferReplyLanguage）——墨西哥买家
 * 用西语写信收到英语回复、俄语买家压根没有映射。国码是注册地猜测，来信
 * 语言才是沟通事实；检测层不信国码，只信文字本身。
 *
 * 检测纪律：
 * - 非拉丁文字（西里尔/阿拉伯/中日韩）脚本即证据，高置信直判；
 * - 拉丁文字用语言高频停用词计数（停用词是统计指纹，比常见词表稳）；
 * - 证据不足（短文本/混合/无命中）返回 null——调用方回落既有国码映射，
 *   宁可回落也不妄判。
 */

export type LetterLanguage =
  | 'English'
  | 'Spanish'
  | 'Portuguese'
  | 'French'
  | 'German'
  | 'Italian'
  | 'Russian'
  | 'Arabic'
  | 'Chinese'
  | 'Japanese'
  | 'Korean'
  | 'Vietnamese';

/** 拉丁语系停用词指纹：每语言取在该语言高频、在他语言低频的区分性词。 */
const LATIN_STOPWORDS: Record<string, string[]> = {
  Spanish: [
    'el',
    'la',
    'los',
    'las',
    'de',
    'en',
    'para',
    'por',
    'una',
    'usted',
    'está',
    'estamos',
    'gracias',
    'precio',
    'cotización',
    'hola',
    'buenos',
    'sí',
    'también',
    'ñ',
  ],
  Portuguese: [
    'o',
    'a',
    'os',
    'as',
    'de',
    'em',
    'para',
    'por',
    'uma',
    'você',
    'está',
    'obrigado',
    'obrigada',
    'preço',
    'cotação',
    'olá',
    'sim',
    'também',
    'não',
    'ão',
  ],
  French: [
    'le',
    'la',
    'les',
    'de',
    'des',
    'en',
    'pour',
    'une',
    'vous',
    'est',
    'nous',
    'merci',
    'prix',
    'devis',
    'bonjour',
    'oui',
    'aussi',
    'avec',
    'dans',
    'ç',
  ],
  German: [
    'der',
    'die',
    'das',
    'und',
    'für',
    'mit',
    'sie',
    'ist',
    'wir',
    'danke',
    'preis',
    'angebot',
    'hallo',
    'guten',
    'ja',
    'auch',
    'nicht',
    'ein',
    'eine',
    'ß',
  ],
  Italian: [
    'il',
    'la',
    'di',
    'in',
    'per',
    'una',
    'lei',
    'è',
    'grazie',
    'prezzo',
    'preventivo',
    'buongiorno',
    'sì',
    'anche',
    'non',
    'con',
    'gli',
    'della',
  ],
  English: [
    'the',
    'and',
    'for',
    'with',
    'you',
    'your',
    'is',
    'are',
    'we',
    'thanks',
    'thank',
    'price',
    'quote',
    'quotation',
    'hello',
    'dear',
    'please',
    'yes',
    'also',
    'not',
  ],
};

/** 字母语言归一：去重音折叠到 a-z，西/葡/法/德特色字符先行计数再折叠。 */
function normalizeLatin(text: string): string {
  return text
    .toLowerCase()
    .replace(/[àáâä]/g, 'a')
    .replace(/[èéêë]/g, 'e')
    .replace(/[ìíîï]/g, 'i')
    .replace(/[òóôö]/g, 'o')
    .replace(/[ùúûü]/g, 'u')
    .replace(/[ç]/g, 'c')
    .replace(/[ñ]/g, 'n')
    .replace(/[ß]/g, 'ss');
}

function countScript(text: string, range: RegExp): number {
  const matches = text.match(range);
  return matches ? matches.length : 0;
}

/**
 * 检测来信语言。输入为买家消息原文（拼接主题+正文更佳）。
 * 返回 null = 证据不足，调用方回落国码映射。
 */
export function detectLetterLanguage(text: string): LetterLanguage | null {
  const clean = text.replace(/\s+/g, ' ').trim();
  if (clean.length < 24) return null;

  // 非拉丁脚本：字符类计数占比判决（脚本即铁证）
  const letters = clean.replace(/[\s\p{P}\p{N}]/gu, '');
  if (letters.length >= 8) {
    const cyrillic = countScript(letters, /[\u0400-\u04FF]/g);
    const arabic = countScript(letters, /[\u0600-\u06FF\u0750-\u077F]/g);
    const cjk = countScript(letters, /[\u4E00-\u9FFF]/g);
    const kana = countScript(letters, /[\u3040-\u30FF]/g);
    const hangul = countScript(letters, /[\uAC00-\uD7AF\u1100-\u11FF]/g);
    const total = letters.length;
    if (cyrillic / total > 0.5) return 'Russian';
    if (arabic / total > 0.5) return 'Arabic';
    if (kana / total > 0.3) return 'Japanese';
    if (hangul / total > 0.5) return 'Korean';
    if (cjk / total > 0.5) return 'Chinese';
  }

  // 越南语：双重标记预组元音+特有字母密度判决（拉丁脚本段内、停用词指纹之前）。
  // đ/ă/ơ/ư 与「抑扬/尖角/钩/ tilde/下点」声调叠置元音（ấ/ầ/ế/ố/ộ/ứ…）在西/葡/法/德
  // 商务文本中零分布——这些字符是越语文字系统的独有发明，密度即铁证，无需停用词。
  // 真实越语商务来信密度典型 4-12%；阈值 2%+绝对数 4 防偶遇噪声（如名录引用）。*/
  {
    const vnDistinctive = countScript(letters, /[đĐăĂơƠưƯấẤầẦẩẨẫẪậẬắẮằẰẳẲẵẴặẶếẾềỀểỂễỄệỆốỐồỒổỔỗỖộỘớỚờỜởỞỡỠợỢứỨừỪửỬữỮựỰ]/g);
    if (vnDistinctive >= 4 && vnDistinctive / letters.length > 0.02) return 'Vietnamese';
  }

  // 拉丁语系：停用词计数 fingerprint。特色字符（ñ/ã/ç/ß/ accented capitals 习惯）先加权。
  const lowered = clean.toLowerCase();
  const normalized = normalizeLatin(clean);
  const tokens = normalized.match(/[a-z]+/g) ?? [];
  if (tokens.length < 12) return null;
  const tokenSet = tokens;

  const scores: Record<string, number> = {};
  for (const [lang, words] of Object.entries(LATIN_STOPWORDS)) {
    let score = 0;
    for (const w of words) {
      if (w.length === 1) continue; // 单字符特征（ñ/ç/ß）单独处理
      const ww = normalizeLatin(w);
      for (const t of tokenSet) if (t === ww) score += 1;
    }
    scores[lang] = score;
  }
  // 特色字符加成——ñ 几乎只在西语、ão 几乎只在葡语、ß 只在德语
  if (/ñ/.test(lowered)) scores['Spanish'] = (scores['Spanish'] ?? 0) + 3;
  if (/[ãõ]/.test(lowered)) scores['Portuguese'] = (scores['Portuguese'] ?? 0) + 3;
  if (/ß/.test(lowered)) scores['German'] = (scores['German'] ?? 0) + 3;
  if (/[àâçéèêëîïôùû]/.test(lowered)) scores['French'] = (scores['French'] ?? 0) + 1;
  if (/[äöü]/.test(lowered)) scores['German'] = (scores['German'] ?? 0) + 1;

  const ranked = Object.entries(scores).sort((a, b) => b[1] - a[1]);
  const top = ranked[0];
  const second = ranked[1];
  if (!top || top[1] < 3) return null;
  // 领先不足即证据不足——混合语言/太短容易误判，回落国码映射更稳。
  if (second && top[1] < second[1] * 1.4) return null;
  return top[0] as LetterLanguage;
}
