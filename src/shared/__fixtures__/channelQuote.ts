// Redacted desktop Weixin transcript shape, with synthetic IDs and content.
export function channelPrefix(facts = '{"connection":{"channelId":"demo","platform":"openclaw:openclaw-weixin","source":"desktop"},"conversation":{"kind":"direct"}}') {
  return [
    '<system-reminder>',
    '<CHANNEL_CONTEXT version="1">',
    '<facts>' + facts + '</facts>',
    '<instruction>Channel delivery</instruction>',
    '</CHANNEL_CONTEXT>',
    '</system-reminder>',
    '',
  ].join('\n');
}
