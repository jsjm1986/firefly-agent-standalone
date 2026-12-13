const normalize = (value: string) => value.normalize('NFKC').trim().toLowerCase();

const buyerTypes = [
  /电网|公用事业|输配电运营|配电运营|电力公司|grid operator|power utility|electric utilit|distribution system operator/i,
  /epc|承包商|工程总包|工程公司|工程服务商|contractor|engineering company/i,
  /渠道|分销|经销|进口商|批发|代理商|distribut|importer|wholesale|reseller/i,
  /原厂|制造|工厂|oem|配套|生产商|manufacturer|integrator/i,
  /政府|市政|部委|国防|public authorit|municipalit|government|munic[ií]pio|marinha/i,
];

const generic = /^(?:待核[实验]|买家|机构|工业采购|公开采购(?:机构)?|企业|其他|unknown|buyer|public procur(?:ement)?|organization)$/i;

export function buyerTypeMatches(actual: string, requested: string): boolean {
  const name = normalize(actual);
  const selection = normalize(requested);
  if (!name || !selection) return false;
  if (name === selection) return true;
  // 一家公司可以兼任多个采购角色。只接受完整角色或带括注的同名角色，不做任意子串匹配。
  const roles = name.split(/[\/|、,;]+/u).map((role) => role.trim());
  if (!generic.test(selection) && roles.some((role) => role === selection || role.replace(/\s*\([^()]*\)$/u, '').trim() === selection))
    return true;
  return buyerTypes.some((type) => type.test(name) && type.test(selection));
}

export function buyerTypeIsUnverified(value: string): boolean {
  return !value.trim() || generic.test(normalize(value));
}
