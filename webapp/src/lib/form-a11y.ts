export interface FieldErrorA11yProps {
  'aria-invalid': boolean;
  'aria-describedby'?: string;
}

export function getFieldErrorId(fieldId: string): string {
  return `${fieldId}-error`;
}

export function mergeDescribedBy(...ids: Array<string | false | null | undefined>): string | undefined {
  const merged = ids
    .map((id) => (typeof id === 'string' ? id.trim() : ''))
    .filter(Boolean)
    .join(' ');
  return merged || undefined;
}

export function getFieldErrorProps(
  errorId: string,
  hasError: boolean,
  extraDescribedBy?: string | Array<string | false | null | undefined>
): FieldErrorA11yProps {
  const extras = Array.isArray(extraDescribedBy) ? extraDescribedBy : [extraDescribedBy];
  return {
    'aria-invalid': hasError,
    'aria-describedby': mergeDescribedBy(...extras, hasError ? errorId : undefined),
  };
}
