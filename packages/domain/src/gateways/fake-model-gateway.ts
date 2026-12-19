/**
 * FakeModelGateway —— 逐行语义移植自旧系统 `系统文件/apps/api/dist/src/model/fake-model-gateway.js`。
 * 电力行业演示只用于对应产品，其他业务使用通用的模拟场景。
 *
 * 用途：本地开发、测试与 demo；`production` 环境禁止使用（由 server 装配层把关）。
 */
import { directory } from '../market/market-scope.js';
import type {
  ChatMessage,
  ChatResult,
  ChatTool,
  ContentInput,
  ContentLocalizationInput,
  ContentResult,
  ConversationReplyInput,
  DiscoveryInput,
  DiscoveryResult,
  EnterpriseProfileInput,
  FollowUpInput,
  FollowUpResult,
  LocalizedContent,
  LocalizedOutreach,
  MarketAnalysisInput,
  MarketResult,
  ModelGateway,
  OpportunityInput,
  OpportunityResult,
  OutreachInput,
  OutreachLocalizationInput,
  OutreachResult,
  ProfileResult,
  ReplyResult,
  ReviewInput,
  ReviewResult,
  InquiryInput,
  InquiryResult,
} from './model-gateway.js';
import type { ScreenshotParseInput, ScreenshotParseResult } from './conversation-screenshot-parser.js';

function languageLabel(language: string): string {
  const labels: Record<string, string> = {
    English: '英文',
    Spanish: '西班牙语',
    Portuguese: '葡萄牙语',
    Arabic: '阿拉伯语',
    French: '法语',
  };
  return labels[language] ?? language;
}

const powerDemo = (product: unknown) => /绝缘子|输配电|输电线路|insulator/i.test(String(product ?? ''));

export class FakeModelGateway implements ModelGateway {
  async generateEnterpriseProfile(input: EnterpriseProfileInput): Promise<ProfileResult> {
    const text = input.sourceText;
    const voltage = text.match(/\b(?:70|110|132|220|330|400|500)\s*(?:-|–|—|to)?\s*(?:110|132|220|330|400|500)?\s*kV\b/i)?.[0] ?? '待核验';
    const hasIec = /IEC/i.test(text);
    const labeled = input.sources.flatMap((source) => {
      const title = source.title ?? '';
      const lines = (source.extractedText ?? '').split(/\r?\n/).map((line) => line.trim());
      const context = title.match(/^企业画像对话补充 · (.+) · 应用场景$/)?.[1];
      const core = lines.find((line) => /^(主营产品|产品名称|主营服务|服务名称|产品或服务)[:：]/.test(line));
      const name = core?.replace(/^(主营产品|产品名称|主营服务|服务名称|产品或服务)[:：]\s*/, '') || context;
      if (!name || name.length < 2 || name.length > 120) return [];
      const use = context ? source.extractedText.trim() : lines.find((line) => /^(主要用途|服务场景|应用场景|产品用途)[:：]/.test(line));
      const fact = (category: string, line: string) => ({
        category,
        claimText: line,
        product: name,
        confidence: 0.95,
        sensitive: /价格|成本|交期|产能|证书/.test(line),
        evidenceSourceId: source.id,
        evidenceExcerpt: line,
      });
      return [...(core ? [fact('core_product', core)] : []), ...(use ? [fact('application', use)] : [])];
    });
    const product = labeled[0]?.product ?? (/绝缘子|insulator/i.test(text) ? '玻璃与复合绝缘子' : '待从资料确认的核心产品');
    const firstSourceId = input.sources[0]?.id;
    const power = powerDemo(product);
    const names = [...new Set(labeled.filter((c) => c.category === 'core_product').map((c) => c.product))];
    const segments = [
      ...new Set(
        input.sources.flatMap(
          (s) =>
            s.extractedText
              ?.split(/\r?\n/)
              .flatMap((line) => line.match(/^(?:目标客户|客户类型|适用客户)[:：]\s*(.+)$/)?.[1]?.trim() || []) ?? [],
        ),
      ),
    ];
    return {
      provider: 'firefly',
      model: 'deterministic-demo-v1',
      mode: 'simulated',
      profile: {
        companySummary: {
          zh: `${input.company.displayName} 的企业画像模拟草稿，已基于 ${input.sources.length} 份资料生成，所有结论仍需人工复核。`,
          en: `A simulated enterprise-profile draft for ${input.company.displayName}, generated from ${input.sources.length} source document(s) and pending human review.`,
        },
        companyIdentity: {
          businessNature: power ? '工业制造企业（模拟识别）' : '企业类型待确认',
          developmentStage: '待确认',
          headquarters: '待确认',
          facilities: [],
          businessScope: names.length ? names : [product],
        },
        coreProducts: (names.length ? names : [product]).map((nameZh) => ({
          nameZh,
          nameEn: nameZh === '玻璃与复合绝缘子' ? 'Glass and composite insulators' : 'Pending verification',
          specifications: powerDemo(nameZh) && voltage !== '待核验' ? [voltage] : [],
          standards: hasIec && powerDemo(nameZh) ? ['IEC（具体标准号待逐条核验）'] : [],
        })),
        manufacturingCapability: {
          processes: [],
          equipment: [],
          capacityStatements: [],
          qualityControls: hasIec ? ['资料出现 IEC 相关质量或试验表述，范围待核验'] : [],
          researchAndDevelopment: [],
        },
        certifications: hasIec
          ? [{ name: 'IEC相关资料', standard: '具体标准号待确认', scope: '适用产品与证书范围待确认', status: 'TO_CONFIRM' }]
          : [],
        exportCapability: { markets: [], experience: [], deliveryModels: [], tradeTerms: [], paymentTerms: [] },
        commercialProfile: {
          pricingPrinciples: [],
          leadTimePrinciples: [],
          minimumOrder: '待确认',
          customization: [],
          boundaries: ['价格、交期和付款条件必须人工批准'],
        },
        projectCases: [],
        competitivePosition: {
          strengths: ['可追溯的技术资料响应'],
          weaknesses: ['交付、出口与案例证据不足'],
          differentiators: ['以证据和人工审批控制对外表述'],
        },
        idealBuyers: power
          ? [
              {
                segment: '电网公司、EPC、合格渠道商',
                roles: ['采购负责人', '技术负责人', '项目负责人'],
                buyingScenario: '输配电项目、供应商准入、备品备件与技术替换',
              },
            ]
          : segments.map((segment) => ({ segment, roles: [], buyingScenario: '待核对' })),
        idealCustomerProfile: {
          industries: power ? ['输配电与电力工程'] : [],
          organizationTypes: power ? ['电网公司', 'EPC', '合格渠道商'] : segments,
          applicationScenarios: power
            ? ['输配电项目', '供应商准入', '备品备件']
            : labeled.filter((c) => c.category === 'application').map((c) => c.claimText),
          decisionRoles: ['采购负责人', '技术负责人', '项目负责人'],
          purchaseTriggers: ['项目建设或升级', '供应商准入'],
          disqualifiers: ['无法核验真实主体或需求', '要求未经批准承诺'],
        },
        overseasReadiness: {
          score: 35,
          strengths: ['已形成资料与审批流程'],
          gaps: ['交付范围', '出口市场', '项目案例', '商务条款'],
          nextActions: ['补充交付与验收要求', '整理可公开的案例'],
        },
        valuePropositions: ['技术资料响应', '项目适配沟通', '可追溯的证据化介绍'],
        proofAssets: hasIec ? ['资料中出现 IEC 相关表述，需定位原文并审批'] : [],
        communicationBoundaries: ['不得自动承诺最终价格、交期、证书适用性或未经企业确认的技术参数'],
        knowledgeGaps: ['交付范围与周期', '可公开项目案例', '正式报价边界'],
        intelligenceItems: [
          {
            category: '产品',
            statement: `核心产品可能包含：${product}`,
            informationType: product === '玻璃与复合绝缘子' ? 'FACT' : 'TO_CONFIRM',
            confidence: product === '玻璃与复合绝缘子' ? 0.82 : 0.35,
            sourceIds: firstSourceId ? [firstSourceId] : [],
            observedAt: null,
            expiresAt: null,
          },
        ],
      },
      claims: labeled.length
        ? labeled
        : [
            {
              category: 'core_product',
              claimText: `核心产品可能包含：${product}`,
              confidence: product === '玻璃与复合绝缘子' ? 0.82 : 0.35,
              sensitive: false,
              ...(firstSourceId ? { evidenceSourceId: firstSourceId } : {}),
            },
            {
              category: 'technical_scope',
              claimText: power ? `资料识别到的电压范围：${voltage}` : '应用场景和交付范围待核对',
              confidence: voltage === '待核验' ? 0.2 : 0.78,
              sensitive: true,
              ...(firstSourceId ? { evidenceSourceId: firstSourceId } : {}),
            },
          ],
    } as ProfileResult;
  }

  async generateMarketAnalysis(input: MarketAnalysisInput): Promise<MarketResult> {
    const power = powerDemo(input.scope?.['product']);
    return {
      provider: 'firefly',
      model: 'deterministic-demo-v1',
      mode: 'simulated',
      analysis: {
        executiveSummary: `${input.company.displayName} 的全球市场分析模拟结果，仅用于演示流程；国家优先级与准入条件必须由实时公开证据复核。`,
        priorityCountries: power
          ? [
              {
                countryCode: 'ES',
                countryNameZh: '西班牙',
                score: 88,
                rationale: '模拟：电网升级场景与企业画像匹配。',
                demandSignals: ['模拟电网升级信号'],
                entryRequirements: ['核验当地标准与供应商准入'],
                risks: ['不得把模拟信号当作真实采购需求'],
              },
              {
                countryCode: 'BR',
                countryNameZh: '巴西',
                score: 84,
                rationale: '模拟：输电建设与渠道合作场景匹配。',
                demandSignals: ['模拟输电项目信号'],
                entryRequirements: ['核验认证、税务与本地化合作要求'],
                risks: ['公开资料时效性待核验'],
              },
              {
                countryCode: 'SA',
                countryNameZh: '沙特阿拉伯',
                score: 79,
                rationale: '模拟：EPC 与大型项目买方画像匹配。',
                demandSignals: ['模拟项目建设信号'],
                entryRequirements: ['核验供应商注册与本地化要求'],
                risks: ['决策链较长'],
              },
            ]
          : (Array.isArray(input.scope?.['countries']) && input.scope['countries'].length
              ? input.scope['countries']
              : ['ES', 'BR', 'SA']
            ).map((code, index) => ({
              countryCode: code,
              countryNameZh: directory.find((c) => c.code === code)?.name || code,
              score: Math.max(0, 85 - index),
              rationale: '模拟市场，需用公开来源核对目标客户和当地交付要求。',
              demandSignals: [],
              entryRequirements: ['核对供应商准入和验收要求'],
              risks: ['尚无真实采购依据'],
            })),
        buyerSegments: power
          ? [
              { segment: '电网公司与输配电运营商', roles: ['采购', '技术', '项目'], buyingScenarios: ['电网升级', '供应商准入'] },
              { segment: 'EPC 与合格渠道商', roles: ['采购经理', '项目经理'], buyingScenarios: ['项目配套', '本地交付'] },
            ]
          : [{ segment: '企业采购方（模拟）', roles: ['采购负责人'], buyingScenarios: ['供应商评估'] }],
        acquisitionPlan: power
          ? [
              { market: '西班牙', targetCount: 40, channels: ['Email', 'LinkedIn'], firstAction: '先验证企业级需求信号，再补全公开联系人' },
              { market: '巴西', targetCount: 35, channels: ['Email', 'WhatsApp'], firstAction: '优先本地渠道与项目承包商' },
            ]
          : [],
        limitations: ['当前为模拟数据，未执行实时网页检索', '真实上线必须保存来源链接、访问时间和证据等级'],
      },
      evidence: [
        {
          evidenceType: 'SIMULATION_NOTICE',
          claim: '本条证据仅证明演示流程已走通，不代表真实市场事实。',
          sourceUrl: 'https://example.invalid/firefly-simulation',
          sourceTitle: '萤火AI模拟数据标识',
          publishedAt: null,
          sourceTier: 'SECONDARY',
          confidence: 0,
        },
      ],
    } as MarketResult;
  }

  async discoverBuyers(input: DiscoveryInput): Promise<DiscoveryResult> {
    const product = input.criteria?.['product'];
    const power = powerDemo(product);
    const simulatedEvidence = (name: string) => [
      {
        evidenceType: 'SIMULATION_NOTICE',
        claim: `${name} 为演示企业，不代表真实线索。`,
        sourceUrl: `https://example.invalid/${name.toLowerCase().replace(/\W+/g, '-')}`,
        sourceTitle: '萤火AI模拟线索',
        publishedAt: null,
        accessedAt: new Date().toISOString(),
        sourceTier: 'SECONDARY',
        confidence: 0,
      },
    ];
    const simulatedProfile = (name: string, summary: string, signal: string) => {
      const sourceUrl = `https://example.invalid/${name.toLowerCase().replace(/\W+/g, '-')}`;
      return {
        businessSummary: summary,
        legalIdentity: { registeredName: name, groupRelationship: '待确认', scaleSignals: [] },
        supplyChainRole: '模拟买方角色',
        productsAndServices: [],
        operatingMarkets: [],
        fitAnalysis: {
          matchedProducts: ['模拟产品适配'],
          applicationScenarios: power ? ['模拟输电项目'] : ['模拟供应商评估'],
          valueHypotheses: ['仅用于演示画像结构'],
          gaps: ['真实产品与准入要求待核验'],
        },
        projectAndPurchaseSignals: [{ signal, signalType: 'SIMULATION_NOTICE', observedAt: null, sourceUrl }],
        procurementRequirements: [],
        currentSuppliersAndBrands: [],
        decisionChain: [],
        contactStrategy: {
          priorityRoles: ['采购负责人', '技术负责人'],
          channelOrder: ['EMAIL'],
          openingAngles: ['先核验项目与技术资料需求'],
          cautions: ['不得把模拟信号用于真实触达'],
        },
        risks: ['这是模拟客户画像'],
        nextIntelligenceTasks: ['切换真实模型并核验企业主体、项目和联系人'],
        intelligenceItems: [
          {
            category: '测试标识',
            statement: signal,
            informationType: 'TO_CONFIRM',
            confidence: 0,
            sourceUrls: [sourceUrl],
            observedAt: null,
          },
        ],
      };
    };
    const all = [
      {
        legalName: 'Volterra Grid Solutions',
        domain: 'volterra-grid.example',
        countryCode: 'ES',
        buyerType: '电网工程/项目采购',
        fitScore: 91,
        intentScore: 86,
        reachabilityScore: 72,
        profile: simulatedProfile('Volterra Grid Solutions', '模拟的西班牙电网项目采购企业', '模拟220kV升级信号'),
        evidence: simulatedEvidence('Volterra Grid Solutions'),
        contacts: [
          {
            fullName: 'Maria González',
            jobTitle: 'Procurement Director',
            email: null,
            linkedinUrl: null,
            facebookUrl: null,
            whatsapp: null,
            verificationStatus: 'UNVERIFIED',
          },
        ],
      },
      {
        legalName: 'Iberline Utilities',
        domain: 'iberline.example',
        countryCode: 'PT',
        buyerType: '公用事业',
        fitScore: 84,
        intentScore: 72,
        reachabilityScore: 66,
        profile: simulatedProfile('Iberline Utilities', '模拟的葡萄牙公用事业企业', '模拟供应商准入信号'),
        evidence: simulatedEvidence('Iberline Utilities'),
        contacts: [],
      },
      {
        legalName: 'EnergiaSul Transmissao',
        domain: null,
        countryCode: 'BR',
        buyerType: '输电运营商',
        fitScore: 80,
        intentScore: 78,
        reachabilityScore: 41,
        profile: simulatedProfile('EnergiaSul Transmissao', '模拟的巴西输电企业；尚未确认域名或联系人', '模拟输电建设信号'),
        evidence: simulatedEvidence('EnergiaSul Transmissao'),
        contacts: [],
      },
    ];
    const countries = Array.isArray(input.criteria?.['countries']) ? input.criteria['countries'] : [];
    const inScope =
      power || !product
        ? countries.length
          ? all.filter((lead) => countries.includes(lead.countryCode))
          : all
        : (countries.length ? countries : ['ES', 'BR', 'SA']).map((countryCode) => {
            const legalName = 'Demo Buyer ' + countryCode;
            return {
              countryCode,
              legalName,
              domain: null,
              buyerType: '企业采购方（模拟）',
              fitScore: 60,
              intentScore: 0,
              reachabilityScore: 0,
              profile: simulatedProfile(legalName, '用于演示买家匹配，尚无真实采购依据', '模拟供应商评估'),
              evidence: simulatedEvidence(legalName),
              contacts: [],
            };
          });
    return {
      provider: 'firefly',
      model: 'deterministic-demo-v1',
      mode: 'simulated',
      leads: inScope
        .slice(0, input.targetCount)
        .map((lead) => ({ ...lead, dedupeKey: lead.domain ?? `${lead.countryCode}:${lead.legalName.toLowerCase().replace(/\W+/g, '')}` })),
    } as unknown as DiscoveryResult;
  }

  async generateOutreachDraft(input: OutreachInput): Promise<OutreachResult> {
    const firstClaim = input.approvedClaims[0]?.claimText ?? '已核验的产品与服务能力';
    const target = input.customer.contacts?.[0]?.fullName || input.customer.legalName;
    const channelCopy = {
      EMAIL: {
        subject: `${input.customer.legalName}：技术资料沟通`,
        text: `${target}，您好：\n\n我们关注到贵司与${input.customer.buyerType}相关的业务方向。基于我司已核验资料：${firstClaim}。如贵司正在评估相关项目，我们可以先发送技术资料索引，便于贵司判断是否值得进一步沟通。\n\n如方便，请告知当前更关注的应用场景或技术范围。`,
      },
      LINKEDIN: {
        subject: null,
        text: `${target}，您好。关注到贵司在${input.customer.buyerType}领域的业务。我们已整理与“${firstClaim}”相关的技术资料索引，如与贵司当前项目相关，我可以先发一份供您快速判断。`,
      },
      FACEBOOK: {
        subject: null,
        text: `您好，我们关注到 ${input.customer.legalName} 在${input.customer.buyerType}领域的业务。我们可以提供与“${firstClaim}”相关的已核验技术资料；如方便，请告知负责采购或技术评估的同事。`,
      },
      WHATSAPP: {
        subject: null,
        text: `${target}，您好。我是${input.company.displayName}的海外业务人员。我们看到贵司涉及${input.customer.buyerType}，可以先提供“${firstClaim}”相关技术资料索引。请问由您负责评估，还是需要联系其他同事？`,
      },
      WEBSITE: {
        subject: `${input.customer.legalName} 技术合作咨询`,
        text: `您好，我们希望就贵司${input.customer.buyerType}相关业务进行技术资料沟通。我司已有核验事实：${firstClaim}。如方向匹配，请协助转交采购或技术负责人。`,
      },
    }[input.channel.type as 'EMAIL' | 'LINKEDIN' | 'FACEBOOK' | 'WHATSAPP' | 'WEBSITE'];
    // 与旧系统一致：渠道类型不在表内时直接抛错（上游 zod 枚举已保证不会发生）。
    const copy = channelCopy as { subject: string | null; text: string };
    return {
      provider: 'firefly',
      model: 'deterministic-demo-v1',
      mode: 'simulated',
      subject: copy.subject,
      chineseText: copy.text,
      localizedText: `[${languageLabel(input.targetLanguage)}模拟同步稿]\n${copy.text}`,
      rationale: [
        `按 ${input.channel.type} 渠道长度与沟通习惯生成`,
        `只引用 ${input.approvedClaims.length} 条已批准企业事实`,
        `根据客户类型“${input.customer.buyerType}”设置首次切入点`,
      ],
      warnings: ['当前为模拟模型结果，外语内容仅用于演示流程，不得直接对外发送'],
    };
  }

  async localizeOutreachDraft(input: OutreachLocalizationInput): Promise<LocalizedOutreach> {
    return {
      provider: 'firefly',
      model: 'deterministic-demo-v1',
      mode: 'simulated',
      subject:
        input.channelType === 'EMAIL' || input.channelType === 'WEBSITE'
          ? `${languageLabel(input.targetLanguage)}模拟主题（请复核）`
          : null,
      localizedText: `[${languageLabel(input.targetLanguage)}模拟同步稿]\n${input.chineseText}`,
      warnings: ['中文修改已形成新版本；当前为模拟翻译，不能直接对外发送'],
    };
  }

  async generateConversationReply(input: ConversationReplyInput): Promise<ReplyResult> {
    const lastInbound = [...input.messages].reverse().find((item) => item.direction === 'INBOUND');
    const target = input.customer.contacts?.[0]?.fullName || input.customer.legalName;
    const chineseText = `${target}，您好。感谢您提供信息。根据您刚才提到的“${lastInbound?.chineseText || '当前项目需求'}”，我们可以先发送已核验的技术资料索引。为了避免给出不准确建议，还需要确认具体应用范围和项目时间。`;
    return {
      provider: 'firefly',
      model: 'deterministic-demo-v1',
      mode: 'simulated',
      subject: input.channel.type === 'EMAIL' ? `Re: ${input.customer.legalName} 技术资料沟通` : null,
      chineseText,
      localizedText: `[${languageLabel(input.targetLanguage)}模拟同步稿]\n${chineseText}`,
      rationale: [
        `结合 ${input.messages.length} 条完整会话生成`,
        `按 ${input.channel.type} 回复语境调整`,
        '只引用已批准事实并主动暴露信息缺口',
      ],
      communicationSummary: `客户已通过${lastInbound?.channelType || input.channel.type}提出具体问题，当前应从泛介绍转入资料与需求澄清。`,
      missingInformation: ['具体应用范围', '项目时间', '需要工厂确认的关键技术参数'],
      recommendedNextAction: '先发送已核验资料索引，同时提出两个低负担澄清问题。',
      warnings: ['当前为模拟回复，外语内容仅用于验证流程，不得直接对外发送'],
    };
  }

  async generateFollowUpAnalysis(input: FollowUpInput): Promise<FollowUpResult> {
    const inbound = input.messages.filter((item) => item.direction === 'INBOUND');
    const outbound = input.messages.filter((item) => item.direction === 'OUTBOUND');
    const lastInbound = inbound.at(-1);
    const missing = input.latestReplyDraft?.missingInformation?.length
      ? input.latestReplyDraft.missingInformation
      : ['具体应用范围', '项目数量或时间', '需要工厂确认的关键参数'];
    return {
      provider: 'firefly',
      model: 'deterministic-demo-v1',
      mode: 'simulated',
      communicationSummary: inbound.length
        ? `已记录 ${inbound.length} 条客户回复和 ${outbound.length} 条我方消息；最近客户信息为“${(lastInbound?.chineseText ?? '').slice(0, 120)}”。`
        : `已记录 ${outbound.length} 条我方消息，尚无客户回复。`,
      enterpriseSignalSummary: input.knownEnterpriseSignal
        ? `客户档案中的最近已知信号：${input.knownEnterpriseSignal.text}。该信息不是实时监测结果，使用前仍需复核。`
        : '客户档案中暂无已核验的近期企业动态，不能把旧资料当作实时信号。',
      missingInformation: missing,
      riskAssessment:
        input.conversation.state === 'NEEDS_REPLY'
          ? '客户已回复，应及时处理，但关键参数仍需工厂确认，不能直接承诺方案。'
          : '当前没有新的客户回复；跨渠道重复催促会增加打扰风险。',
      recommendedAction:
        input.latestReplyDraft?.recommendedNextAction ??
        (input.conversation.state === 'NURTURING'
          ? '检查是否出现新项目或公开信号；无新信息则继续培育。'
          : '围绕一个明确目标完成下一次低负担沟通。'),
      messageGoal: input.conversation.state === 'NEEDS_REPLY' ? '回应客户当前问题，并补齐最关键的两项信息' : '确认客户是否仍在推进该事项',
      rationale: [
        `任务原因：${input.deterministicContext.reason}`,
        `系统优先级：${input.deterministicContext.priority}`,
        `建议渠道：${input.deterministicContext.suggestedChannelType ?? '待人工选择'}`,
      ],
    };
  }

  async assessInquiry(input: InquiryInput): Promise<InquiryResult> {
    const inbound = input.messages.filter((m) => m.direction === 'INBOUND');
    const latest = inbound.at(-1);
    const corpus = ((latest?.chineseText ?? '') + ' ' + (latest?.originalText ?? '')).toLowerCase();
    const has = (...keys: string[]) => keys.some((k) => corpus.includes(k));
    const inquiryType = !latest
      ? 'GENERAL'
      : has('rfq', '报价', 'quote', 'quotation', '价格', 'price', 'pricing', '多少钱', '单价')
        ? has('rfq', '报价', 'quote', 'quotation')
          ? 'RFQ'
          : 'PRICE_INQUIRY'
        : has('样品', 'sample')
          ? 'SAMPLE_REQUEST'
          : has('订单', 'order', '发货', 'shipment', '交期', 'delivery')
            ? 'ORDER_FOLLOWUP'
            : has('参数', 'spec', 'technical', '技术', '认证', 'certificate', 'iec')
              ? 'TECHNICAL_CONSULT'
              : 'GENERAL';
    const concreteSignal = has('数量', 'quantity', 'pcs', 'units', '港口', 'port', '交期', '项目', 'project', '型号', 'model');
    const heat = !latest
      ? 'LOW'
      : input.activeOpportunity || (inquiryType !== 'GENERAL' && concreteSignal)
        ? 'HIGH'
        : inquiryType !== 'GENERAL'
          ? 'MEDIUM'
          : 'LOW';
    return {
      provider: 'firefly',
      model: 'deterministic-demo-v1',
      mode: 'simulated',
      inquiryType: inquiryType as InquiryResult['inquiryType'],
      heat: heat as InquiryResult['heat'],
      summary: latest
        ? `客户最近来信涉及${inquiryType === 'RFQ' ? '正式询价' : inquiryType === 'PRICE_INQUIRY' ? '价格询问' : inquiryType === 'SAMPLE_REQUEST' ? '样品请求' : inquiryType === 'ORDER_FOLLOWUP' ? '订单履约' : inquiryType === 'TECHNICAL_CONSULT' ? '技术咨询' : '一般沟通'}`
        : '尚无客户来信，无意向信号',
      signals: latest ? [concreteSignal ? '来信含数量/港口/项目等具体采购信号' : '来信为一般性询问，未见具体采购参数'] : ['无会话内容'],
    };
  }

  async assessOpportunity(input: OpportunityInput): Promise<OpportunityResult> {
    const inbound = input.messages.filter((item) => item.direction === 'INBOUND');
    const latest = inbound.at(-1);
    const concrete = Boolean(
      latest &&
        /(项目|project|220|500|IEC|参数|report|quantity|数量|交期|time)/i.test(
          (latest.chineseText ?? '') + ' ' + (latest.originalText ?? ''),
        ),
    );
    return {
      provider: 'firefly',
      model: 'deterministic-demo-v1',
      mode: 'simulated',
      eligible: concrete,
      demandEvidence: concrete
        ? `客户原文体现具体项目或技术资料需求：“${(latest?.chineseText ?? '').slice(0, 160)}”`
        : '当前会话尚未出现可确认的具体需求。',
      willingnessEvidence: latest ? '客户已主动回复，说明愿意继续一次沟通；是否愿意推进项目仍需运营确认。' : '尚无客户回复。',
      suggestedTitle: `${input.customer.legalName} · 技术资料与项目适配`,
      demandSummary: latest?.chineseText || '真实需求待澄清',
      customerNextStep: '确认项目应用、数量或时间，并指定技术评估人',
      sellerNextStep: '提供已核验资料索引并完成内部技术适配核验',
      quantityOrTimelineConfirmed: Boolean(
        latest && /(数量|quantity|交付|时间|time|2026)/i.test((latest.chineseText ?? '') + ' ' + (latest.originalText ?? '')),
      ),
      technicalFitVerified: false,
      decisionChain: (input.customer.contacts ?? []).map((c) => ({
        name: String(c.fullName ?? ''),
        role: String(c.jobTitle ?? ''),
        influence: '待确认其在采购与技术评估中的影响',
        verified: c.verificationStatus === 'VERIFIED',
      })),
      missingConditions: ['数量或项目时间', '技术适配范围', '采购与技术决策链'],
      riskSummary: '客户有具体询问不等于已形成订单；参数、决策链和双方下一步仍需逐项确认。',
      suggestedTasks: [
        { type: 'TECHNICAL_REVIEW' as const, title: '工厂核验技术适配范围与可引用资料' },
        { type: 'DECISION_CHAIN_ENRICH' as const, title: '确认采购、技术与最终审批角色' },
      ],
    };
  }

  async analyzeReview(input: ReviewInput): Promise<ReviewResult> {
    const m = input.metrics;
    const largest = [...input.rawStageLosses].sort((a, b) => b.count - a.count)[0];
    return {
      provider: 'firefly',
      model: 'deterministic-demo-v1',
      mode: 'simulated',
      executiveConclusion: `本期从${m.discovered}家发现企业中采集${m.collected}家，完成触达${m.outreachExecuted}家，获得${m.customersReplied}家真实回复并建立${m.opportunitiesCreated}个商机。当前最大可见损失位于“${largest?.stage ?? '暂无足够数据'}”，应先修复该环节，而不是单纯扩大名单。`,
      stageAnalysis: input.rawStageLosses.map((x) => ({
        stage: x.stage,
        explanation: x.count ? `该阶段损失${x.count}家，需要下钻核对数据质量、渠道执行和客户真实需求。` : '本期未观察到该阶段损失。',
      })),
      actions: [
        {
          area: 'ACQUISITION' as const,
          title: '优先补齐可触达与决策人证据',
          detail: '对采集但未进入触达的客户逐家检查企业真实性、联系人和已确认渠道。',
          expectedEffect: '提高采集到有效触达的转化，减少名单沉淀。',
        },
        {
          area: 'OUTREACH' as const,
          title: '对无回复客户复核切入证据',
          detail: '区分泛企业介绍与技术资料型切入，保留真实执行渠道和客户级结果。',
          expectedEffect: '提高有效回复率，并能解释不同内容路径。',
        },
        {
          area: 'FOLLOW_UP' as const,
          title: '回复后先补项目条件',
          detail: '客户出现技术问题后优先确认数量或时间、技术适配和决策链。',
          expectedEffect: '提高回复到真实商机的转化。',
        },
      ],
      limitations: ['当前模拟模型只用于验证复盘流程。', ...(m.unavailableMetrics ?? []).map((x) => `${x}当前不可计算，不纳入结论。`)],
    };
  }

  async generateContent(input: ContentInput): Promise<ContentResult> {
    const claim = input.approvedClaims[0];
    const proof = claim?.claimText ?? '企业已核验的产品与技术资料';
    const base = `围绕“${proof}”，从海外采购与技术人员的判断方法切入，说明哪些事实可以核验、哪些参数仍需结合项目确认。`;
    const titles: Record<string, string> = {
      VIDEO: '买方如何判断技术资料是否适用于具体项目',
      IMAGE: '测试通过，不等于项目已经适配',
      ARTICLE: '海外买方应如何核验技术资料与项目适配',
    };
    const storyboard =
      input.format === 'VIDEO'
        ? [
            {
              order: 1,
              durationSeconds: 4,
              visual: '使用已授权工厂素材作为开场，不生成虚构项目画面',
              onScreenText: '测试通过，只是判断起点',
              voiceover: '一份试验结果可以证明部分性能，但不代表自动适用于每个项目。',
            },
            {
              order: 2,
              durationSeconds: 8,
              visual: '展示资料、质检或生产素材细节',
              onScreenText: '核对配置、标准与追溯范围',
              voiceover: base,
            },
            {
              order: 3,
              durationSeconds: 6,
              visual: '品牌结尾页与资料入口',
              onScreenText: '先获取已核验资料索引',
              voiceover: '欢迎先获取资料索引，再结合项目条件进行技术确认。',
            },
          ]
        : [];
    return {
      provider: 'firefly',
      model: 'deterministic-demo-v1',
      mode: 'simulated',
      chineseTitle: titles[input.format] as string,
      chineseBody: base,
      localizedTitle: `[${languageLabel(input.targetLanguage)}模拟稿] ${titles[input.format]}`,
      localizedBody: `[${languageLabel(input.targetLanguage)}模拟稿]\n${base}`,
      visualBrief: `${input.platform} 版本；使用 ${input.assets.length} 份已授权素材，工业、克制、证据优先，不使用虚构客户或认证图标。`,
      storyboard,
      callToAction: '获取已核验技术资料索引，并提交具体应用条件。',
      evidenceClaimIds: claim ? [claim.id] : [],
      warnings: ['当前为模拟模型；当地语言必须由运营复核。', '素材版权与可公开范围已由上传人确认，但发布前仍应完成最终审核。'],
    };
  }

  async localizeContent(input: ContentLocalizationInput): Promise<LocalizedContent> {
    return {
      provider: 'firefly',
      model: 'deterministic-demo-v1',
      mode: 'simulated',
      chineseTitle: input.chineseTitle,
      chineseBody: input.chineseBody,
      localizedTitle: `[${languageLabel(input.targetLanguage)}模拟同步稿] ${input.chineseTitle}`,
      localizedBody: `[${languageLabel(input.targetLanguage)}模拟同步稿]\n${input.chineseBody}`,
      visualBrief: input.visualBrief,
      storyboard: input.storyboard.map((x) => ({ ...x, onScreenText: `[同步] ${x.onScreenText}`, voiceover: `[同步] ${x.voiceover}` })),
      callToAction: input.callToAction,
      evidenceClaimIds: [],
      warnings: ['中文修改已形成新版本；当前为模拟翻译，发布前必须人工复核。'],
    };
  }

  /**
   * 会话截图视觉解析的 fake 实现 —— 旧系统无此能力（旧 fake 不实现截图解析，
   * 截图走 DeepSeek 视觉模型）；此处为重构新增：产出确定性的模拟结构化消息，
   * 明确标注模拟身份，供测试与 demo 走通「解析→人工确认→导入」两阶段流程。
   */
  async parseConversationScreenshot(input: ScreenshotParseInput): Promise<ScreenshotParseResult> {
    return {
      detectedLanguage: 'English',
      originalText: 'Simulated transcript: the buyer asks for type-test reports and project references.',
      chineseText: '模拟转录：客户询问型式试验报告与项目参考资料。',
      confidence: 0.62,
      warnings: [
        '当前为模拟截图识别结果，不代表截图真实内容；导入前必须逐条对照原图复核',
        `输入图片类型 ${input.mimeType} 未被真实解析，visibleTime 为演示占位`,
      ],
      messages: [
        {
          direction: 'OUTBOUND',
          originalText: 'Hello, following up on the insulator technical documentation index we shared.',
          chineseText: '您好，跟进一下我们此前分享的绝缘子技术资料索引。',
          visibleTime: '',
        },
        {
          direction: 'INBOUND',
          originalText: 'Thanks. Could you share the type-test reports and reference projects for evaluation?',
          chineseText: '谢谢。能否提供型式试验报告和参考项目，供我们评估？',
          visibleTime: '',
        },
      ],
    };
  }

  /**
   * 规则式假 agent —— 架构契约 5.4 节 harness 会话主循环的 fake 实现。
   * 旧系统无会话主循环（此为重构新增能力）：按关键词路由到工具，产出确定性结果，供测试与 demo。
   */
  async chat(messages: ChatMessage[], tools: ChatTool[], opts?: { model?: string }): Promise<ChatResult> {
    const lastUser = [...messages].reverse().find((m) => m.role === 'user');
    const text = lastUser?.content ?? '';
    const toolByName = new Map(tools.map((t) => [t.function.name, t] as const));
    const pick = (candidates: string[]): ChatTool | undefined => candidates.map((n) => toolByName.get(n)).find(Boolean);
    let tool: ChatTool | undefined;
    if (/今天|做什么|工作台|待办|queue/i.test(text)) tool = pick(['customer_get_queue', 'workspace_get_overview']);
    else if (/市场|market/i.test(text)) tool = pick(['market_get_latest', 'market_start_research']);
    else if (/客户|customer|线索|lead/i.test(text)) tool = pick(['customer_list', 'discovery_get_latest']);
    else if (/画像|profile/i.test(text)) tool = pick(['profile_get', 'profile_start_analysis']);
    else if (/触达|outreach|草稿/i.test(text)) tool = pick(['outreach_generate_draft']);
    else if (/复盘|review/i.test(text)) tool = pick(['review_get_latest', 'review_generate']);
    else if (/商机|opportunity/i.test(text)) tool = pick(['opportunity_list']);
    else if (/跟进|follow/i.test(text)) tool = pick(['followup_list', 'followup_refresh']);
    else if (/报价|quote/i.test(text)) tool = pick(['quote_list']);
    else if (/内容|content/i.test(text)) tool = pick(['content_list']);
    else tool = pick(['workspace_get_overview']);
    if (tool) {
      return {
        content: null,
        toolCalls: [{ id: `fake-call-${Date.now()}`, name: tool.function.name, arguments: '{}' }],
        model: opts?.model ?? 'deterministic-demo-v1',
        provider: 'firefly',
      };
    }
    return {
      content: '当前为本地模拟模式：我可以展示工作台、客户、市场、触达、跟进、商机、复盘与内容等演示流程。请说明要处理的事项。',
      toolCalls: [],
      model: opts?.model ?? 'deterministic-demo-v1',
      provider: 'firefly',
    };
  }
}
