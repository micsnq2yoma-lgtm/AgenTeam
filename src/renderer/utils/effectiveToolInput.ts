import type { ToolInput, ToolUseSimple } from '@/types/chat';
import { parsePartialJson } from '@/utils/parsePartialJson';

/**
 * The input of a tool call, whichever representation carries it.
 *
 * Live streaming fills `parsedInput`; a tool block restored from history may
 * only carry `inputJson` (or a non-empty `input`). Every consumer that reads a
 * tool's arguments — tool cards and the derived Agent status panel alike — must
 * use this so a reloaded session derives the same state as the live one.
 */
export function effectiveToolInput(
  tool: Pick<ToolUseSimple, 'parsedInput' | 'inputJson' | 'input'>,
): ToolInput | undefined {
  return tool.parsedInput
    ?? (tool.inputJson ? parsePartialJson<ToolInput>(tool.inputJson) ?? undefined : undefined)
    ?? (Object.keys(tool.input ?? {}).length > 0 ? (tool.input as ToolInput) : undefined);
}
