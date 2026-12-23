import { describe, expect, it } from 'vitest';
import { detectLetterLanguage } from '../src/state-machines/letter-language.js';

describe('买家来信语言检测', () => {
  it('英语商务信检出 English', () => {
    const letter =
      'Dear Sir, we are interested in your PTC thermistor products for our automotive assembly line. Please send us your best price and quotation for 10000 units. Thank you and best regards.';
    expect(detectLetterLanguage(letter)).toBe('English');
  });

  it('西语商务信检出 Spanish（墨西哥买家——国码窄映射的盲区）', () => {
    const letter =
      'Estimado señor, estamos interesados en sus productos de termistores PTC para nuestra línea de ensamblaje. Por favor envíenos su mejor precio y cotización. Gracias y saludos cordiales.';
    expect(detectLetterLanguage(letter)).toBe('Spanish');
  });

  it('葡语商务信检出 Portuguese', () => {
    const letter =
      'Prezado senhor, estamos interessados em seus produtos de termistores para nossa linha de montagem. Por favor, envie-nos seu melhor preço e cotação. Obrigado e saudações cordiais.';
    expect(detectLetterLanguage(letter)).toBe('Portuguese');
  });

  it('法语商务信检出 French', () => {
    const letter =
      'Monsieur, nous sommes intéressés par vos produits de thermistances pour notre ligne de production. Merci de nous envoyer votre meilleur prix et votre devis détaillé avec les conditions de livraison.';
    expect(detectLetterLanguage(letter)).toBe('French');
  });

  it('德语商务信检出 German', () => {
    const letter =
      'Sehr geehrte Damen und Herren, wir interessieren uns für Ihre Thermistor-Produkte für unsere Produktionslinie. Bitte senden Sie uns Ihr bestes Angebot und Preis für 10000 Stück. Vielen Dank und freundliche Grüße.';
    expect(detectLetterLanguage(letter)).toBe('German');
  });

  it('俄语信检出 Russian（西里尔脚本铁证——国码映射压根没有的语言）', () => {
    const letter =
      '\u0443\u0432\u0430\u0436\u0430\u0435\u043c\u044b\u0439 \u043c\u044b \u0437\u0430\u0438\u043d\u0442\u0435\u0440\u0435\u0441\u043e\u0432\u0430\u043d\u044b \u0432 \u0432\u0430\u0448\u0438\u0445 \u0442\u0435\u0440\u043c\u0438\u0441\u0442\u043e\u0440\u0430\u0445 \u0434\u043b\u044f \u043f\u0440\u043e\u0438\u0437\u0432\u043e\u0434\u0441\u0442\u0432\u0430 \u043f\u0440\u0438\u0441\u043b\u0438\u0442\u0435 \u0446\u0435\u043d\u0443 \u0438 \u043f\u0440\u0435\u0434\u043b\u043e\u0436\u0435\u043d\u0438\u0435 \u0441\u043f\u0430\u0441\u0438\u0431\u043e';
    expect(detectLetterLanguage(letter)).toBe('Russian');
  });

  it('阿拉伯语信检出 Arabic', () => {
    const letter = 'السيد المحترم، نحن مهتمون بمنتجاتكم من المقاومات الحرارية لخط الإنتاج لدينا. يرجى إرسال أفضل الأسعار والعرض الخاص بكم.';
    expect(detectLetterLanguage(letter)).toBe('Arabic');
  });

  it('中文信检出 Chinese', () => {
    const letter = '尊敬的先生，我们对贵公司的热敏电阻产品很感兴趣，希望用于我们的生产线。请发送贵方最优惠的价格和报价单，谢谢。';
    expect(detectLetterLanguage(letter)).toBe('Chinese');
  });

  it('短文本证据不足返回 null（回落国码映射）', () => {
    expect(detectLetterLanguage('ok')).toBeNull();
    expect(detectLetterLanguage('')).toBeNull();
  });

  it('中英混杂买家（华人采购）证据不足不妄判', () => {
    const mixed = 'Hello 你好 please quote 报价 thank you 谢谢 price 价格';
    // 混合文本——允许 null 或任何其一，关键是不崩溃不误判为无关语言
    const result = detectLetterLanguage(mixed);
    expect([null, 'English', 'Chinese']).toContain(result);
  });
});

/* 越南语检测锁（2026-12-23 生产缺陷根治）：检测器原本零越南语指纹，
 * 越南语买家来信检测落空→国码兜底 English→越南客户收到英语回复。
 * 样本取自 PTC1 真实导入来信（去标识化保留语言特征）。 */
describe('detectLetterLanguage 越南语', () => {
  it('越南语商务来信正检测（真实样本特征）', () => {
    const vn =
      'Kính gửi Quý Công ty, chúng tôi đã nhận được thư của Quý Công ty. ' +
      'Đợt mua sắm cách điện đường dây tiếp theo dự kiến trong tháng 3/2027. ' +
      'Đề nghị Quý Công ty gửi hồ sơ năng lực nhà cung cấp và báo cáo thử nghiệm kiểu loại ' +
      'theo IEC 60383 cho các mã U120B và U160B để chúng tôi xem xét đưa vào danh sách.';
    expect(detectLetterLanguage(vn)).toBe('Vietnamese');
  });

  it('短越南语追信正检测（密度足够即判决）', () => {
    const vn = 'Bổ sung: đề nghị Quý Công ty cho biết thời hạn hiệu lực báo giá và số lượng đặt hàng tối thiểu cho các mã trên.';
    expect(detectLetterLanguage(vn)).toBe('Vietnamese');
  });

  it('法语不误判为越南语（ê/ô/â 共享但无声调叠置）', () => {
    const fr =
      'Madame, Monsieur, nous vous remercions de votre message. ' +
      "Notre prochaine campagne d'achat est prévue pour le premier trimestre. " +
      'Veuillez nous faire parvenir votre dossier de qualification fournisseur.';
    expect(detectLetterLanguage(fr)).not.toBe('Vietnamese');
  });

  it('葡萄牙语不误判为越南语（ã/õ 干扰隔离）', () => {
    const pt =
      'Prezados senhores, agradecemos a sua mensagem. ' +
      'A nossa próxima aquisição está prevista para o primeiro trimestre de 2027. ' +
      'Solicitamos o envio do dossiê de qualificação de fornecedores e relatórios de ensaios.';
    expect(detectLetterLanguage(pt)).not.toBe('Vietnamese');
  });

  it('英语不误判为越南语', () => {
    const en =
      'Dear Sirs, thank you for your message. Our next procurement of line insulators ' +
      'is planned for the first quarter of 2027. Please send your supplier qualification ' +
      'dossier and type test reports according to IEC 60383.';
    expect(detectLetterLanguage(en)).toBe('English');
  });
});
