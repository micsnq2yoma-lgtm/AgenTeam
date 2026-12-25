/**
 * Forbidden internal / technical jargon terms that MUST NEVER appear in any
 * user-facing Literature v2.0 UI component (ISS-042 Advisory §5.1).
 */
export const LITERATURE_FORBIDDEN_UI_TERMS = [
  'needs_confirm',
  'Profile',
  'Polite',
  'TDM',
  'Keychain',
  '{host_dashed}',
  '_quarantine',
  '五重校验',
  '无损',
  '物理阻断',
  '车道',
  '隔离浏览器',
  'FilePreviewModal',
] as const;

export function findForbiddenLiteratureTerms(renderedText: string): string[] {
  return LITERATURE_FORBIDDEN_UI_TERMS.filter((term) => renderedText.includes(term));
}
