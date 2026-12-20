export const MALFORMED_MEDIA_MESSAGE =
  '当前会话历史可能含有模型无法解析的文件（如非标准 Office 文档或媒体），继续发送可能反复失败。请点击右上角“开启新轮次”，或新建对话。';

// Some ACP errors omit the HTTP status but retain a specific wire field or file type.
const MEDIA_FIELD = /\b(?:media[_ ]?resolve|inline[_ ]?data|file[_ ]?data|mime[_ ]?type)\b|application\/vnd\.|\.(?:xlsx?|docx?|pptx?|ods)\b/i;
const MODEL_REQUEST = /\b(?:image[_ -](?:model|generation)|generate[_ -]images?|model[_ -]?(?:id|name|key)|(?:unsupported|unknown|invalid|malformed)\s+model)\b/i;

// Bare numbers and "quota" can be message indices, line numbers or path components.
const LIMIT_STATUS = /(?:^\s*(?:\[error\]\s*:?\s*)?|\b(?:http|status(?:[_ ]?code)?|code|error)\b["']?\s*[:=]?\s*["']?)(?:413|429)\b/i;
const LIMIT_REASON = /\b(?:quota[_ ]?(?:exceeded|exhausted)|insufficient[_ ]quota|rate[_ ]?limit(?:ed|[_ ]exceeded)?|resource[_ ]exhausted|too many requests)\b/i;
const MEDIA_DAMAGE = /\b(?:malformed|parse|decode|process|corrupt(?:ed)?|not valid)\b/i;

export function isMalformedMediaError(text: string): boolean {
  if (text === MALFORMED_MEDIA_MESSAGE) return true;
  if (!/\binvalid[ _-]argument\b|\bmalformed\b/i.test(text)) return false;
  if (LIMIT_STATUS.test(text) || LIMIT_REASON.test(text)) return false;
  if (/(?:tool|function)[ _-](?:schema|arguments?|declaration)|\b(?:input|json)_schema\b/i.test(text)) return false;
  const has400 = /\b400\b/.test(text);
  if (!has400 && /\b(?:payload|request(?: entity)?)[ _]too[ _]large\b/i.test(text)) return false;
  // Generation can fail because the input image itself is damaged.
  if (has400 && /\b(?:image is (?:malformed|corrupt(?:ed)?)|(?:malformed|corrupt(?:ed)?) input image)\b/i.test(text)) return true;
  if (MODEL_REQUEST.test(text)) return false;
  if (MEDIA_FIELD.test(text)) return has400 || MEDIA_DAMAGE.test(text);
  if (!has400) return false;
  if (/\bmalformed\s+(?:input\s+)?file\b|\bfile\s+(?:is\s+)?malformed\b/i.test(text)
    || /(?:cannot|unable to|failed to|could not)\s+(?:parse|decode|process|read)\s+(?:(?:the|this|input|provided|uploaded)\s+)*file\b|无法解析文件/i.test(text)) {
    return true;
  }
  // A model capability or generation failure is not evidence of a corrupt attachment.
  return !/\b(?:models?|generation|generate)\b/i.test(text)
    && /\b(?:media|image|audio|video|pdf)\b/i.test(text)
    && (MEDIA_DAMAGE.test(text) || /\bunsupported\b/i.test(text));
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
