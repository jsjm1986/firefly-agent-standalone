import { useState } from 'react';
import { Link } from 'react-router-dom';
import type { BuyerRouteGroup } from '@firefly/shared';
import { conversationUrl } from '../WorkspaceScope';

const relationships = { BUYER: '潜在买方', PARTNER: '配套伙伴', INFLUENCER: '影响选型' };
const priorities = { A: '优先核查', B: '有条件', C: '探索' };
const sources = { DOCUMENT: '资料提及客群', PREFERENCE: '企业指定', PROFILE: '原画像建议', INFERRED: '推测方向' };
export function ProfileBuyerRoutes({ groups, companyId }: { groups: BuyerRouteGroup[]; companyId: string }) {
  const [product, setProduct] = useState('');
  const group = groups.find((g) => g.product === product) ?? groups[0];
  return (
    <section className="aid-panel buyer-routes">
      <div className="aid-head">
        <h3>谁可能采购或参与合作？</h3>
        {group && (
          <select aria-label="查看产品的潜在客户方向" value={group.product} onChange={(event) => setProduct(event.target.value)}>
            {groups.map((g) => (
              <option key={g.product} value={g.product}>
                {g.product} · {g.rows.length} 个方向{g.ready ? '' : ' · 待确认'}
              </option>
            ))}
          </select>
        )}
      </div>
      {!group ? (
        <p>先补充产品或服务名称与典型用途，系统会据此分析可能的客户。</p>
      ) : (
        <>
          <p>按产品查看潜在客户方向。优先级只表示调查顺序，实际采购需求和签约方都需核实。展开渠道可查看依据和核查步骤。</p>
          {group.series && (
            <p>
              <b>
                {group.series.family} · {group.series.label}
              </b>
              　
              {group.series.count
                ? '本系列独立推演 ' + group.series.count + ' 条，其他行为画像提示。'
                : '本系列暂未完成推演，当前为通用参考。'}
            </p>
          )}
          {group.question && (
            <p className="buyer-routes-question">
              {group.question}{' '}
              <Link
                to={conversationUrl(companyId)}
                state={{ prefill: '我想补充「' + group.product + '」的用途和客户信息。请一次只问一个问题，允许稍后补充。' }}
              >
                去对话补充
              </Link>
            </p>
          )}
          {!group.rows.length ? (
            <p>暂无符合当前条件的方向，可核对上方目标客群和排除范围。</p>
          ) : (
            <table key={group.product} aria-label={group.product + '的潜在客户方向'}>
              <thead>
                <tr>
                  <th>渠道与角色</th>
                  <th>重点对接对象</th>
                  <th>可能的合作方式</th>
                  <th>研究优先级</th>
                </tr>
              </thead>
              <tbody>
                {group.rows.map((r, i) => (
                  <tr key={i}>
                    <td>
                      <details>
                        <summary>
                          {r.channel}
                          <small>{relationships[r.relationship]}</small>
                        </summary>
                        <div>
                          <strong>{sources[r.basis]}</strong>
                          <p>{r.rationale}</p>
                          <strong>建议对接</strong>
                          <p>{r.roles.join('、') || '先核对采购分工'}</p>
                          <strong>下一步</strong>
                          <p>{r.verify}</p>
                          {group.ready && (
                            <Link
                              to={conversationUrl(companyId)}
                              state={{
                                prefill:
                                  '请查看产品「' +
                                  group.product +
                                  '」的潜在客户方向，分析「' +
                                  r.channel +
                                  '」中的' +
                                  r.targets.join('、') +
                                  '。区分实际采购、配套和影响选型，说明依据和缺口。仅作分析，不选择市场、不导入或联系客户。',
                              }}
                            >
                              在对话中分析
                            </Link>
                          )}
                        </div>
                      </details>
                    </td>
                    <td>{r.targets.join('、')}</td>
                    <td>{r.cooperation}</td>
                    <td data-priority={r.priority}>
                      {r.priority} {priorities[r.priority]}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </>
      )}
    </section>
  );
}
