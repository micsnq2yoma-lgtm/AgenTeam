export const MALFORMED_MEDIA_MESSAGE =
  '当前会话历史可能含有模型无法解析的文件（如非标准 Office 文档或媒体），继续发送可能反复失败。请点击右上角“开启新轮次”，或新建对话。';

// INVALID_ARGUMENT alone could be a bad model ID, tool schema or request JSON.
export function isMalformedMediaError(text: string): boolean {
  if (text === MALFORMED_MEDIA_MESSAGE) return true;
  if (!/\b400\b/.test(text) || !/\binvalid[ _-]argument\b|\bmalformed\b/i.test(text)) return false;
  if (/\b(?:429|resource_exhausted|rate_limit_exceeded)\b|(?:tool|function)[ _-](?:schema|arguments?|declaration)/i.test(text)) return false;
  if (/\b(?:mediaresolve|inline[_ ]?data|file[_ ]?data|mime[_ ]?type)\b|application\/vnd\.|\.(?:xlsx?|docx?|pptx?|ods)\b/i.test(text)) return true;
  return (/\b(?:media|image|audio|video|pdf)\b/i.test(text)
      && /\b(?:malformed|parse|decode|process|corrupt|unsupported|not valid)\b/i.test(text))
    || /\bmalformed\s+(?:input\s+)?file\b|\bfile\s+(?:is\s+)?malformed\b/i.test(text)
    || /(?:cannot|unable to|failed to|could not)\s+(?:parse|decode|process|read)\s+(?:(?:the|this|input|provided|uploaded)\s+)*file\b|无法解析文件/i.test(text);
}

// Only standalone provider diagnostics can override a nominal success.
export function isMalformedMediaDiagnostic(text: string): boolean {
  return text.length <= 2000
    && /^\s*(?:⚠️?\s*)?(?:agent executor error|api error|provider error|upstream error|error:|http\s+400|400\s+invalid[ _-]argument)/i.test(text)
    && isMalformedMediaError(text);
}
