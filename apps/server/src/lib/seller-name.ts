/**
 * 单证/报价署名读时投射：版本快照的 seller.name 固化于创建一刻——
 * 彼时 foreignTradeName 可能尚未登记或后有更正（注册事实更正链）。
 * 外贸单证（报关/收汇/信用证）只认注册外文名，固化错误名等于把笔误
 * 铸进所有下游单证且永无救济。故读时以企业记录现值覆盖：商业条款
 * 仍由不可变版本冻结（防篡改教义不动），注册事实取当下真值——
 * 与 threads.ts 拟稿署名链同源同优先级，与 requireQuote 的 simulation
 * 展示标识补显同范式（导出时投射，不改写不可变快照）。
 */
export function resolveSellerName(company: { foreignTradeName?: string | null; name?: string; legalName?: string }): string | null {
  return company.foreignTradeName || company.name || company.legalName || null;
}

/** 返回浅拷贝版本：foreignTradeName 在册时覆盖 seller.name；否则原样（快照fallback）。 */
export function withLiveSellerName<T>(version: T, company: { foreignTradeName?: string | null } | null): T {
  const foreign = company?.foreignTradeName?.trim();
  if (!foreign || !version || typeof version !== 'object') return version;
  const row = version as Record<string, unknown>;
  const seller = (row['seller'] as Record<string, unknown> | undefined) ?? {};
  if (seller['name'] === foreign) return version;
  return { ...row, seller: { ...seller, name: foreign } } as T;
}
