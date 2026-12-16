import type { CommercialEntry } from '@firefly/shared';

export function CommercialEvidence({ entry: e }: { entry?: CommercialEntry }) {
  if (!e) return null;
  return (
    <details>
      <summary>
        切入点 · {e.title}
        {e.reviewAt && ' · ' + e.reviewAt + ' 内部复核'}
      </summary>
      <p>
        {e.basis}{' '}
        {e.source?.startsWith('https://') && (
          <a target="_blank" rel="noreferrer" href={e.source}>
            核对原文
          </a>
        )}
      </p>
      <p>
        <strong>先查</strong> · {e.investigate}
      </p>
      <p>
        <strong>复查时机</strong> · {e.trigger}
      </p>
      {e.windows?.map((v) => (
        <p key={v.noticeId}>
          同一采购方 · {v.domestic ? '国内投标' : '参与资格待核'} · {v.deadline} 截止 ·{' '}
          <a target="_blank" rel="noreferrer" href={v.url}>
            {v.noticeId}
          </a>
        </p>
      ))}
      <p>
        <strong>停止条件</strong> · {e.stop}
      </p>
      {!!e.blockers.length && <p>需补充 · {e.blockers.join('、')}</p>}
      <small>{e.qualified ? '本次需求、签批与同址回复已关联，仍需按流程审批。' : '仅供内部研究，未授权联系。'}</small>
    </details>
  );
}
