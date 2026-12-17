/**
 * 频道子导航：每个频道 = 一组页面（工作台总览 + 确定性详情页）。
 * 框架层（Workbench）按当前路由渲染对应频道的子导航条，详情页无需各自维护返回链路。
 *
 * 匹配规则：path 相同的前提下，带 param 的优先；无 param 匹配时回退到 defaultTab。
 */
export type ChannelTab = {
  to: string;
  label: string;
  path: string;
  param?: [string, string];
  defaultForPath?: boolean;
};
export type Channel = { key: string; tabs: ChannelTab[]; members: string[] };

const t = (to: string, label: string, path: string, param?: [string, string], defaultForPath = false): ChannelTab => ({
  to,
  label,
  path,
  param,
  defaultForPath,
});

export const channels: Channel[] = [
  {
    key: '/discovery',
    members: ['/discovery', '/market'],
    tabs: [
      t('/discovery', '买方线索', '/discovery', undefined, true),
      t('/discovery?tab=procurement', '采购监测', '/discovery', ['tab', 'procurement']),
      t('/market', '市场研究', '/market'),
    ],
  },
  {
    key: '/crm',
    members: ['/crm', '/portfolio'],
    tabs: [
      t('/crm', '私海客户池', '/crm', undefined, true),
      t('/crm?tab=approvals', '触达审批', '/crm', ['tab', 'approvals']),
      t('/portfolio', '经营看板', '/portfolio'),
    ],
  },
  {
    key: '/trade',
    members: ['/trade'],
    tabs: [
      t('/trade', '智能制单', '/trade', undefined, true),
      t('/trade?view=orders', '订单与收款', '/trade', ['view', 'orders']),
      t('/trade?view=catalog', '基础价目表', '/trade', ['view', 'catalog']),
    ],
  },
  {
    key: '/knowledge',
    members: ['/knowledge', '/library', '/assessment'],
    tabs: [
      t('/knowledge', '全景画像', '/knowledge', undefined, true),
      t('/library?tab=profile', '画像契约', '/library', ['tab', 'profile']),
      t('/library?tab=specs', '产品说明书', '/library', ['tab', 'specs'], true),
      t('/library?tab=sources', '原始资料库', '/library', ['tab', 'sources']),
      t('/library?tab=memory', '经营记忆', '/library', ['tab', 'memory']),
      t('/knowledge?tab=assets', '数字资产', '/knowledge', ['tab', 'assets']),
      t('/assessment', '出海诊断', '/assessment'),
    ],
  },
  {
    key: '/hosting',
    members: ['/hosting', '/settings', '/integrations'],
    tabs: [
      t('/hosting', '通道总览', '/hosting'),
      t('/settings?tab=autopilot', '托管策略', '/settings', ['tab', 'autopilot'], true),
      t('/settings?tab=mail', '邮箱与发信', '/settings', ['tab', 'mail']),
      t('/settings?tab=notify', '推送与数据源', '/settings', ['tab', 'notify']),
      t('/settings?tab=team', '团队与套餐', '/settings', ['tab', 'team']),
      t('/integrations', '集成管理', '/integrations'),
    ],
  },
];

/** 当前路由所属频道（按 members 判定）；非频道页（大脑/收件箱/内容工坊等）返回 undefined。 */
export function channelOf(pathname: string): Channel | undefined {
  const first = '/' + (pathname.split('/')[1] ?? '');
  return channels.find((c) => c.members.includes(first));
}

/** 子导航激活判定：path 命中后，param 精确匹配优先；全部未命中时回落 defaultForPath。 */
export function activeTab(channel: Channel, pathname: string, search: string): ChannelTab | undefined {
  const params = new URLSearchParams(search);
  const hit = (path: string) => pathname === path || pathname.startsWith(path + '/');
  const samePath = channel.tabs.filter((tab) => hit(tab.path));
  if (!samePath.length) return undefined;
  const exact = samePath.find((tab) => tab.param && params.get(tab.param[0]) === tab.param[1]);
  if (exact) return exact;
  const plain = samePath.find((tab) => !tab.param && !tab.defaultForPath);
  if (plain) return plain;
  return samePath.find((tab) => tab.defaultForPath) ?? samePath[0];
}
