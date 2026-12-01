/** Rust's refusal for a Session whose frozen Runtime binding cannot execute. */
const INCOMPATIBLE_BINDING_PREFIX = 'RUNTIME_BINDING_INCOMPATIBLE:';

export function isIncompatibleRuntimeBindingError(error: string | null | undefined): boolean {
  return typeof error === 'string' && error.includes(INCOMPATIBLE_BINDING_PREFIX);
}
