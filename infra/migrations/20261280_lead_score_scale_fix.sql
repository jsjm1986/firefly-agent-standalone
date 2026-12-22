-- 量纲腐蚀存量矫正：LLM 时而输出小数分制（0.86 实为 86%），写入边界未归一。
-- (0,1] 区间在百分制语义里无「1 分极差评」存活形态（发现管线不留存），一律放大百倍。
-- 0 保持 0——「无信号」语义不误放大。
-- 根治层在 schema 写入边界（packages/domain/src/schemas/market.ts normalizeHundredScore），
-- 本迁移矫正存量。幂等：重复执行后行已越出 (0,1] 区间，自然退出。

UPDATE lead_companies
SET fit_score = fit_score * 100
WHERE fit_score > 0 AND fit_score <= 1;

UPDATE lead_companies
SET intent_score = intent_score * 100
WHERE intent_score > 0 AND intent_score <= 1;

UPDATE lead_companies
SET reachability_score = reachability_score * 100
WHERE reachability_score > 0 AND reachability_score <= 1;
