import type { ComponentChildren, JSX } from 'preact';

export interface SelectableListRowProps {
  selected: boolean;
  checked: boolean;
  checkboxLabel: string;
  className?: string;
  style?: JSX.CSSProperties | Record<string, string | number>;
  onToggleChecked: (checked: boolean) => void;
  onSelect: () => void;
  children: ComponentChildren;
}

export function SelectableListRow(props: SelectableListRowProps) {
  const {
    selected,
    checked,
    checkboxLabel,
    className,
    style,
    onToggleChecked,
    onSelect,
    children,
  } = props;

  const rowClassName = ['list-item', selected ? 'active' : '', className || ''].filter(Boolean).join(' ');

  return (
    <div className={rowClassName} style={style}>
      <input
        type="checkbox"
        className="row-check"
        checked={checked}
        aria-label={checkboxLabel}
        onInput={(event) => onToggleChecked((event.currentTarget as HTMLInputElement).checked)}
      />
      <button
        type="button"
        className="row-main"
        aria-current={selected ? 'true' : undefined}
        onClick={onSelect}
      >
        {children}
      </button>
    </div>
  );
}
