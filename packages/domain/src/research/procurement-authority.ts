import type { ProcurementFinding } from '@firefly/shared';

type Grade = Pick<ProcurementFinding, 'authority' | 'tenure' | 'purpose'>;
const fold = (value: string) =>
  value
    .normalize('NFKD')
    .replace(/\p{M}/gu, '')
    .replace(/[-_/–—]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
const directory =
  /\b(?:meet (?:the |our )?team|our team|staff directory|staff listing|employee directory|team directory|leadership team|management team|procurement (?:staff|team|contacts|leadership|directory)|purchasing (?:staff|team|contacts|directory)|team einkauf|einkaufsteam|ansprechpartner einkauf|equipe (?:de |des )?(?:compras|achats|suprimentos)|equipo de compras|so do trach nhiem|ban lanh dao|responsibility matrix|department heads|organigrama|organigramme|organigramm|organograma|ufficio acquisti|phong mua hang)\b|采购团队|采购部(?:门)?职责|组织架构|管理团队|采购人员名录|採購團隊|組織図|調達部門|قسم المشتريات/iu;
const datedPage =
  /\b(?:archive\w*|news|newsroom|blog|press|awards?|events?|release|announcement|report|presse|nachrichten|noticias|actualites|communique|comunicado|historico|20\d{2})\b|\.pdf\b|新闻|公告|媒体|报道|历届|历史|公示/iu;
const past =
  /\b(?:former(?:ly)?|previous(?:ly)?|retired|resigned|departed|left (?:the |our )?company|served as|nguyen truong phong|cuu truong phong|da nghi viec|ex (?:head|director|chief|buyer|procurement)|ehemalig\w*|fruher\w*|ancien(?:ne)?|antigo|anterior|aposentad[oa]|demitid[oa]|jubilad[oa])\b|前任|曾任|原采购|离职|已离任|退休|不再担任|卸任|退職/iu;
const restricted =
  /\b(?:not authori[sz]ed|unauthori[sz]ed|not (?:a )?decision maker|not responsible for|(?:without|no) (?:purchasing |procurement |decision making )?authority|assistant to|secretary to|intern|trainee|volunteer|legal representative|sem autorizacao|sin autoridad|ohne befugnis)\b|无权|没有权限|无采购权|无决策权|不负责|实习|法定代表人|负责人助理/iu;
const officer =
  /^(?:pregoeir[oa](?:\(a\))?|contracting officer|vergabestellenleiter|responsable de contratacion|project contact|招标联系人|项目联系人)$/iu;
// 只认可明确指向采购职能的领导职称。供应链或企业管理职务本身不足以认定采购职责。
const head =
  /^(?:(?:chief (?:procurement|purchasing|sourcing) officer|(?:global |regional )?(?:head|director|vice president|vp)(?:(?: of| for)? |, )(?:global |strategic )?(?:procurement|purchasing|sourcing)|(?:global |strategic )?(?:procurement|purchasing|sourcing) (?:director|head)|einkaufsleiter(?:in)?|leiter(?:in|ung)? (?:des )?(?:einkaufs?|beschaffung)|(?:director|directora|diretor|diretora|jefe|gerente) de (?:compras|suprimentos|abastecimiento)|(?:directeur|directrice|responsable) des achats|(?:direttore|responsabile) acquisti|truong phong mua hang)(?: (?:&|and) (?:sourcing|purchasing|procurement|contracts))?|采购(?:部|中心)?(?:负责人|总监|部长|经理)|採購(?:部)?(?:主管|經理|總監)|調達部長|مدير المشتريات)$/iu;
const purchasing =
  /procurement|purchasing|sourcing|\bbuyer\b|category manager|compras|comprador|suprimentos|abastecimiento|adquisicion|einkauf|beschaffung|achats|acquisti|mua (?:sam|hang)|采购|採購|調達|закуп|المشتريات/iu;

export const directoryLink = (hint: string) => directory.test(fold(hint)) && !datedPage.test(fold(hint));
export function directoryPage(page: { canonicalUrl: string; title: string }) {
  let path: string;
  try {
    const url = new URL(page.canonicalUrl);
    if (url.search) return false;
    path = decodeURIComponent(url.pathname);
  } catch {
    return false;
  }
  return directoryLink(path + ' ' + page.title);
}

export function historicalPage(page: { canonicalUrl: string; title: string }) {
  const heading = fold(page.canonicalUrl + ' ' + page.title);
  return (
    /\b(?:archive\w*|historico)\b|历届|历史/iu.test(heading) ||
    past.test(heading) ||
    [...heading.matchAll(/\b(20\d{2})\b/g)].some((m) => Number(m[1]) < new Date().getUTCFullYear())
  );
}

export function gradeRole(role: string, context: string, officialDirectory: boolean, project = false, expired = false): Grade {
  const normalized = fold(role);
  const excerpt = fold(context);
  const historical = expired || past.test(excerpt) || /\b20\d{2} (?:to )?20\d{2}\b/iu.test(excerpt);
  const authority = restricted.test(excerpt)
    ? 'OTHER'
    : project || officer.test(normalized)
      ? 'PROJECT_CONTACT'
      : head.test(normalized)
        ? 'PURCHASING_HEAD'
        : purchasing.test(normalized)
          ? 'PROCUREMENT_ROLE'
          : 'OTHER';
  const current = officialDirectory && (authority === 'PURCHASING_HEAD' || authority === 'PROCUREMENT_ROLE');
  return {
    authority,
    tenure: historical ? 'HISTORICAL' : current ? 'CURRENT_DIRECTORY' : 'UNKNOWN',
    ...(project || authority === 'PROJECT_CONTACT' ? { purpose: 'PROJECT_ONLY' as const } : {}),
  };
}
