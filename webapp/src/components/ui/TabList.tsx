import type { ComponentChildren } from 'preact';
import { useRef } from 'preact/hooks';

export interface TabListItem<T extends string> {
  id: T;
  label: ComponentChildren;
  disabled?: boolean;
}

export interface TabListProps<T extends string> {
  idPrefix: string;
  items: ReadonlyArray<TabListItem<T>>;
  value: T;
  onChange: (value: T) => void;
  ariaLabel: string;
  className?: string;
  tabClassName?: string;
  activeTabClassName?: string;
}

export interface TabPanelProps<T extends string> {
  idPrefix: string;
  tabId: T;
  active: boolean;
  className?: string;
  ariaLabelledBy?: string;
  children?: ComponentChildren;
}

export function getTabId(idPrefix: string, tabId: string): string {
  return `${idPrefix}-tab-${tabId}`;
}

export function getTabPanelId(idPrefix: string, tabId: string): string {
  return `${idPrefix}-panel-${tabId}`;
}

export function TabList<T extends string>(props: TabListProps<T>) {
  const {
    idPrefix,
    items,
    value,
    onChange,
    ariaLabel,
    className,
    tabClassName = '',
    activeTabClassName = 'active',
  } = props;

  const tabRefs = useRef<Array<HTMLButtonElement | null>>([]);

  const handleKeyDown = (event: KeyboardEvent, currentIndex: number) => {
    const enabledIndices: number[] = [];
    for (let i = 0; i < items.length; i += 1) {
      if (!items[i].disabled) enabledIndices.push(i);
    }
    if (!enabledIndices.length) return;

    const currentPos = enabledIndices.indexOf(currentIndex);
    let nextIndex: number | null = null;

    if (event.key === 'ArrowRight') {
      const nextPos = currentPos >= 0 ? (currentPos + 1) % enabledIndices.length : 0;
      nextIndex = enabledIndices[nextPos];
    } else if (event.key === 'ArrowLeft') {
      const prevPos = currentPos >= 0
        ? (currentPos - 1 + enabledIndices.length) % enabledIndices.length
        : enabledIndices.length - 1;
      nextIndex = enabledIndices[prevPos];
    } else if (event.key === 'Home') {
      nextIndex = enabledIndices[0];
    } else if (event.key === 'End') {
      nextIndex = enabledIndices[enabledIndices.length - 1];
    }

    if (nextIndex === null) return;
    event.preventDefault();
    const targetItem = items[nextIndex];
    onChange(targetItem.id);
    tabRefs.current[nextIndex]?.focus();
  };

  return (
    <div className={className} role="tablist" aria-label={ariaLabel}>
      {items.map((item, index) => {
        const isSelected = item.id === value;
        const resolvedClassName = [tabClassName, isSelected ? activeTabClassName : ''].filter(Boolean).join(' ');
        return (
          <button
            key={item.id}
            ref={(node) => {
              tabRefs.current[index] = node;
            }}
            id={getTabId(idPrefix, item.id)}
            type="button"
            role="tab"
            aria-selected={isSelected}
            aria-controls={getTabPanelId(idPrefix, item.id)}
            tabIndex={isSelected ? 0 : -1}
            disabled={item.disabled}
            className={resolvedClassName}
            onClick={() => onChange(item.id)}
            onKeyDown={(event) => handleKeyDown(event, index)}
          >
            {item.label}
          </button>
        );
      })}
    </div>
  );
}

export function TabPanel<T extends string>(props: TabPanelProps<T>) {
  const { idPrefix, tabId, active, className, ariaLabelledBy, children } = props;
  const resolvedLabelledBy = ariaLabelledBy
    ? `${getTabId(idPrefix, tabId)} ${ariaLabelledBy}`
    : getTabId(idPrefix, tabId);

  return (
    <section
      id={getTabPanelId(idPrefix, tabId)}
      role="tabpanel"
      aria-labelledby={resolvedLabelledBy}
      className={className}
      hidden={!active}
    >
      {active ? children : null}
    </section>
  );
}
