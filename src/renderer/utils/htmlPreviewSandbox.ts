/**
 * Locked document shell for previewing workspace HTML inside a sandboxed iframe.
 *
 * Two independent layers, neither of which may be relaxed:
 * - `sandbox="allow-scripts"` gives the document an opaque origin, so it cannot
 *   reach the app's DOM, storage, popups, forms or top-level navigation.
 * - Our CSP meta is the first element in `<head>`. Multiple policies intersect,
 *   so nothing in the user's file can widen it. A srcdoc frame otherwise only
 *   inherits the app CSP, whose connect-src allows the loopback Sidecar ports.
 *
 * The shell always precedes the user's source instead of being spliced after a
 * matched `<head>`: a comment, string or early script can fake that match. The
 * HTML parser merges the later `<html>` / `<head>` into this shell.
 */
export const HTML_PREVIEW_SANDBOX = 'allow-scripts';

export const HTML_PREVIEW_CSP = [
  "default-src 'none'",
  "script-src 'unsafe-inline'",
  "style-src 'unsafe-inline'",
  'img-src data: blob:',
  'font-src data:',
  'media-src data: blob:',
  "connect-src 'none'",
  "frame-src 'none'",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'none'",
].join('; ');

/**
 * Runs before any user script.
 *
 * WebView2 runs Tauri's initialization scripts in every frame, including this
 * one, and defines their globals as non-configurable. Their fallback transport
 * is `chrome.webview.postMessage`, which CSP does not govern, so remove it.
 *
 * Link clicks: a srcdoc document resolves `#section` against the app URL, which
 * would load the app inside the preview. In-page anchors scroll; others do nothing.
 */
const PRELUDE = `(function(){
var w=window;
try{delete w.__TAURI_INTERNALS__}catch(e){}
try{delete w.chrome}catch(e){}
try{Object.defineProperty(w,'chrome',{value:undefined,writable:false,configurable:false})}catch(e){}
document.addEventListener('click',function(e){
var a=e.target&&e.target.closest&&e.target.closest('a[href],area[href]');
if(!a||e.defaultPrevented)return;
var h=a.getAttribute('href')||'';
if(/^javascript:/i.test(h.trim()))return;
e.preventDefault();
if(h.charAt(0)!=='#')return;
var id=h.slice(1);try{id=decodeURIComponent(id)}catch(x){}
var t=id?(document.getElementById(id)||document.getElementsByName(id)[0]):document.documentElement;
if(t)t.scrollIntoView();
});
})();`;

const SHELL = '<!doctype html><html><head>'
  + `<meta http-equiv="Content-Security-Policy" content="${HTML_PREVIEW_CSP}">`
  + '<meta charset="utf-8">'
  + `<script>${PRELUDE}</script>`;

export function buildHtmlPreviewSrcDoc(source: string): string {
  // A leading BOM is text to the parser and would close our <head> early.
  return SHELL + source.replace(/^\uFEFF/, '');
}

export function isHtmlFile(nameOrPath: string): boolean {
  return /\.html?$/i.test(nameOrPath);
}
