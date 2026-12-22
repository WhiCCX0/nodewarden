import type { ComponentChildren } from 'preact';
import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'preact/hooks';
import { useDismissiblePopover } from '@/components/ui/useDismissibleLayer';

export interface MenuButtonItem {
  key: string;
  content: ComponentChildren;
  active?: boolean;
  disabled?: boolean;
  className?: string;
  onSelect: () => void;
}

export interface MenuButtonProps {
  items: MenuButtonItem[];
  itemRole?: 'menuitem' | 'menuitemradio';
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  wrapClassName?: string;
  triggerClassName: string | ((open: boolean) => string);
  menuClassName: string;
  itemClassName?: string | ((item: MenuButtonItem) => string);
  triggerContent: ComponentChildren;
  triggerAriaLabel?: string;
  triggerTitle?: string;
  triggerDisabled?: boolean;
  menuAriaLabel?: string;
  restoreFocusOnSelect?: boolean;
}

type FocusIntent = 'active-or-first' | 'first' | 'last';

export function MenuButton(props: MenuButtonProps) {
  const {
    items,
    itemRole = 'menuitem',
    open: controlledOpen,
    onOpenChange,
    wrapClassName,
    triggerClassName,
    menuClassName,
    itemClassName,
    triggerContent,
    triggerAriaLabel,
    triggerTitle,
    triggerDisabled,
    menuAriaLabel,
    restoreFocusOnSelect = itemRole === 'menuitemradio',
  } = props;

  const isControlled = controlledOpen !== undefined;
  const [uncontrolledOpen, setUncontrolledOpen] = useState(false);
  const isOpen = isControlled ? controlledOpen : uncontrolledOpen;

  const menuId = useId();
  const triggerId = useId();
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const itemRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const focusIntentRef = useRef<FocusIntent>('active-or-first');

  const setOpen = useCallback((next: boolean) => {
    if (!isControlled) {
      setUncontrolledOpen(next);
    }
    onOpenChange?.(next);
  }, [isControlled, onOpenChange]);

  const close = useCallback(() => {
    setOpen(false);
  }, [setOpen]);

  const containerRefs = useMemo(() => [wrapRef], []);

  useDismissiblePopover({
    open: isOpen,
    onClose: close,
    containerRefs,
    restoreFocusRef: triggerRef,
  });

  const getEnabledIndices = useCallback((): number[] => {
    const indices: number[] = [];
    for (let i = 0; i < items.length; i += 1) {
      if (!items[i].disabled) indices.push(i);
    }
    return indices;
  }, [items]);

  const focusItemAt = useCallback((index: number) => {
    const node = itemRefs.current[index];
    if (node && !node.disabled) {
      node.focus();
    }
  }, []);

  useEffect(() => {
    if (!isOpen) return;
    const enabled = getEnabledIndices();
    if (!enabled.length) return;

    const intent = focusIntentRef.current;
    let targetIndex = enabled[0];
    if (intent === 'last') {
      targetIndex = enabled[enabled.length - 1];
    } else if (intent === 'active-or-first' && itemRole === 'menuitemradio') {
      const activeIndex = items.findIndex((item) => item.active && !item.disabled);
      if (activeIndex >= 0) targetIndex = activeIndex;
    }

    focusItemAt(targetIndex);
  }, [isOpen, getEnabledIndices, items, itemRole, focusItemAt]);

  const handleTriggerClick = () => {
    if (triggerDisabled) return;
    if (!isOpen) {
      focusIntentRef.current = 'active-or-first';
      setOpen(true);
    } else {
      setOpen(false);
    }
  };

  const handleTriggerKeyDown = (event: KeyboardEvent) => {
    if (triggerDisabled) return;
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      focusIntentRef.current = 'active-or-first';
      setOpen(true);
    } else if (event.key === 'ArrowUp') {
      event.preventDefault();
      focusIntentRef.current = 'last';
      setOpen(true);
    }
  };

  const handleMenuKeyDown = (event: KeyboardEvent) => {
    const enabled = getEnabledIndices();
    if (!enabled.length) return;

    const activeEl = document.activeElement;
    const currentIndex = itemRefs.current.findIndex((node) => node === activeEl);
    const currentEnabledPos = enabled.indexOf(currentIndex);

    if (event.key === 'ArrowDown') {
      event.preventDefault();
      const nextPos = currentEnabledPos >= 0 ? (currentEnabledPos + 1) % enabled.length : 0;
      focusItemAt(enabled[nextPos]);
    } else if (event.key === 'ArrowUp') {
      event.preventDefault();
      const prevPos = currentEnabledPos >= 0
        ? (currentEnabledPos - 1 + enabled.length) % enabled.length
        : enabled.length - 1;
      focusItemAt(enabled[prevPos]);
    } else if (event.key === 'Home') {
      event.preventDefault();
      focusItemAt(enabled[0]);
    } else if (event.key === 'End') {
      event.preventDefault();
      focusItemAt(enabled[enabled.length - 1]);
    } else if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      setOpen(false);
      if (triggerRef.current && triggerRef.current.isConnected) {
        triggerRef.current.focus();
      }
    } else if (event.key === 'Tab') {
      setOpen(false);
    }
  };

  const resolvedTriggerClassName =
    typeof triggerClassName === 'function' ? triggerClassName(isOpen) : triggerClassName;

  return (
    <div className={wrapClassName} ref={wrapRef}>
      <button
        id={triggerId}
        ref={triggerRef}
        type="button"
        className={resolvedTriggerClassName}
        aria-haspopup="menu"
        aria-expanded={isOpen}
        aria-controls={isOpen ? menuId : undefined}
        aria-label={triggerAriaLabel}
        title={triggerTitle}
        disabled={triggerDisabled}
        onClick={handleTriggerClick}
        onKeyDown={handleTriggerKeyDown}
      >
        {triggerContent}
      </button>
      {isOpen && (
        <div
          id={menuId}
          className={menuClassName}
          role="menu"
          aria-label={menuAriaLabel}
          aria-labelledby={menuAriaLabel ? undefined : triggerId}
          onKeyDown={handleMenuKeyDown}
        >
          {items.map((item, index) => {
            const resolvedItemClassName =
              typeof itemClassName === 'function'
                ? itemClassName(item)
                : [itemClassName, item.className].filter(Boolean).join(' ');
            return (
              <button
                key={item.key}
                ref={(node) => {
                  itemRefs.current[index] = node;
                }}
                type="button"
                role={itemRole}
                aria-checked={itemRole === 'menuitemradio' ? Boolean(item.active) : undefined}
                tabIndex={-1}
                disabled={item.disabled}
                className={resolvedItemClassName}
                onClick={() => {
                  setOpen(false);
                  item.onSelect();
                  if (restoreFocusOnSelect && triggerRef.current && triggerRef.current.isConnected) {
                    triggerRef.current.focus();
                  }
                }}
              >
                {item.content}
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}
