import { describe, expect, it } from 'vitest';

import { buildHtmlPreviewSrcDoc, HTML_PREVIEW_CSP, HTML_PREVIEW_SANDBOX, isHtmlFile } from './htmlPreviewSandbox';

const parse = (html: string) => new DOMParser().parseFromString(html, 'text/html');
const policies = (html: string) => [...parse(html).querySelectorAll('meta[http-equiv="Content-Security-Policy"]')]
  .map(meta => meta.getAttribute('content') ?? '');

describe('HTML preview sandbox document', () => {
  it('grants scripts and nothing else', () => {
    expect(HTML_PREVIEW_SANDBOX).toBe('allow-scripts');
  });

  it.each([
    "default-src 'none'", "script-src 'unsafe-inline'", "style-src 'unsafe-inline'", 'img-src data: blob:',
    'font-src data:', 'media-src data: blob:', "connect-src 'none'", "frame-src 'none'", "object-src 'none'",
    "base-uri 'none'", "form-action 'none'",
  ])('locks %s', (directive) => {
    expect(HTML_PREVIEW_CSP.split('; ')).toContain(directive);
  });

  it.each([
    ['fragment', '<p>hi</p>'],
    ['full document', '<!DOCTYPE html><html lang="en"><head><title>T</title></head><body><p>hi</p></body></html>'],
    ['byte order mark', '\uFEFF<!doctype html><html><head></head><body><p>hi</p></body></html>'],
    ['commented head decoy', '<!-- <head> --><html><head></head><body><p>hi</p></body></html>'],
    ['script before head', '<script>window.early = 1</script><html><head></head><body><p>hi</p></body></html>'],
    ['relaxed user policy', '<html><head><meta http-equiv="Content-Security-Policy" content="connect-src *"></head><p>hi</p></html>'],
  ])('keeps the locked policy first in head for a %s', (_name, source) => {
    const html = buildHtmlPreviewSrcDoc(source);
    const first = parse(html).head.firstElementChild;
    expect(first?.tagName).toBe('META');
    expect(first?.getAttribute('http-equiv')).toBe('Content-Security-Policy');
    expect(first?.getAttribute('content')).toBe(HTML_PREVIEW_CSP);
    expect(html.indexOf(HTML_PREVIEW_CSP)).toBeLessThan(html.indexOf(source.replace(/^\uFEFF/, '')));
    expect(parse(html).body.textContent).toContain('hi');
  });

  it('leaves a malicious relaxed policy behind the locked one', () => {
    const found = policies(buildHtmlPreviewSrcDoc('<head><meta http-equiv="Content-Security-Policy" content="connect-src *"></head>'));
    expect(found).toEqual([HTML_PREVIEW_CSP, 'connect-src *']);
  });

  it('keeps document attributes and head content from the user file', () => {
    const doc = parse(buildHtmlPreviewSrcDoc('<!doctype html><html lang="fr"><head><title>Bilan</title><style>p{}</style></head><body class="x"></body></html>'));
    expect(doc.documentElement.lang).toBe('fr');
    expect(doc.title).toBe('Bilan');
    expect(doc.head.querySelector('style')).not.toBeNull();
    expect(doc.body.className).toBe('x');
  });

  it('recognizes HTML names only', () => {
    expect(['a.html', 'a.HTM', 'dir/a.html'].every(isHtmlFile)).toBe(true);
    expect(['a.xhtml', 'a.html.md', 'html'].some(isHtmlFile)).toBe(false);
  });
});
