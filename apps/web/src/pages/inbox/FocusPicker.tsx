import { outreachFocus, type OutreachFocus } from '@firefly/shared';

export function FocusPicker({
  value,
  onChange,
  disabled,
}: {
  value: OutreachFocus[];
  onChange: (next: OutreachFocus[]) => void;
  disabled: boolean;
}) {
  return (
    <div
      role="group"
      aria-label="拟稿方向"
      style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap', padding: '8px 12px', fontSize: 12 }}
    >
      <strong>拟稿方向</strong>
      {outreachFocus.map((key) => (
        <button
          key={key}
          type="button"
          className="mc-rewrite-chip"
          disabled={disabled}
          aria-pressed={value.includes(key)}
          style={value.includes(key) ? { color: '#165dff', background: '#eff4ff', borderColor: '#165dff' } : undefined}
          onClick={() => onChange(value.includes(key) ? value.filter((a) => a !== key) : [...value, key])}
        >
          {key}
        </button>
      ))}
      <span style={{ color: '#64748b' }}>选择后重新拟稿，缺少依据时只询问需求。</span>
    </div>
  );
}
