/**
 * 客户 nextAction 自动值族谱——只有命中本族谱的值才允许被新往来自动改写。
 *
 * 纪律：人工拍板写下的具体行动（如「以招标事务邮箱询问…」）绝不被覆盖；
 * 但系统各链自动写入的占位/等待值必须被新来信终结——否则买家已回复，
 * 客户却滞留「等待客户回复」状态，回复处理链永远点不着火。
 *
 * 谱系来源（新增自动写入点时必须同步登记，否则即制造滞留缺陷）：
 * - 通用占位：处理客户最新回复并形成下一步 / 核对客户回复并准备下一步动作 / 待首次触达 / 待跟进
 * - 等待族：等待客户回复（导入链通用）/ 等待客户回复，到期核对进展（outbound-follow-up）
 * - 客户约定族：按客户约定内部复查，先核对最新往来，不自动联系（outbound-follow-up 约定到期）
 *   ——来信即代表等待终结，「不自动联系」约束的是自动外联而非更新下一步动作。
 */
const AUTO_NEXT_ACTIONS = [
  '处理客户最新回复并形成下一步',
  '核对客户回复并准备下一步动作',
  '待首次触达',
  '待跟进',
  '等待客户回复',
  '等待客户回复，到期核对进展',
  '按客户约定内部复查，先核对最新往来，不自动联系',
];

const AUTO_NEXT_ACTION_PATTERN = new RegExp(`^(?:${AUTO_NEXT_ACTIONS.map((v) => v.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')})$`);

export function isAutoNextAction(nextAction: string | null | undefined): boolean {
  const trimmed = nextAction?.trim();
  return !trimmed || AUTO_NEXT_ACTION_PATTERN.test(trimmed);
}
