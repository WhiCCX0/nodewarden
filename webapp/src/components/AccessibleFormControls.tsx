import type { ComponentChildren, JSX } from 'preact';
import { useId } from 'preact/hooks';

export type AccessibleNameProps =
  | { ariaLabel: string; ariaLabelledBy?: string }
  | { ariaLabel?: string; ariaLabelledBy: string };

type BaseInputProps = Omit<
  JSX.InputHTMLAttributes<HTMLInputElement>,
  'aria-label' | 'aria-labelledby' | 'type'
>;

export type AccessibleCheckboxProps = BaseInputProps &
  AccessibleNameProps & {
    checked: boolean;
    stopPropagation?: boolean;
  };

export function AccessibleCheckbox(props: AccessibleCheckboxProps) {
  const { ariaLabel, ariaLabelledBy, stopPropagation, onClick, ...rest } = props;
  return (
    <input
      {...rest}
      type="checkbox"
      aria-label={ariaLabel}
      aria-labelledby={ariaLabelledBy}
      onClick={(event) => {
        if (stopPropagation) event.stopPropagation();
        if (typeof onClick === 'function') {
          onClick.call(event.currentTarget, event);
        }
      }}
    />
  );
}

export const RowSelectionCheckbox = AccessibleCheckbox;
export type RowSelectionCheckboxProps = AccessibleCheckboxProps;

export type AccessibleSearchInputProps = Omit<
  JSX.InputHTMLAttributes<HTMLInputElement>,
  'aria-label' | 'aria-labelledby'
> &
  AccessibleNameProps;

export function AccessibleSearchInput(props: AccessibleSearchInputProps) {
  const { ariaLabel, ariaLabelledBy, type = 'text', ...rest } = props;
  return (
    <input
      {...rest}
      type={type}
      aria-label={ariaLabel}
      aria-labelledby={ariaLabelledBy}
    />
  );
}

export type AccessibleInputProps = Omit<
  JSX.InputHTMLAttributes<HTMLInputElement>,
  'aria-label' | 'aria-labelledby'
> &
  AccessibleNameProps;

export function AccessibleInput(props: AccessibleInputProps) {
  const { ariaLabel, ariaLabelledBy, ...rest } = props;
  return (
    <input
      {...rest}
      aria-label={ariaLabel}
      aria-labelledby={ariaLabelledBy}
    />
  );
}

export type AccessibleSelectProps = Omit<
  JSX.SelectHTMLAttributes<HTMLSelectElement>,
  'aria-label' | 'aria-labelledby'
> &
  AccessibleNameProps;

export function AccessibleSelect(props: AccessibleSelectProps) {
  const { ariaLabel, ariaLabelledBy, children, ...rest } = props;
  return (
    <select
      {...rest}
      aria-label={ariaLabel}
      aria-labelledby={ariaLabelledBy}
    >
      {children}
    </select>
  );
}

export type AccessibleTextareaProps = Omit<
  JSX.TextareaHTMLAttributes<HTMLTextAreaElement>,
  'aria-label' | 'aria-labelledby'
> &
  AccessibleNameProps;

export function AccessibleTextarea(props: AccessibleTextareaProps) {
  const { ariaLabel, ariaLabelledBy, ...rest } = props;
  return (
    <textarea
      {...rest}
      aria-label={ariaLabel}
      aria-labelledby={ariaLabelledBy}
    />
  );
}

export interface LabeledFieldProps {
  label: string;
  id?: string;
  className?: string;
  labelClassName?: string;
  children: (controlId: string) => ComponentChildren;
}

export function LabeledField(props: LabeledFieldProps) {
  const generatedId = useId();
  const controlId = props.id || generatedId;
  const content = (
    <>
      <label htmlFor={controlId} className={props.labelClassName}>
        {props.label}
      </label>
      {props.children(controlId)}
    </>
  );

  if (props.className) {
    return <div className={props.className}>{content}</div>;
  }
  return content;
}

export interface CheckboxGroupOption {
  id?: string;
  label: string;
  checked: boolean;
  disabled?: boolean;
  onChange: (checked: boolean) => void;
}

export interface CheckboxGroupProps {
  legend: string;
  className?: string;
  legendClassName?: string;
  optionsClassName?: string;
  options?: CheckboxGroupOption[];
  children?: ComponentChildren;
}

export function CheckboxGroup(props: CheckboxGroupProps) {
  const groupId = useId();
  const fieldsetClassName = props.className ? `field-fieldset ${props.className}` : 'field-fieldset';

  return (
    <fieldset className={fieldsetClassName}>
      <legend className={props.legendClassName}>{props.legend}</legend>
      <div className={props.optionsClassName}>
        {props.options
          ? props.options.map((option, index) => {
              const optionId = option.id || `${groupId}-${index}`;
              return (
                <label key={optionId} htmlFor={optionId}>
                  <input
                    id={optionId}
                    type="checkbox"
                    checked={option.checked}
                    disabled={option.disabled}
                    onInput={(event) => option.onChange((event.currentTarget as HTMLInputElement).checked)}
                  />
                  {option.label}
                </label>
              );
            })
          : props.children}
      </div>
    </fieldset>
  );
}
