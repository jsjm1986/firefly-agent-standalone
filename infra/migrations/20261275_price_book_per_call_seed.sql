-- 20261275 单价簿按次计费种子：DeepSeek Search/Fetch 官价
--
-- 官方价格（api-docs.deepseek.com 2026-12 核证）：Search API 与 Fetch API
-- 均按成功请求次数计费，每 1,000 次 $0.75（即 $0.00075/次）；仅 HTTP 200
-- 且产出结果（results 非空/正文非空）的请求计费——计量发射端已按同法则对齐。
-- 价格为运营数据，平台管理员可经单价簿调整；种子仅保证开箱口径正确。
-- 模型键与计量发射端约定一致：deepseek-web-search / deepseek-web-fetch。

INSERT INTO model_price_book(provider, model, input_price_per_million, output_price_per_million, price_per_call, currency)
VALUES
  ('deepseek', 'deepseek-web-search', 0, 0, 0.00075, 'USD'),
  ('deepseek', 'deepseek-web-fetch', 0, 0, 0.00075, 'USD')
ON CONFLICT(provider, model) DO NOTHING;
