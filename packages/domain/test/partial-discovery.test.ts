import { describe, expect, it } from 'vitest';
import { parseBuyerEnvelope } from '../src/gateways/openai-model-gateway.js';

describe('truncated discovery response', () => {
  it('retains only closed buyer objects and handles escapes and nested arrays', () => {
    const leads = [
      { legalName: 'A "}] {', evidence: [{ sourceExcerpt: '\\{output}' }] },
      { legalName: 'B', evidence: [] },
    ];
    const output = JSON.stringify({ leads });
    expect(parseBuyerEnvelope(output)).toEqual({ payload: { leads }, partial: false });
    expect(parseBuyerEnvelope(output.slice(0, -2) + ',{"legalName":"C","url":"https://')).toEqual({ payload: { leads }, partial: true });
  });
  it('never promotes an incomplete first buyer, invalid prefix or unrelated embedded array', () => {
    for (const s of [
      '{"leads":[{"legalName":"a"',
      '{"other":{"leads":[{},',
      '{"leads":[{bad},{"x":',
      '{"leads":[{}],"other":',
      '{"leads":[{}junk',
    ])
      expect(() => parseBuyerEnvelope(s)).toThrow();
  });
});
