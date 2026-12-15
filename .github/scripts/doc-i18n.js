#!/usr/bin/env node
/**
 * Localized doc pages: <page>.<lang>.html sit next to each English page.
 * This script (idempotent) wires them together:
 *  - rewrites links between doc pages in a localized page to the same language,
 *  - injects a language switcher + redirect to the language chosen in the app
 *    (localStorage 'cam-language', or ?lang=) into every doc page.
 * Run: node .github/scripts/doc-i18n.js
 */
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..', '..');
const DOC_DIRS = ['easytrace5000/doc', 'easyshape5000/doc'];
const LANGS = { en: 'English', vi: 'Tiếng Việt', zh: '中文' };
const MARK_START = '<!-- doc-i18n:start -->';
const MARK_END = '<!-- doc-i18n:end -->';

function fileFor(page, lang) {
  return lang === 'en' ? (page === 'index' ? './' : page) : `${page}.${lang}.html`;
}

function snippet(page, lang, available) {
  const links = available.map(l => {
    const cur = l === lang ? ' aria-current="true" style="font-weight:700"' : '';
    return `<a href="${fileFor(page, l)}" hreflang="${l}" data-doc-lang="${l}"${cur}>${LANGS[l]}</a>`;
  }).join(' · ');
  const map = JSON.stringify(Object.fromEntries(available.map(l => [l, fileFor(page, l)])));
  return `${MARK_START}
<nav class="doc-lang-switch" aria-label="Language" style="position:fixed;top:8px;right:12px;z-index:1000;font-size:13px;background:var(--color-bg-secondary,#222);padding:4px 10px;border-radius:6px;opacity:.9">${links}</nav>
<script>
(function () {
  var here = ${JSON.stringify(lang)}, map = ${map}, KEY = 'cam-language';
  var q = new URLSearchParams(location.search).get('lang');
  try { if (q) localStorage.setItem(KEY, q); } catch (e) {}
  var want; try { want = q || localStorage.getItem(KEY); } catch (e) {}
  want = want && want.split('-')[0];
  document.addEventListener('click', function (e) {
    var a = e.target.closest && e.target.closest('a[data-doc-lang]');
    if (a) try { localStorage.setItem(KEY, a.getAttribute('data-doc-lang')); } catch (e2) {}
  });
  if (want && want !== here) {
    var target = map[want] || (here !== 'en' ? map.en : null);
    if (target) location.replace(target + location.hash);
  }
})();
</script>
${MARK_END}`;
}

function inject(html, block) {
  const re = new RegExp(`${MARK_START}[\\s\\S]*?${MARK_END}\\r?\\n?`);
  html = html.replace(re, '');
  return html.replace(/<\/body>/i, `${block}\n</body>`);
}

for (const dir of DOC_DIRS) {
  const abs = path.join(ROOT, dir);
  const pages = fs.readdirSync(abs).filter(f => /^[a-z]+\.html$/.test(f)).map(f => f.slice(0, -5));
  const other = dir.startsWith('easytrace') ? 'easyshape5000' : 'easytrace5000';
  const self = dir.split('/')[0];
  for (const page of pages) {
    const available = Object.keys(LANGS).filter(l => l === 'en' || fs.existsSync(path.join(abs, `${page}.${l}.html`)));
    for (const lang of available) {
      const file = path.join(abs, lang === 'en' ? `${page}.html` : `${page}.${lang}.html`);
      let html = fs.readFileSync(file, 'utf8');
      if (lang !== 'en') {
        html = html.replace(/href="([^"]*)"/g, (m, href) => {
          const [p, hash = ''] = href.split('#');
          const h = hash ? '#' + hash : '';
          if (p === '' ) return m;
          if (p === './' || p === 'index' || p === 'index.html') return `href="index.${lang}.html${h}"`;
          const bare = p.replace(/\.html$/, '');
          if (pages.includes(bare) && !bare.includes('/')) return `href="${bare}.${lang}.html${h}"`;
          for (const app of [other, self]) {
            if (p === `/${app}/doc/` || p === `/${app}/doc`) return `href="/${app}/doc/index.${lang}.html${h}"`;
            const mm = p.match(new RegExp(`^/${app}/doc/([a-z]+)(\\.html)?$`));
            if (mm) return `href="/${app}/doc/${mm[1]}.${lang}.html${h}"`;
          }
          return m;
        });
      }
      fs.writeFileSync(file, inject(html, snippet(page, lang, available)));
      console.log('doc-i18n:', path.relative(ROOT, file));
    }
  }
}
