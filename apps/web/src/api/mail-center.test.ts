import { describe, expect, it } from 'vitest';
import {
  defaultMailLanguageForCountry,
  isPredominantlyChineseText,
  mailPreviewSnippet,
  parseBilingualMail,
  splitSubjectAndBody,
} from './mail-center';

describe('mail-center 双语邮件解析工具', () => {
  it('能正确拆分 Subject / 主题与邮件正文', () => {
    expect(splitSubjectAndBody('Subject: RFQ 132kV Insulators\n\nPlease quote 500 pcs.')).toEqual({
      subject: 'RFQ 132kV Insulators',
      body: 'Please quote 500 pcs.',
    });
    expect(splitSubjectAndBody('主题：132kV 绝缘子询盘\n\n请报 500 片价格。')).toEqual({
      subject: '132kV 绝缘子询盘',
      body: '请报 500 片价格。',
    });
  });

  it('准确识别尚未翻译的外语来信与已完成双语对照的邮件', () => {
    const untranslated = parseBilingualMail({
      originalText: 'Subject: Catalog Request\n\nCould you suggest a short list for 132kV lines?',
      chineseText: 'Subject: Catalog Request\n\nCould you suggest a short list for 132kV lines?',
    });
    expect(untranslated.needsTranslation).toBe(true);
    expect(untranslated.hasDistinctChinese).toBe(false);
    expect(untranslated.originalSubject).toBe('Catalog Request');

    const bilingual = parseBilingualMail({
      originalText: 'Subject: Catalog Request\n\nCould you suggest a short list for 132kV lines?',
      chineseText: '主题：目录咨询\n\n请问能否推荐适用于 132kV 线路的型号清单？',
    });
    expect(bilingual.needsTranslation).toBe(false);
    expect(bilingual.hasDistinctChinese).toBe(true);
    expect(bilingual.chineseSubject).toBe('目录咨询');
    expect(bilingual.chineseBody).toContain('132kV');

    const preview = mailPreviewSnippet({
      originalText: 'Subject: Catalog Request\n\nCould you suggest a short list for 132kV lines?',
      chineseText: '主题：目录咨询\n\n请问能否推荐适用于 132kV 线路的型号清单？',
    });
    expect(preview.subject).toBe('目录咨询');
    expect(preview.needsTranslation).toBe(false);
  });

  it('纯中文人工备注不误判为待译外语，并按国家推断默认发信语种', () => {
    expect(isPredominantlyChineseText('好的，目录已附上，周五前提供正式报价。')).toBe(true);
    expect(
      parseBilingualMail({
        originalText: '好的，目录已附上，周五前提供正式报价。',
        chineseText: '好的，目录已附上，周五前提供正式报价。',
      }).needsTranslation,
    ).toBe(false);

    expect(defaultMailLanguageForCountry('DE')).toBe('Deutsch');
    expect(defaultMailLanguageForCountry('BR')).toBe('Português');
    expect(defaultMailLanguageForCountry('MX')).toBe('Español');
    expect(defaultMailLanguageForCountry('US')).toBe('English');
  });
});
