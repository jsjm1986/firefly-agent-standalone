import { z } from 'zod';

// A dated shortlisting milestone is distinct from tender close, delivery and document validity.
export function supplierSelectionTerms(raw: string) {
  const text = raw
    .slice(0, 2400)
    .normalize('NFKD')
    .replace(/\p{M}/gu, '')
    .replace(/đ/gi, 'd')
    .toLowerCase()
    .replace(/[ \t]+/g, ' ');
  const locks = new Set<string>();
  let invitation = false,
    closed = false,
    conditional = false,
    reference = false,
    unclear = false;
  for (const line of text.split(/[\n。；;!?！？]|\.\s+/)) {
    const value = line.trim();
    if (/[?？]/.test(raw) || /^(?:can we|do we|whether|if |是否|假设|例如|example:)/.test(value)) continue;
    if (!value || /cancelled|withdrawn|superseded|expired|已作废|已撤回|已取消|失效|huy thau|revogado/.test(value)) continue;
    if (
      /end[- ]user (?:reference|confirmation|certificate)|xac nhan cua don vi su dung cuoi cung|atestado de capacidade tecnica|最终用户(?:业绩|运行|使用)证明/.test(
        value,
      )
    )
      reference = true;
    if (
      /(?:manufacturer|vendor|supplier|brand) (?:nomination|selection|shortlist|approval) (?:deadline|cut.off)|(?:factory|brand) lock date|han (?:chot|lua chon) nha (?:san xuat|cung cap)|prazo (?:final )?(?:para |de )(?:selecao|definicao) (?:do |de )(?:fabricante|fornecedor)|(?:选厂|定厂|原厂锁定|品牌锁定|供应商选定|供方入围)(?:日期|截止|时间)/.test(
        value,
      )
    ) {
      const dates = [...value.matchAll(/(?:^|[^\d])(20\d\d)[-年/](\d{1,2})[-月/](\d{1,2})(?:日)?(?!\d)/g)];
      const date =
        dates.length === 1
          ? z.iso.date().safeParse([dates[0]![1], dates[0]![2]!.padStart(2, '0'), dates[0]![3]!.padStart(2, '0')].join('-')).data
          : undefined;
      if (
        date &&
        !/not |may |tentative|proposed|estimated|tbd|previous|changed|da thay doi|预计|暂定|拟|未定|原定|变更|延期|投标截止|交付|bid deadline|delivery|valid until|[0-9]{1,2}\/\d{1,2}\/20\d\d/.test(
          value,
        ) &&
        /(?:deadline|cut.off|lock date|nha san xuat|nha cung cap|fabricante|fornecedor|日期|截止日?|时间)\s*(?:is|为|于|至|la)?\s*[:：-]?\s*20\d\d/.test(
          value,
        )
      )
        locks.add(date);
      else unclear = true;
    }
    if (
      /(?:manufacturer|supplier|brand) (?:change|substitution|replacement).{0,70}(?:prior|written) (?:consent|approval)|thay doi nha san xuat.{0,60}chap thuan|troca de fabricante.{0,60}autorizacao|(?:换厂|变更制造商|更换原厂|更换供应商).{0,30}(?:事先|书面)(?:审批|同意|批准)/.test(
        value,
      )
    )
      conditional = true;
    if (
      /(?:not|no longer|never|cannot) (?:accept|allow|qualify|onboard)(?:ing|ed|s)? (?:a |any )?(?:second|alternative|backup|additional|new) (?:sources?|suppliers?|vendors?)|(?:second|alternative|backup) (?:sources?|suppliers?|vendors?) (?:are |is )?(?:not allowed|not accepted|prohibited)|(?:拒绝|不接受|不允许|暂停引入)(?:新增|新|备选|第二)(?:供应商|供方|货源)|khong chap nhan nha cung cap thu hai|nao aceitamos fornecedores alternativos/.test(
        value,
      )
    ) {
      closed = true;
      continue;
    }
    if (
      /(?:\b(?:not|if|unless|may|previously|without|pending|subject to|khong|nao|except|only)\b|不|仅|若|曾|待|须经|需经|是否)/.test(value)
    )
      continue;
    if (
      /^(?:we (?:accept|invite|welcome|qualify|are qualifying) (?:a |applications from )?(?:second|backup|alternative|additional)[ -](?:suppliers?|vendors?|sources?)\b|(?:我司|本公司|我们)?(?:接受|邀请|开放招募)(?:第二|备选)(?:供应商|供方|货源)|chung toi chap nhan nha cung cap thu hai|aceitamos fornecedores alternativos)/.test(
        value,
      )
    )
      invitation = true;
  }
  const status = closed ? (invitation ? 'CONFLICT' : 'CLOSED') : invitation ? 'INVITED' : 'UNKNOWN';
  return {
    status,
    conditional,
    reference,
    ambiguous: unclear || locks.size > 1,
    lockDate: !unclear && locks.size === 1 ? [...locks][0] : undefined,
  } as const;
}
