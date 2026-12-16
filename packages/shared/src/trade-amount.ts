const units =
  'ZERO ONE TWO THREE FOUR FIVE SIX SEVEN EIGHT NINE TEN ELEVEN TWELVE THIRTEEN FOURTEEN FIFTEEN SIXTEEN SEVENTEEN EIGHTEEN NINETEEN'.split(
    ' ',
  );
const tens = ['', '', 'TWENTY', 'THIRTY', 'FORTY', 'FIFTY', 'SIXTY', 'SEVENTY', 'EIGHTY', 'NINETY'];
const ranks = ['', 'THOUSAND', 'MILLION', 'BILLION', 'TRILLION', 'QUADRILLION', 'QUINTILLION'];
function groupWords(n: number): string {
  const rest = n % 100;
  return [
    n >= 100 ? units[Math.floor(n / 100)] + ' HUNDRED' : '',
    rest < 20 ? (rest ? units[rest] : '') : tens[Math.floor(rest / 10)],
    rest >= 20 && rest % 10 ? units[rest % 10] : '',
  ]
    .filter(Boolean)
    .join(' ');
}

// 只排版已核算的十进制字符串，不对金额取整，不用浮点重新计价。
export function tradeAmountInWords(currency: string, amount?: string | null): string {
  if (!amount || !/^(USD|CNY|EUR|GBP|JPY|AUD|SGD|MYR|AED)$/.test(currency) || !/^\d{1,21}(?:\.\d{1,2})?$/.test(amount)) return '';
  const [whole, decimal = ''] = amount.split('.');
  if (currency === 'JPY' && Number(decimal) !== 0) return '';
  const groups = whole!.match(/\d{1,3}(?=(?:\d{3})*$)/g)!;
  const words =
    groups
      .map((part, i) => (Number(part) ? [groupWords(Number(part)), ranks[groups.length - 1 - i]].filter(Boolean).join(' ') : ''))
      .filter(Boolean)
      .join(' ') || 'ZERO';
  return currency + ' ' + words + (Number(decimal) ? ' AND ' + decimal.padEnd(2, '0') + '/100' : '') + ' ONLY';
}
