#!/usr/bin/env node
/**
 * Localized pages: <page>.<lang>.html sit next to each English page (the doc
 * pages and the landing page). This script (idempotent) wires them together:
 *  - rewrites links between doc pages in a localized page to the same language,
 *  - puts a language <select> in the page's .doc-nav (before the theme button),
 *  - redirects to the language chosen in the app (localStorage 'cam-language',
 *    or ?lang=), and saves a choice made here so the apps follow it.
 * Run: node .github/scripts/doc-i18n.js
 */
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..', '..');
const APPS = ['easytrace5000', 'easyshape5000'];
const DIRS = ['.', 'easytrace5000/doc', 'easyshape5000/doc'];
// Same order and names as CAMConfig.constants.languages; a page lists those it has.
const LANGS = { en: 'English', pt: 'Português', es: 'Español', fr: 'Français', de: 'Deutsch', vi: 'Tiếng Việt', zh: '中文', ar: 'العربية' };
const MARK_START = '<!-- doc-i18n:start -->';
const MARK_END = '<!-- doc-i18n:end -->';
const NAV_START = '<!-- doc-i18n:nav -->';
const NAV_END = '<!-- doc-i18n:/nav -->';

function fileFor(page, lang) {
  return lang === 'en' ? (page === 'index' ? './' : page) : `${page}.${lang}.html`;
}

function navSelect(lang, available) {
  const options = available.map(l => `<option value="${l}"${l === lang ? ' selected' : ''}>${LANGS[l]}</option>`).join('');
  return `${NAV_START}<select class="doc-lang-select" data-doc-lang-select aria-label="Language" title="Language" style="width:auto;height:1.9rem;padding:0 1.6rem 0 .5rem;font-size:.8rem;margin:0 .25rem">${options}</select>${NAV_END}`;
}

function script(page, lang, available) {
  const map = JSON.stringify(Object.fromEntries(available.map(l => [l, fileFor(page, l)])));
  return `${MARK_START}
<script>
(function () {
  var here = ${JSON.stringify(lang)}, map = ${map}, KEY = 'cam-language';
  var q = new URLSearchParams(location.search).get('lang');
  try { if (q) localStorage.setItem(KEY, q); } catch (e) {}
  var want; try { want = q || localStorage.getItem(KEY); } catch (e) {}
  want = want && want.split('-')[0];
  var go = function (l) {
    var target = map[l] || (here !== 'en' ? map.en : null);
    if (target) location.replace(target + location.hash);
  };
  document.addEventListener('change', function (e) {
    if (!e.target.matches || !e.target.matches('[data-doc-lang-select]')) return;
    var l = e.target.value;
    try { localStorage.setItem(KEY, l); } catch (e2) {}
    if (l !== here) go(l);
  });
  if (want && want !== here) go(want);
})();
</script>
${MARK_END}`;
}

function inject(html, page, lang, available) {
  html = html.replace(new RegExp(`${MARK_START}[\\s\\S]*?${MARK_END}\\r?\\n?`), '');
  html = html.replace(new RegExp(`${NAV_START}[\\s\\S]*?${NAV_END}\\r?\\n?\\s*`), '');
  const nav = navSelect(lang, available);
  // In the menu, just before the theme button; a page without one gets it at the end of its nav.
  if (/(\s*)<button id="theme-toggle"/.test(html)) {
    html = html.replace(/(\n)(\s*)<button id="theme-toggle"/, (m, nl, ind) => `${nl}${ind}${nav}\n${ind}<button id="theme-toggle"`);
  } else {
    html = html.replace(/<\/nav>/, `${nav}\n</nav>`);
  }
  return html.replace(/<\/body>/i, `${script(page, lang, available)}\n</body>`);
}

function localizeLinks(html, lang, pages, self) {
  return html.replace(/href="([^"]*)"/g, (m, href) => {
    const [p, hash = ''] = href.split('#');
    const h = hash ? '#' + hash : '';
    if (p === '') return m;
    if (self !== '.') {
      if (p === './' || p === 'index' || p === 'index.html') return `href="index.${lang}.html${h}"`;
      const bare = p.replace(/\.html$/, '');
      if (pages.includes(bare)) return `href="${bare}.${lang}.html${h}"`;
    } else if (p === './' || p === 'index.html') {
      return `href="index.${lang}.html${h}"`;
    }
    // Another app's docs: only when that page has this language.
    const has = (app, page) => fs.existsSync(path.join(ROOT, app, 'doc', `${page}.${lang}.html`));
    for (const app of APPS) {
      for (const prefix of [`/${app}/doc`, `${app}/doc`]) {
        if ((p === `${prefix}/` || p === prefix) && has(app, 'index')) return `href="${prefix}/index.${lang}.html${h}"`;
        const mm = p.match(new RegExp(`^${prefix}/([a-z]+)(\\.html)?$`));
        if (mm && has(app, mm[1])) return `href="${prefix}/${mm[1]}.${lang}.html${h}"`;
      }
    }
    return m;
  });
}

for (const dir of DIRS) {
  const abs = path.join(ROOT, dir);
  const pages = dir === '.'
    ? ['index']
    : fs.readdirSync(abs).filter(f => /^[a-z]+\.html$/.test(f)).map(f => f.slice(0, -5));
  for (const page of pages) {
    const available = Object.keys(LANGS).filter(l => l === 'en' || fs.existsSync(path.join(abs, `${page}.${l}.html`)));
    for (const lang of available) {
      const file = path.join(abs, lang === 'en' ? `${page}.html` : `${page}.${lang}.html`);
      let html = fs.readFileSync(file, 'utf8');
      if (lang !== 'en') html = localizeLinks(html, lang, pages, dir);
      fs.writeFileSync(file, inject(html, page, lang, available));
      console.log('doc-i18n:', path.relative(ROOT, file) || file);
    }
  }
}
