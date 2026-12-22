import { t } from '@/lib/i18n';

export function getSelectItemLabel(name: string | null | undefined): string {
  const normalized = String(name || '').trim() || t('txt_no_name');
  return t('txt_select_item_label', { name: normalized });
}

export function getVaultSearchLabel(count: number): string {
  return t('txt_search_items_count', { count });
}

export function getSendsSearchLabel(): string {
  return t('txt_search_sends');
}

export function getDomainFilterLabel(): string {
  return t('txt_search_domains');
}

export function getDomainInputLabel(index: number): string {
  return t('txt_domain_input_label', { index: index + 1 });
}

export function getDomainRuleToggleLabel(domains: string[]): string {
  const normalized = domains
    .map((domain) => String(domain || '').trim())
    .filter(Boolean)
    .join(', ');
  if (!normalized) return t('txt_enabled');
  return t('txt_enable_domain_rule_label', { domains: normalized });
}

export function getWebsiteUriLabel(index: number): string {
  return t('txt_website_uri_label', { index: index + 1 });
}

export function getWebsiteMatchLabel(index: number): string {
  return t('txt_website_match_label', { index: index + 1 });
}

export function getCustomFieldValueLabel(fieldLabel: string | null | undefined): string {
  const normalized = String(fieldLabel || '').trim();
  if (!normalized) return t('txt_field_value');
  return t('txt_custom_field_value_named', { label: normalized });
}
