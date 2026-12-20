export const MALFORMED_MEDIA_MESSAGE =
  '当前会话历史可能含有模型无法解析的文件（如非标准 Office 文档或媒体），继续发送可能反复失败。请点击右上角“开启新轮次”，或新建对话。';

// Some ACP errors omit the HTTP status but retain a specific wire field or file type.
const MEDIA_FIELD = /\b(?:media[_ ]?resolve|inline[_ ]?data|file[_ ]?data|mime[_ ]?type)\b|application\/vnd\.|\.(?:xlsx?|docx?|pptx?|ods)\b/i;
const MODEL_REQUEST = /\b(?:image[_ -](?:model|generation)|generate[_ -]images?|model[_ -]?(?:id|name|key)|(?:unsupported|unknown|invalid|malformed)\s+model)\b/i;

export function isMalformedMediaError(text: string): boolean {
  if (text === MALFORMED_MEDIA_MESSAGE) return true;
  if (!/\binvalid[ _-]argument\b|\bmalformed\b/i.test(text)) return false;
  if (/\b(?:413|429|resource_exhausted|rate_limit_exceeded|quota)\b|(?:tool|function)[ _-](?:schema|arguments?|declaration)/i.test(text)) return false;
  if (MODEL_REQUEST.test(text)) return false;
  if (MEDIA_FIELD.test(text)) return true;
  if (!/\b400\b/.test(text)) return false;
  if (/\bmalformed\s+(?:input\s+)?file\b|\bfile\s+(?:is\s+)?malformed\b/i.test(text)
    || /(?:cannot|unable to|failed to|could not)\s+(?:parse|decode|process|read)\s+(?:(?:the|this|input|provided|uploaded)\s+)*file\b|无法解析文件/i.test(text)) {
    return true;
  }
  // A model capability or generation failure is not evidence of a corrupt attachment.
  return !/\b(?:models?|generation|generate)\b/i.test(text)
    && /\b(?:media|image|audio|video|pdf)\b/i.test(text)
    && /\b(?:malformed|parse|decode|process|corrupt|unsupported|not valid)\b/i.test(text);
}

// Successful assistant text can quote an HTTP error verbatim. Only accept
// standalone adapter diagnostics, never a generic Error/HTTP status prefix.
export function isMalformedMediaDiagnostic(text: string): boolean {
  const line = text.trim();
  return line.length <= 2000
    && !/[\r\n]/.test(line)
    && /^(?:⚠️?\s*)?(?:agent executor error\s*:|\[error\]\s*:?)/i.test(line)
    && isMalformedMediaError(line);
}
