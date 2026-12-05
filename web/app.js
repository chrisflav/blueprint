// app.js — data loading, hash routing and the helpers shared by the views.
//
// Everything DOM-ish that more than one page needs lives here and is handed to
// the page modules in the `app` context object, so the page modules never have
// to import each other.

import * as model from './model.js';
import { setupPreviews, closePreviews, showStacksCard, stacksStatement } from './preview.js';
import { setupExport, closeExport } from './pdf.js';
import { sha256 } from './export/sha256.js';
import { tokens as codeTokens, languageOfClass } from './highlight.js';
import { setupPrefetch, pausePrefetch, resumePrefetch, prefetchModule } from './prefetch.js';
import { introOf, wantsIntro, showIntro, replayIntro, earlyIntro, introDecided, proseReady,
  resolveUrl, snapshotBase } from './intro.js';

// The pages, each loaded the first time it is shown: a reader who opens an
// object page never downloads the graph.  `prepare`, where a page has one, is
// called as soon as its module is in, before the snapshot is, so a page can
// start fetching what it needs (the graph: ELK) while the data arrives.
const PAGES = {
  graph: () => import('./graph.js'),
  object: () => import('./object.js'),
  contents: () => import('./contents.js'),
  document: () => import('./document.js'),
  progress: () => import('./progress.js'),
  search: () => import('./search.js'),
  blog: () => import('./blog.js'),
};
const pageModules = new Map(); // view -> Promise of its module
const loadedPages = new Map(); // view -> its module, once it is in

function loadPage(view) {
  if (!pageModules.has(view)) {
    const p = PAGES[view]().then((page) => {
      if (typeof page.prepare === 'function') {
        try { page.prepare(app); } catch (e) { console.error(e); }
      }
      loadedPages.set(view, page);
      return page;
    });
    // A failed import is worth trying again on the next visit.
    p.catch(() => pageModules.delete(view));
    pageModules.set(view, p);
  }
  return pageModules.get(view);
}

const DEFAULT_DATA = './blueprint.json';
const SAMPLE_DATA = './sample/blueprint.json';

// ---------------------------------------------------------------------------
// tiny DOM helpers
// ---------------------------------------------------------------------------

/**
 * el('div.foo#bar', {attrs}, children...) -> HTMLElement
 * Children may be nodes, strings, arrays, null or false.
 */
export function el(spec, attrs, ...children) {
  let tag = 'div';
  const classes = [];
  let id = null;
  const m = String(spec).match(/^([a-zA-Z0-9-]*)((?:[.#][^.#]+)*)$/);
  if (m) {
    if (m[1]) tag = m[1];
    for (const part of m[2].match(/[.#][^.#]+/g) || []) {
      if (part[0] === '.') classes.push(part.slice(1));
      else id = part.slice(1);
    }
  } else {
    tag = spec;
  }
  const node = document.createElement(tag);
  if (classes.length) node.className = classes.join(' ');
  if (id) node.id = id;
  if (attrs && (typeof attrs !== 'object' || attrs instanceof Node || Array.isArray(attrs))) {
    children.unshift(attrs);
    attrs = null;
  }
  if (attrs) {
    for (const [k, v] of Object.entries(attrs)) {
      if (v === null || v === undefined || v === false) continue;
      if (k === 'class') node.className = node.className ? node.className + ' ' + v : v;
      else if (k === 'style' && typeof v === 'object') Object.assign(node.style, v);
      else if (k === 'html') node.innerHTML = v;
      else if (k.startsWith('on') && typeof v === 'function') node.addEventListener(k.slice(2), v);
      else if (v === true) node.setAttribute(k, '');
      else node.setAttribute(k, String(v));
    }
  }
  append(node, children);
  return node;
}

function append(node, children) {
  for (const c of children) {
    if (c === null || c === undefined || c === false || c === true) continue;
    if (Array.isArray(c)) append(node, c);
    else if (c instanceof Node) node.appendChild(c);
    else node.appendChild(document.createTextNode(String(c)));
  }
}

export function svgEl(tag, attrs, ...children) {
  const node = document.createElementNS('http://www.w3.org/2000/svg', tag);
  // A string, node or array in the attributes slot is the first child, as in
  // `el`. Without this, `svgEl('title', text)` walks the string's characters
  // as attributes named 0, 1, 2, …, which browsers before the 2025 DOM name
  // relaxation reject with an InvalidCharacterError.
  if (attrs && (typeof attrs !== 'object' || attrs instanceof Node || Array.isArray(attrs))) {
    children.unshift(attrs);
    attrs = null;
  }
  if (attrs) {
    for (const [k, v] of Object.entries(attrs)) {
      if (v === null || v === undefined || v === false) continue;
      if (k.startsWith('on') && typeof v === 'function') node.addEventListener(k.slice(2), v);
      else node.setAttribute(k, String(v));
    }
  }
  append(node, children);
  return node;
}

export function clear(node) {
  while (node.firstChild) node.removeChild(node.firstChild);
  return node;
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) =>
    ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
}

// ---------------------------------------------------------------------------
// markdown + KaTeX
// ---------------------------------------------------------------------------

// Both the TeX-ish and the LaTeX-ish delimiters, display forms first so that
// `$$` is not mistaken for two empty inline formulas.
const KATEX_DELIMS = [
  { left: '$$', right: '$$', display: true },
  { left: '\\[', right: '\\]', display: true },
  { left: '$', right: '$', display: false },
  { left: '\\(', right: '\\)', display: false },
];

// `project.katexMacros` from the snapshot: macro name (with its backslash) to
// KaTeX definition, for instance {"\\Fbar": "\\overline{\\mathbf F}_q"}.  A
// copy is kept per loaded snapshot rather than the snapshot's own object,
// because KaTeX rewrites the values it is given into its internal form.
//
// A plain object, never `Object.create(null)`: KaTeX's macro expander calls
// `hasOwnProperty` on the object it is handed, and a prototype-less one made
// every render on the site throw (silently, inside `renderMath`) the moment a
// snapshot declared macros at all.
let katexMacros = {};

function setKatexMacros(project) {
  const declared = project && project.katexMacros;
  katexMacros = declared && typeof declared === 'object' && !Array.isArray(declared)
    ? Object.assign({}, declared)
    : {};
}

const SKIP_TAGS = new Set(['CODE', 'PRE', 'A', 'SCRIPT', 'STYLE', 'TEXTAREA']);
// A `[slug]` reference, or a citation with more than one part (`[a, b]`,
// `[a, locator]`): group 1 is the slug, group 2 what a citation brackets.
const LINK_PATTERN = model.SLUG_PATTERN + '|' + model.CITE_PATTERN;
const SLUG_RE = new RegExp(LINK_PATTERN, 'g');
// A separate non-global copy: `test` on a /g/ regex advances lastIndex and
// would then miss matches in the next string it is asked about.
const SLUG_TEST = new RegExp(LINK_PATTERN);

/**
 * Render a markdown body into `target`:
 *   1. marked -> HTML
 *   2. KaTeX auto-render (so maths is out of the way)
 *   3. `[slug]` -> a cross reference ("Definition 1.2.1") linking to the
 *      object page
 *   4. `[text](@slug)`, and `\href{@slug}{…}` in a formula -> a quiet link,
 *      set as the prose or the formula around it (see `quietLinks`)
 *   5. `[text](stacks:00DV)`, and `\href{stacks:00DV}{…}` in a formula -> a
 *      Stacks link, a quiet link whose Ctrl+click shows the statement of that
 *      Stacks project tag (see `stacksLinks`)
 *   6. fenced code in a language `highlight.js` knows (```` ```lean ````) is
 *      highlighted (see `highlightCode`)
 * `known` is a Set of existing ids; unknown slugs get a `broken` class.
 * `refs` says how a reference reads and where it leads (see `linkifySlugs`);
 * left out, it is `pageReferences`, the numbering of the active collapse
 * order with links to object pages.
 * `untrusted`: a comment's prose (true), or prose edit mode's log put in place
 * ('edited', `app.untrustedOf`), goes through `setSanitizedHtml`; an edited
 * one keeps its quiet links and folds its proofs as the snapshot's own do.
 */
export function renderBody(target, text, known, refs, { untrusted = false } = {}) {
  clear(target);
  const src = typeof text === 'string' ? text : '';
  if (!src.trim()) {
    target.appendChild(el('p.muted.small', 'No prose.'));
    return target;
  }
  if (window.marked && typeof window.marked.parse === 'function') {
    try {
      const { text, restore } = shieldMath(src);
      // Citations become links before marked runs, so that a locator with
      // maths or emphasis ("[del74, Thm. $x$]") is still one citation.
      const cited = untrusted ? text : markCitations(text, refs === undefined ? pageReferences : refs);
      const html = restore(window.marked.parse(cited, { gfm: true, breaks: false }));
      if (untrusted) setSanitizedHtml(target, html, { quiet: untrusted === 'edited' });
      else target.innerHTML = html;
    } catch (e) {
      target.innerHTML = '<pre>' + escapeHtml(src) + '</pre>';
    }
  } else {
    target.innerHTML = '<pre>' + escapeHtml(src) + '</pre>';
  }
  highlightCode(target);
  renderMath(target, { prose: !untrusted || untrusted === 'edited' });
  linkifySlugs(target, known, refs === undefined ? pageReferences : refs);
  quietLinks(target, known, refs === undefined ? pageReferences : refs);
  stacksLinks(target);
  if (!untrusted || untrusted === 'edited') foldProofs(target);
  return target;
}

/**
 * Render one line of Markdown into `target` inline, without the paragraph
 * around it, as `renderBody` renders a body: maths, citations, `[slug]`
 * references and quiet links.  Without marked the line is its text, whose
 * references and citations are linked all the same.  `untrusted` as for
 * `renderBody`.
 */
export function renderInline(target, text, known, refs, { untrusted = false } = {}) {
  clear(target);
  const src = typeof text === 'string' ? text.replace(/\s+/g, ' ').trim() : '';
  const r = refs === undefined ? pageReferences : refs;
  if (window.marked && typeof window.marked.parseInline === 'function') {
    try {
      const { text, restore } = shieldMath(src);
      if (untrusted) setSanitizedHtml(target, restore(window.marked.parseInline(text, { gfm: true })), { quiet: untrusted === 'edited' });
      else target.innerHTML = restore(window.marked.parseInline(markCitations(text, r), { gfm: true }));
    } catch (e) {
      target.textContent = src;
    }
  } else {
    target.textContent = src;
  }
  renderMath(target, { prose: !untrusted || untrusted === 'edited' });
  linkifySlugs(target, known, r);
  quietLinks(target, known, r);
  stacksLinks(target);
  return target;
}

/**
 * A statement's attribution to the literature (`model.sourceOf`) for its
 * heading, in parentheses after the title as a paper sets a theorem's
 * optional argument: "Kato's Euler system (Kato [Kat04, Thm. 12.5])", the
 * citations read and linked as in a body, the parentheses plain text.  An
 * object with no title of its own has the parenthesis alone in its place.
 * null when it has none.
 */
export function headingSource(o, known, refs) {
  const src = model.sourceOf(o);
  if (!src) return null;
  const titled = model.ownTitle(o) !== null;
  return el('span.heading-source', titled ? ' (' : '(',
    renderInline(el('span.heading-source-text'), src, known, refs, { untrusted: app.untrustedOf(o) }), ')');
}

// ---------------------------------------------------------------------------
// untrusted markdown (comments)
// ---------------------------------------------------------------------------

// What a comment may contain once marked has turned it into HTML: the tags
// markdown itself produces, and of the attributes only a link's address and a
// code block's language.
// Everything else (scripts, styles, event handlers, images, iframes) goes.
const SAFE_TAGS = new Set(['P', 'BR', 'HR', 'EM', 'STRONG', 'DEL', 'CODE', 'PRE', 'BLOCKQUOTE',
  'UL', 'OL', 'LI', 'A', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6',
  'TABLE', 'THEAD', 'TBODY', 'TR', 'TH', 'TD', 'SPAN']);

// The address marked gives a quiet link, `[text](@slug)`.
const QUIET_HREF = /^@[A-Za-z0-9][A-Za-z0-9._~\/-]*$/;
// The class marked gives the code of a fenced block with an info string.
const CODE_CLASS = /^language-[A-Za-z0-9_+#.-]+$/;
// The address of a Stacks link, `[text](stacks:00DV)`: a Stacks project tag,
// four digits and letters.
const STACKS_HREF = /^stacks:[0-9A-Za-z]{4}$/;

/**
 * Put `html` into `target` keeping only `SAFE_TAGS`.  The HTML is parsed in an
 * inert document, where nothing loads and no handler runs, and only what
 * survives is moved over.  Without a DOMParser the source is shown as text.
 * `quiet`: a link may keep an `@slug` address, for `quietLinks` to make a quiet
 * link of, or a `stacks:00DV` one, for `stacksLinks` (an edited object's
 * prose; never a comment's).
 */
function setSanitizedHtml(target, html, { quiet = false } = {}) {
  if (typeof DOMParser !== 'function') {
    target.textContent = html.replace(/<[^>]*>/g, '');
    return;
  }
  const doc = new DOMParser().parseFromString(html, 'text/html');
  const clean = (node) => {
    for (const c of [...node.childNodes]) {
      if (c.nodeType === 3) continue;
      if (c.nodeType !== 1 || !SAFE_TAGS.has(c.tagName)) {
        // An unknown element keeps its text, never its markup.
        if (c.nodeType === 1 && !['SCRIPT', 'STYLE'].includes(c.tagName)) {
          node.replaceChild(doc.createTextNode(c.textContent), c);
        } else {
          node.removeChild(c);
        }
        continue;
      }
      for (const a of [...c.attributes]) {
        const keep = c.tagName === 'A' && a.name === 'href'
          && (/^(https?:|#|\/|\.)/i.test(a.value.trim())
            || (quiet && (QUIET_HREF.test(a.value.trim()) || STACKS_HREF.test(a.value.trim()))))
          // a code block's language, for `highlightCode`
          || (c.tagName === 'CODE' && a.name === 'class' && CODE_CLASS.test(a.value));
        if (!keep) c.removeAttribute(a.name);
      }
      if (c.tagName === 'A') c.setAttribute('rel', 'nofollow noopener');
      clean(c);
    }
  };
  clean(doc.body);
  clear(target);
  for (const c of [...doc.body.childNodes]) target.appendChild(document.importNode(c, true));
}

// ---------------------------------------------------------------------------
// folding proofs
// ---------------------------------------------------------------------------

// A body's `## Proof` heading and everything after it, up to the next heading
// of the same level or above, becomes a disclosure: the heading is its
// summary, so a click on "Proof." folds or unfolds that one proof.  Proofs
// start folded unless the reader has chosen otherwise, a choice kept in
// localStorage and offered by `proofToggle` on the pages that show proofs.
const PROOFS_KEY = 'blueprint.proofs';
let proofsFolded = readProofsFolded();

function readProofsFolded() {
  try {
    return typeof localStorage === 'undefined' || localStorage.getItem(PROOFS_KEY) !== 'shown';
  } catch (e) {
    return true;
  }
}

function isProofHeading(node) {
  if (!node || node.nodeType !== 1 || !/^H[1-6]$/.test(node.tagName)) return false;
  return /^proof\b/i.test(String(node.textContent || '').trim());
}

/**
 * A proof as a disclosure: `head` is its summary, `body` what folds away, an
 * end mark closes it.  Folded, unless the reader has chosen to show proofs.  The one shape
 * for a proof object (`DESIGN.md` §2.5) and for a `## Proof` section still in
 * a body.
 */
export function proofDisclosure(head, body) {
  body.appendChild(el('div.proof-end', { 'aria-hidden': 'true' }, '\u220e'));
  return el('details.proof', { open: !proofsFolded }, el('summary.proof-head', head), body);
}

/** Wrap every proof among the top-level blocks of a rendered body. */
export function foldProofs(target) {
  const blocks = [...target.childNodes];
  for (let i = 0; i < blocks.length; i += 1) {
    const h = blocks[i];
    if (!isProofHeading(h)) continue;
    const level = Number(h.tagName[1]);
    const body = el('div.proof-body');
    let j = i + 1;
    for (; j < blocks.length; j += 1) {
      const n = blocks[j];
      if (n.nodeType === 1 && /^H[1-6]$/.test(n.tagName) && Number(n.tagName[1]) <= level) break;
      body.appendChild(n);
    }
    target.insertBefore(proofDisclosure(h, body), blocks[j] || null);
    i = j - 1;
  }
  return target;
}

/** Fold or unfold every proof, now and on every page from here on. */
export function setProofsFolded(folded) {
  proofsFolded = !!folded;
  try { localStorage.setItem(PROOFS_KEY, proofsFolded ? 'folded' : 'shown'); } catch (e) { /* private mode */ }
  for (const d of document.querySelectorAll('details.proof')) d.open = !proofsFolded;
  for (const b of document.querySelectorAll('button.proof-toggle')) setToggleLabel(b);
}

function setToggleLabel(button) {
  button.textContent = proofsFolded ? 'Unfold proofs' : 'Fold proofs';
  button.setAttribute('aria-pressed', proofsFolded ? 'true' : 'false');
  button.title = proofsFolded
    ? 'Show every proof on the site; a single proof opens with a click on its heading'
    : 'Hide every proof on the site, leaving the statements';
}

/** The button that folds and unfolds every proof. */
export function proofToggle() {
  const b = el('button.proof-toggle', { type: 'button', onclick: () => setProofsFolded(!proofsFolded) });
  setToggleLabel(b);
  return b;
}

/**
 * Cross references outside the document view — object pages, the graph's side
 * panel, the intro, the cards — read as the document numbers them, along the
 * collapse order the route has chosen (the graph's `collapse=`) or else the
 * default one, so the number a reader sees is the one they will find in the
 * document.  They lead to the level of what they name (`levelHref`).
 */
function pageReferences(slug) {
  const m = app.model;
  if (!m) return null;
  const wanted = app.route && app.route.params.get('collapse');
  const kind = wanted && m.kinds[wanted] && m.kinds[wanted].collapse
    ? wanted
    : m.defaultCollapse || m.collapseKinds[0];
  if (!kind) return null;
  const outline = model.documentOutline(m, kind);
  const ref = model.referenceOf(outline, slug);
  return ref && { ...ref, href: levelHref(outline, kind, slug) };
}

/**
 * Where a reference to `id` leads: to its level.  In the graph, the level it
 * is drawn at: every section above it opened, and it too when it has
 * contents, so the reader is in it, with it selected.  Anywhere else, its
 * level in the document (`documentLevelOf`): the page with it and its
 * siblings, scrolled to it, as in the document itself.
 */
function levelHref(outline, kind, id) {
  if (app.route && app.route.view === 'graph') {
    const order = model.collapseOrder(app.model, kind);
    const expand = [...model.expandableAncestorsOf(order, id)];
    if (order.expandable.has(id)) expand.push(id);
    const params = new URLSearchParams(app.route.params);
    params.set('collapse', kind);
    if (expand.length) params.set('expand', expand.join(',')); else params.delete('expand');
    params.set('sel', id);
    return buildHash('graph', null, params);
  }
  return documentLevelHref(outline, kind, id) || objectHref(id);
}

/**
 * The document's page for the level `id` is on, scrolled to it: the top of
 * the document when it is at the top.  null when the document leaves it out.
 */
function documentLevelHref(outline, kind, id) {
  const page = model.documentLevelOf(outline, id);
  if (page === undefined) return null;
  const q = new URLSearchParams({ collapse: kind });
  q.set('focus', id);
  return buildHash('document', page, q);
}

/**
 * The document's page where `id` is the head (`documentPageOf`), which the
 * contents lead to: chapter 2 to the page of 2 with 2.1, 2.2, …, at its top.
 * Something with nothing under it heads no page and is read among its
 * siblings, scrolled to.  null when the document leaves it out.
 */
function documentPageHref(outline, kind, id) {
  const page = model.documentPageOf(outline, id);
  if (page === undefined) return null;
  const q = new URLSearchParams({ collapse: kind });
  if (page !== id) q.set('focus', id);
  return buildHash('document', page, q);
}

/**
 * The document's page that `id` heads, at its top, whether or not anything is
 * under it: where the search sends a chapter or a section, so that the page
 * reads with its title.  null when the document leaves it out.
 */
function documentHeadHref(outline, kind, id) {
  if (!outline.byId.has(id)) return null;
  return buildHash('document', id, new URLSearchParams({ collapse: kind }));
}

/**
 * Markdown and TeX disagree about `_`, `*`, `\` and blank lines: marked turns
 * `\varpi_E^n` into emphasis and a display formula into two paragraphs
 * before KaTeX ever sees them.  So every maths span is lifted out first and
 * put back, HTML-escaped, after marked has run.  Recognised, in this order:
 * `$$…$$`, `\[…\]`, `\(…\)`, `$…$`; fenced and inline code are left
 * to marked (`model.mathRegExp`, which the PDF export reads maths with too).
 * Inline formulas may wrap across source lines and start with digits (e.g.
 * `$0=[0]$`), just as they may in KaTeX auto-render.
 */
export function shieldMath(src) {
  const spans = [];
  const text = src.replace(model.mathRegExp(), (whole, code, math) => {
    if (code !== undefined) return whole;
    spans.push(math);
    // A token marked leaves alone: no markdown characters, no letters it
    // could join to a word.
    return `⁣MATH${spans.length - 1}⁣`;
  });
  const restore = (html) =>
    html.replace(/⁣MATH(\d+)⁣/g, (_, i) => escapeHtml(spans[Number(i)]));
  return { text, restore };
}

/**
 * The options every call to KaTeX auto-render gets, anywhere on the site.
 * Exported so the tests can look at them without a browser.
 *
 * `throwOnError: false` plus `errorCallback` is what keeps one broken formula
 * from taking a page with it: KaTeX leaves that formula as red source text and
 * carries on with the rest of the element.
 */
/**
 * LaTeX commands the corpora use that KaTeX lacks, defined as macros so the
 * project's own macro files can keep them. A project's declaration of the
 * same name wins. `\ensuremath` is the identity because auto-render only ever
 * hands KaTeX maths.
 */
const COMPAT_MACROS = {
  '\\ensuremath': '#1',
  // `\lhook\joinrel\longrightarrow` is how LaTeX spells a long hook arrow.
  // KaTeX has no bare hook glyph, so the macro looks ahead, consumes the
  // rest of the idiom and produces the extensible hook arrow stretched to
  // the length of `\longrightarrow`; a bare `\lhook` is a plain hook arrow.
  '\\lhook': (ctx) => {
    const t1 = ctx.future();
    if (!t1 || t1.text !== '\\joinrel') return '\\hookrightarrow';
    ctx.popToken();
    const t2 = ctx.future();
    if (t2 && t2.text === '\\longrightarrow') { ctx.popToken(); return '\\xhookrightarrow{\\hphantom{xx}}'; }
    if (t2 && t2.text === '\\rightarrow') { ctx.popToken(); return '\\hookrightarrow'; }
    return '\\hookrightarrow';
  },
  '\\joinrel': '\\mathrel{}',
  '\\bm': '\\boldsymbol{#1}',
  '\\mathbbm': '\\mathbb{#1}',
};

export function katexOptions() {
  return {
    delimiters: KATEX_DELIMS,
    macros: Object.assign({}, COMPAT_MACROS, katexMacros),
    throwOnError: false,
    // `\mathrm{ét}` is fine to render; KaTeX only warns that real LaTeX
    // would want \text for the accent. Everything else strict still warns.
    strict: (code) => (code === 'unicodeTextInMathMode' ? 'ignore' : 'warn'),
    errorCallback: (msg) => {
      // A formula the project's macros do not cover is a blueprint bug, not a
      // site bug: say so once in the console and leave the source on the page.
      if (typeof console !== 'undefined' && console.warn) console.warn('KaTeX:', msg);
    },
    ignoredTags: ['script', 'noscript', 'style', 'textarea', 'pre', 'code'],
  };
}

/**
 * Highlight the fenced code under `root`: every `<pre><code
 * class="language-…">` marked has written for a language `highlight.js`
 * knows has its text cut into `span.hl-<type>` runs, which `style.css`
 * colours.  The text itself is not changed, and code in any other language
 * is left plain.  Maths and `[slug]` links are never looked for in code.
 */
export function highlightCode(root) {
  for (const code of root.querySelectorAll('pre code')) {
    const runs = codeTokens(code.textContent, languageOfClass(code.className));
    if (!runs) continue;
    clear(code);
    for (const r of runs) {
      code.appendChild(r.type === 'text' ? document.createTextNode(r.text) : el('span.hl-' + r.type, r.text));
    }
  }
  return root;
}

// A quiet link inside a formula, `\href{@slug}{…}`: the one `\href` KaTeX is
// trusted with, its address one `QUIET_HREF` takes, as marked's for
// `[text](@slug)`.  KaTeX sets the part of the formula it links in an
// `<a href="@slug">`, which `quietLinks` then takes as it takes the other.
// A Stacks link, `\href{stacks:00DV}{…}`, likewise, for `stacksLinks`.
function trustQuietHref(context) {
  return context.command === '\\href' && (QUIET_HREF.test(context.url) || STACKS_HREF.test(context.url));
}

/**
 * KaTeX over every formula in `root`.  In `prose`, a body `renderBody` renders
 * or a line `renderInline` does, the snapshot's or prose edit mode's, a formula
 * may hold quiet links (`trustQuietHref`); in a title, which is often a link of
 * its own, or a comment, `\href` stays unsupported.
 */
export function renderMath(root, { prose = false } = {}) {
  if (typeof window.renderMathInElement !== 'function') return;
  try {
    window.renderMathInElement(root, prose ? { ...katexOptions(), trust: trustQuietHref } : katexOptions());
  } catch (e) {
    // The raw text stays on the page, but a failure here is a site bug and
    // must not be silent: it once hid every formula on every page.
    if (typeof console !== 'undefined' && console.error) console.error('KaTeX auto-render failed:', e);
  }
}

/**
 * Replace `[slug]` in text nodes by links, skipping code and maths.
 *
 * A reference reads the way a paper's does, "Definition 1.2.1": `refs(slug)`
 * returns `{word, number, href}` for an object the document numbers, and
 * `null` for one it does not, which keeps its slug as the link text.  When the
 * prose already says the word ("by Lemma [lem-x]"), or any word a reference is
 * named with ("Thm [x]", "Props. [x]", any kind of the schema), only the number
 * is added, so it does not read "Lemma Lemma 2.3" or "Thm Theorem 2.3".  The slug is the link's tooltip
 * either way, and an unknown slug is a broken link exactly as before.  Without
 * `refs` every link text is the slug.  Explicit link text, `[text](…)`, is
 * markdown's and never reaches this pass.
 */
/**
 * The citations with more than one part in Markdown source (`[a, b]`, `[a,
 * locator]`; maths already shielded), as HTML marked passes through: the
 * labels linked as `citationNode` links them, the locator left as Markdown
 * for marked to read.  Code spans are left alone, and so are brackets whose
 * first part names no reference.
 */
const CITE_SOURCE_RE = new RegExp(model.CITE_PATTERN, 'g');
// What is code in Markdown, never a citation: fenced blocks (``` or ~~~),
// lines indented as code (four spaces or a tab; a list's continuation lines
// too, where a plain citation is still linked in the text afterwards), and
// code spans of any number of backticks.
const CODE_SOURCE_RE = /((?:^|\n)(`{3,}|~{3,})[^\n]*\n[\s\S]*?(?:\n\2[^\n]*|$)|(?:^|\n)(?: {4}|\t)[^\n]*|(`+)[\s\S]*?\3)/g;
function markCitations(text, refs) {
  const m0 = app.model;
  if (!m0) return text;
  const out = [];
  let last = 0;
  const cite = (chunk) => chunk.replace(CITE_SOURCE_RE, (whole, inner, at, all) => {
    // Not in a link's text, `[see [a, x]](url)`, nor inside an HTML tag.
    if (all.startsWith('](', at + whole.length)) return whole;
    if (all.lastIndexOf('<', at) > all.lastIndexOf('>', at)) return whole;
    const c = model.parseCitation(m0, inner);
    if (!c) return whole;
    const links = c.items.map((id) => {
      const ref = refs ? refs(id) : null;
      const href = (ref && ref.href) || objectHref(id);
      return `<a class="objlink ref cite-label" href="${escapeHtml(href)}" title="${escapeHtml(id)}" data-ref="${escapeHtml(id)}">` +
        escapeHtml(model.referenceLabelOf(m0, id) || id) + '</a>';
    });
    return '<span class="cite">&#91;' + links.join(', ') + (c.locator ? ', ' + c.locator : '') + '&#93;</span>';
  });
  for (const m of text.matchAll(CODE_SOURCE_RE)) {
    out.push(cite(text.slice(last, m.index)), m[0]);
    last = m.index + m[0].length;
  }
  out.push(cite(text.slice(last)));
  return out.join('');
}

/**
 * A citation as a paper sets it: "[Del74]", "[Del74, Del80]", "[SGA4, Exp. X,
 * Cor. 4.3]", each label a link to its entry in the bibliography (or to its
 * page, when the document does not show it), with a preview on hover.
 */
function citationNode(ids, locator, refs) {
  const span = el('span.cite');
  span.appendChild(document.createTextNode('['));
  ids.forEach((id, i) => {
    if (i) span.appendChild(document.createTextNode(', '));
    const ref = refs ? refs(id) : null;
    span.appendChild(el('a', {
      class: 'objlink ref cite-label',
      href: (ref && ref.href) || objectHref(id),
      title: id,
      'data-ref': id,
    }, (app.model && model.referenceLabelOf(app.model, id)) || id));
  });
  if (locator) span.appendChild(document.createTextNode(', ' + locator));
  span.appendChild(document.createTextNode(']'));
  return span;
}

export function linkifySlugs(root, known, refs) {
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
    acceptNode(node) {
      for (let p = node.parentNode; p && p !== root; p = p.parentNode) {
        if (p.nodeType !== 1) continue;
        if (SKIP_TAGS.has(p.tagName)) return NodeFilter.FILTER_REJECT;
        if (p.classList && (p.classList.contains('katex') || p.classList.contains('katex-display'))) {
          return NodeFilter.FILTER_REJECT;
        }
      }
      return SLUG_TEST.test(node.nodeValue) ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_SKIP;
    },
  });
  const targets = [];
  let n;
  while ((n = walker.nextNode())) targets.push(n);

  for (const node of targets) {
    const frag = document.createDocumentFragment();
    let last = 0;
    const text = node.nodeValue;
    SLUG_RE.lastIndex = 0;
    let m;
    while ((m = SLUG_RE.exec(text)) !== null) {
      if (m[2] !== undefined) {
        // `[a, b]` or `[a, locator]`: a citation when `a` names a reference,
        // and otherwise prose, left as it is.
        const cite = app.model ? model.parseCitation(app.model, m[2]) : null;
        if (!cite) continue;
        if (m.index > last) frag.appendChild(document.createTextNode(text.slice(last, m.index)));
        frag.appendChild(citationNode(cite.items, cite.locator, refs));
        last = m.index + m[0].length;
        continue;
      }
      const slug = m[1];
      const target = app.model && app.model.byId.get(slug);
      if (model.isReference(target)) {
        if (m.index > last) frag.appendChild(document.createTextNode(text.slice(last, m.index)));
        frag.appendChild(citationNode([slug], '', refs));
        last = m.index + m[0].length;
        continue;
      }
      const ok = !known || known.has(slug);
      const ref = ok && refs ? refs(slug) : null;
      // "Lemma [x]" and "Thm [x]" already have their word: it is not
      // repeated, and it goes into the link, which reads "Lemma 2.3" either way.
      const naming = ref && app.model ? model.referenceNaming(app.model, ref, text.slice(last, m.index)) : '';
      const start = m.index - naming.length;
      if (start > last) frag.appendChild(document.createTextNode(text.slice(last, start)));
      const label = naming ? naming.replace(/\s+/g, ' ') + ref.number
        : ref && app.model ? model.referenceLabel(app.model, ref, '') : slug;
      frag.appendChild(
        el(
          'a',
          {
            class: 'objlink' + (ok ? '' : ' broken') + (ref ? ' ref' : ''),
            href: ok ? (ref && ref.href) || objectHref(slug) : null,
            title: ok ? slug : `${slug} does not resolve to an object`,
            'data-ref': ref ? slug : null,
          },
          label,
        ),
      );
      last = m.index + m[0].length;
    }
    if (last < text.length) frag.appendChild(document.createTextNode(text.slice(last)));
    node.parentNode.replaceChild(frag, node);
  }
}

// The key a quiet link is followed with: Ctrl, or ⌘ on a Mac, where a click
// with Ctrl held opens the context menu.
const FOLLOW_KEY = typeof navigator !== 'undefined' && /Mac|iPhone|iPad|iPod/.test(navigator.platform || '') ? '⌘' : 'Ctrl';

/**
 * A quiet link, `[text](@slug)` in prose: words that lead to the object they
 * name without looking like a link.  marked makes it an `<a href="@slug">`;
 * here its address becomes the one a `[slug]` reference to the same object
 * has (`refs`), kept in `data-href` rather than `href`, so that the browser
 * treats its words as the prose around it: a press and a drag select them, a
 * click, any button, does nothing, no address shows under the pointer, and the
 * Tab key passes it by.  The `quietlink` class sets it as that prose too,
 * underlined only under the pointer (style.css), and a click with Ctrl held,
 * ⌘ on a Mac, follows it (`watchQuietLinks`).  It previews nothing.  A slug
 * that resolves to no object leaves its words alone, leading nowhere.  A
 * comment's links have lost an `@` address to `setSanitizedHtml` already, so
 * none is quiet.
 *
 * In a formula, `\href{@slug}{…}` links part of it the same way
 * (`trustQuietHref`): KaTeX's `<a>` around that part becomes a quiet link,
 * and the address it also gives its MathML, for screen readers, goes.
 */
export function quietLinks(root, known, refs) {
  for (const n of root.querySelectorAll('.katex-mathml [href^="@"]')) n.removeAttribute('href');
  for (const a of root.querySelectorAll('a[href^="@"]')) {
    const slug = a.getAttribute('href').slice(1);
    const ok = slug !== '' && (!known || known.has(slug));
    a.removeAttribute('href');
    a.setAttribute('class', 'quietlink' + (ok ? '' : ' broken'));
    if (!ok) {
      a.setAttribute('title', `${slug} does not resolve to an object`);
      continue;
    }
    const ref = refs ? refs(slug) : null;
    const o = app.model && app.model.byId.get(slug);
    const name = ref ? model.referenceText(ref) : o ? model.titleOf(o) : slug;
    a.setAttribute('data-href', (ref && ref.href) || objectHref(slug));
    a.setAttribute('data-quiet', slug);
    a.setAttribute('title', `${name} (${FOLLOW_KEY}+click to open)`);
  }
}

/**
 * A Stacks link, `[text](stacks:00DV)` in prose or `\href{stacks:00DV}{…}` in
 * a formula: words, or part of a formula, that cite a statement of the Stacks
 * project, set as a quiet link is (`quietLinks`), the same `quietlink` class:
 * the prose around it, underlined only under the pointer, a press and a drag
 * selecting it, a plain click doing nothing.  A click with Ctrl held, ⌘ on a
 * Mac, shows the statement of the tag in a card beside it (`watchQuietLinks`,
 * `showStacksCard`), from the snapshot's `stacks`, which `blueprint stacks`
 * fetched.  The tag is kept in `data-stacks`, in capitals; an address that is
 * no tag leaves its words alone, leading nowhere.
 */
export function stacksLinks(root) {
  for (const n of root.querySelectorAll('.katex-mathml [href^="stacks:"]')) n.removeAttribute('href');
  for (const a of root.querySelectorAll('a[href^="stacks:"]')) {
    const raw = a.getAttribute('href').slice('stacks:'.length);
    a.removeAttribute('href');
    if (!STACKS_HREF.test('stacks:' + raw)) {
      a.setAttribute('class', 'quietlink broken');
      a.setAttribute('title', `${raw} is not a Stacks project tag`);
      continue;
    }
    const tag = raw.toUpperCase();
    const s = stacksStatement(app.model, tag);
    a.setAttribute('class', 'quietlink stackslink');
    a.setAttribute('data-stacks', tag);
    a.setAttribute('title', `${s ? s.lead : 'Tag ' + tag}, Stacks project (${FOLLOW_KEY}+click to show)`);
  }
}

// ---------------------------------------------------------------------------
// shared bits of UI
// ---------------------------------------------------------------------------

export function objectHref(id, params) {
  const q = params ? '?' + new URLSearchParams(params).toString() : '';
  return '#/object/' + encodeURIComponent(id) + q;
}

export function objLink(m, id, extra) {
  const o = m.byId.get(id);
  if (!o) return el('span.muted', { title: 'unknown object' }, id);
  return el('a.objlink', { href: objectHref(id), title: id }, model.titleOf(o), extra);
}

/** A status badge; none while the progress is hidden, unless `opts.always` (the Progress page). */
export function statusBadge(status, opts = {}) {
  if (!app.showProgress && !opts.always) return null;
  const s = status || 'none';
  const label = status ? model.STATUS_LABEL[status] || status : opts.noneLabel || 'no Lean ref';
  return el('span', { class: 'badge status-' + s, title: 'derived status: ' + label },
    el('span.dot'), label);
}

export function kindBadge(kind) {
  return el('span.badge.kind', kind);
}

/**
 * The badge naming where `o` comes from, its provenance value's label on the
 * value's colour (`model.provenanceOf`); null when the project declares no
 * provenance or `o` carries no declared value.  Unlike the status it is
 * about the mathematics, so it shows whether or not the progress does.
 */
export function provenanceBadge(m, o) {
  const p = model.provenanceOf(m);
  const v = model.provenanceValueOf(m, o);
  if (!v) return null;
  return el('span.badge.prov.pv', { style: model.provenanceStyle(v), title: p.attr + ': ' + v.value }, v.label);
}

/** A progress bar; none while the progress is hidden, unless `opts.always` (the Progress page). */
export function progressBar(p, opts = {}) {
  if (!app.showProgress && !opts.always) return null;
  if (!p || !p.total) return el('span.muted.small', '—');
  const pct = Math.round((100 * p.proved) / p.total);
  if (p.mix) {
    // One segment per status, as the progress page's status mix.
    const parts = model.STATUS_BAR_ORDER.filter((s) => p.mix[s]);
    const title = `${p.proved} of ${p.total} proved\n` +
      parts.map((s) => `${model.STATUS_LABEL[s]}: ${p.mix[s]}`).join('\n');
    return el('span.bar-row', { style: opts.style || {} },
      el('span.bar.mix', { title }, ...parts.map((s) => el('span', {
        style: { width: (100 * p.mix[s]) / p.total + '%', background: `var(--st-${s})` },
      }))),
      el('span.num', `${p.proved}/${p.total}`));
  }
  return el('span.bar-row', { style: opts.style || {} },
    el('span.bar', { title: `${p.proved} of ${p.total} proved` }, el('span', { style: { width: pct + '%' } })),
    el('span.num', `${p.proved}/${p.total}`));
}

/** Heading with the standard badges, used by several pages. */
export function objectHeadBadges(m, o) {
  const st = model.statusOf(m, o.id);
  return [kindBadge(o.kind), st === null ? null : statusBadge(st)];
}

// ---------------------------------------------------------------------------
// routing
// ---------------------------------------------------------------------------

function parseHash() {
  let h = String(location.hash || '').replace(/^#/, '');
  if (!h || h === '/') h = '/graph';
  const qi = h.indexOf('?');
  const path = qi >= 0 ? h.slice(0, qi) : h;
  const query = qi >= 0 ? h.slice(qi + 1) : '';
  const segs = path.replace(/^\/+/, '').split('/');
  const view = segs[0] || 'graph';
  let id = null;
  if (segs.length > 1) {
    const raw = segs.slice(1).join('/');
    try {
      id = decodeURIComponent(raw);
    } catch (e) {
      id = raw;
    }
  }
  return { view: PAGES[view] ? view : 'graph', id, params: new URLSearchParams(query), raw: h };
}

function buildHash(view, id, params) {
  const q = params ? params.toString() : '';
  return '#/' + view + (id ? '/' + encodeURIComponent(id) : '') + (q ? '?' + q : '');
}

let suppressRoute = 0;

// ---------------------------------------------------------------------------
// the application object handed to every page
// ---------------------------------------------------------------------------

const app = {
  // data
  snapshot: null,
  model: null,
  dataUrl: null,
  baseUrl: null,
  history: null, // {snapshots:[...]} from data/index.json, or null
  blogData: undefined, // {posts:[...]} from blog.json, null for none, undefined until known
  viewingSha: null, // non-null while a historical snapshot is displayed
  showProgress: false, // true once the reader shows the formalization progress

  // routing
  route: null,
  rendered: null, // a Promise that settles once the last route's page is drawn (or superseded)

  // helpers (re-exported so pages only import ./app.js)
  el,
  svgEl,
  clear,
  renderBody,
  renderInline,
  headingSource,
  renderMath,
  proofToggle,
  proofDisclosure,
  katexOptions,
  linkifySlugs,
  objLink,
  objectHref,
  statusBadge,
  kindBadge,
  provenanceBadge,
  progressBar,
  objectHeadBadges,
  /** How a reference to `id` reads here: {word, number, href}, or null. */
  referenceFor: pageReferences,
  documentLevelHref,
  documentPageHref,
  documentHeadHref,
  /**
   * SHA-256 of the bytes of the snapshot on screen (a Promise), which its
   * prepared PDFs are filed under.  Worked out the first time it is asked
   * for, by the export, rather than on every load.
   */
  get snapshotHash() {
    if (!snapshotHashPromise && snapshotBytes) {
      snapshotHashPromise = sha256(snapshotBytes).catch(() => null);
      snapshotBytes = null;
    }
    return snapshotHashPromise;
  },

  /**
   * Navigate to a route.  `replace` swaps the current history entry instead of
   * pushing one, for a page that redirects an old-style link to where it now
   * lives: Back must not land on the link again and be redirected again.
   */
  go(view, id, params, { replace = false } = {}) {
    const hash = buildHash(view, id, params);
    if (replace) {
      history.replaceState(null, '', hash);
      render();
    } else {
      location.hash = hash;
    }
  },

  /**
   * Update the query part of the current route.
   * `silent` rewrites the URL without re-running the router, for pages that
   * patch their own DOM (the graph does this for selection and hover).
   */
  setParams(updates, { silent = false, replace = true } = {}) {
    const params = new URLSearchParams(app.route.params);
    for (const [k, v] of Object.entries(updates)) {
      if (v === null || v === undefined || v === '') params.delete(k);
      else params.set(k, String(v));
    }
    const hash = buildHash(app.route.view, app.route.id, params);
    if (hash === '#' + app.route.raw) return;
    app.route = { ...app.route, params, raw: hash.slice(1) };
    if (replace) {
      // replaceState does not fire hashchange, so nothing to suppress.
      history.replaceState(null, '', hash);
      if (!silent) render();
    } else {
      if (silent) suppressRoute += 1;
      location.hash = hash; // fires hashchange
    }
  },

  /** Load a different snapshot file (time slider). */
  async showSnapshot(entry) {
    // Edits are made on the current snapshot, not on a past one.
    if (app.editor) await setEditing(false, { draw: false });
    if (!entry) {
      await loadInto(app.dataUrlOriginal, { sha: null });
    } else {
      const url = new URL(entry.file, app.baseUrl).href;
      await loadInto(url, { sha: entry.sha, keepBase: true, entry });
    }
    await render();
  },

  /** The blog's posts (a Promise of {posts}, or of null for no blog). */
  blog: () => loadBlog(),

  /** Show or hide the formalization progress, remembered for the reader. */
  setShowProgress: (shown) => setShowProgress(shown),

  /** Put `text` in the top bar's search box (the search page's query). */
  setQuickSearch: (text) => setQuickSearch(text),

  /**
   * Edit mode (edit.js): the editor while it is on, null in reading mode.
   * The pages call into it only when it is set, so with it off they draw
   * and behave exactly as they do without it.
   */
  editor: null,
  /**
   * How far to trust the prose of `o` (`renderBody`'s `untrusted`): false for
   * the snapshot's own, always so in reading mode; 'edited' for an object
   * edit mode's log put in place (from an edit file, the browser's store or
   * the editor), whose prose goes through the sanitiser.
   */
  untrustedOf: (o) => (app.editor ? app.editor.untrusted(o) : false),
  /** Enter or leave edit mode. */
  setEditing: (on) => setEditing(on),
  /** Draw the page on screen again, for the editor after a change. */
  refresh: () => render(),

  /** Known object ids, for `[slug]` link resolution. */
  knownIds() {
    return app.model ? new Set(app.model.byId.keys()) : new Set();
  },
};

// ---------------------------------------------------------------------------
// data loading
// ---------------------------------------------------------------------------

async function fetchJson(url) {
  const res = await fetch(url, { cache: 'no-cache' });
  if (!res.ok) throw new Error(`HTTP ${res.status} ${res.statusText} for ${url}`);
  return res.json();
}

// The snapshot's bytes until its hash is asked for (`app.snapshotHash`).
let snapshotBytes = null;
let snapshotHashPromise = null;

/**
 * The request for `url`: the one index.html started before any script had
 * arrived, when it is for this URL and not yet taken, or a new one.
 */
function fetchSnapshot(url) {
  const early = typeof window !== 'undefined' ? window.blueprintSnapshot : null;
  if (early && early.url === url && early.response) {
    window.blueprintSnapshot = null; // once: a later load of the same URL is a fresh one
    return early.response;
  }
  return fetch(url, { cache: 'no-cache' });
}

async function loadInto(url, { sha = null, keepBase = false, entry = null, before = null } = {}) {
  // The bytes, not just the JSON: the PDF export finds what was prepared for
  // this snapshot by their hash.
  const res = await fetchSnapshot(url);
  if (!res.ok) throw new Error(`HTTP ${res.status} ${res.statusText} for ${url}`);
  const buffer = await res.arrayBuffer();
  // What follows keeps the page busy, for a second or more with a large
  // snapshot: not while the intro's title is still playing (`before`).
  if (before) await before;
  const bytes = new Uint8Array(buffer);
  const snapshot = JSON.parse(new TextDecoder('utf-8').decode(bytes));
  if (!snapshot || !Array.isArray(snapshot.objects)) {
    throw new Error(`${url} is not a blueprint snapshot (no "objects" array)`);
  }
  app.snapshot = snapshot;
  snapshotBytes = bytes;
  snapshotHashPromise = null;
  app.model = model.buildModel(snapshot);
  setKatexMacros(app.model.project);
  app.dataUrl = url;
  if (!keepBase) app.baseUrl = new URL('.', new URL(url, location.href)).href;
  app.viewingSha = sha;
  app.viewingEntry = entry;
  updateChrome();
}

async function loadHistory() {
  if (!app.baseUrl) return;
  try {
    const idx = await fetchJson(new URL('data/index.json', app.baseUrl).href);
    if (idx && Array.isArray(idx.snapshots) && idx.snapshots.length) {
      idx.snapshots = idx.snapshots
        .slice()
        .sort((a, b) => String(a.date).localeCompare(String(b.date)));
      app.history = idx;
    } else {
      app.history = null;
    }
  } catch (e) {
    app.history = null; // no history index: the slider stays hidden
  }
}

// The blog, blog.json beside the snapshot, which `blueprint site` writes for
// `[site] blog`: asked for once, after the first page is drawn unless that is
// the Blog page.  Its tab is shown only once it is known to have posts.
let blogPromise = null;

function loadBlog() {
  if (!blogPromise) {
    blogPromise = (async () => {
      try {
        const blog = await fetchJson(new URL('blog.json', snapshotBase(app)).href);
        return blog && Array.isArray(blog.posts) && blog.posts.length ? blog : null;
      } catch (e) {
        return null; // no blog.json: no blog
      }
    })().then((blog) => {
      app.blogData = blog;
      for (const a of document.querySelectorAll('#tabs a')) {
        if (a.dataset.view === 'blog') a.hidden = !blog;
      }
      return blog;
    });
  }
  return blogPromise;
}

function dataUrlFromQuery() {
  const q = new URLSearchParams(location.search);
  return q.get('data') || DEFAULT_DATA;
}

// ---------------------------------------------------------------------------
// formalization progress, shown or hidden
// ---------------------------------------------------------------------------

// Everything that says how far the formalization has got in the graph and the
// document — the statuses and their badges, the colours of the graph's nodes,
// the progress bars — starts hidden, so the site opens on the mathematics
// alone; a reader who wants it shows it with the top bar's button.  The
// Progress tab, and its page with all it says, stay either way: that page is
// what a reader opens to see the progress.  The choice is the
// reader's, kept in localStorage; `data-progress="hidden"` on <html> is for
// the stylesheet.
const PROGRESS_KEY = 'blueprint.progress';

/** Whether the page shows the progress: no, unless the reader asked for it. */
export function currentShowProgress() {
  try {
    const saved = typeof localStorage !== 'undefined' ? localStorage.getItem(PROGRESS_KEY) : null;
    return saved === 'shown';
  } catch (e) { /* private mode */ }
  return false;
}

/** Show or hide the progress on the pages drawn from now on. */
export function applyShowProgress(shown) {
  app.showProgress = !!shown;
  const root = document.documentElement;
  if (app.showProgress) root.removeAttribute('data-progress');
  else root.setAttribute('data-progress', 'hidden');
}

/** The reader's choice: remember it and draw the top bar and the page again. */
function setShowProgress(shown) {
  try { localStorage.setItem(PROGRESS_KEY, shown ? 'shown' : 'hidden'); } catch (e) { /* private mode */ }
  applyShowProgress(shown);
  updateChrome();
  render();
}

function progressToggle() {
  const shown = app.showProgress;
  return el('button.progress-toggle', {
    type: 'button',
    'aria-pressed': shown ? 'false' : 'true',
    title: shown
      ? 'Hide the formalization progress in the graph and the document (the Progress tab keeps it)'
      : 'Show the formalization progress in the graph and the document',
    onclick: () => setShowProgress(!shown),
  }, shown ? 'Hide progress' : 'Show progress');
}

/**
 * The top bar's icon (the website's mark, or the project's logo) plays the
 * project's intro again, on the landing page where it ends; the rest of the
 * brand, and the icon of a project with no intro, is the link to the graph it
 * always was.  A click that opens the link elsewhere (a new tab) is left alone.
 */
export function watchBrand(brand = typeof document !== 'undefined' && document.querySelector('.brand')) {
  if (!brand) return;
  brand.addEventListener('click', (ev) => {
    const icon = ev.target && ev.target.closest && ev.target.closest('.brand-mark, .brand-logo');
    if (!icon || !app.model || !introOf(app.model.project)) return;
    if (ev.button || ev.metaKey || ev.ctrlKey || ev.shiftKey || ev.altKey) return;
    ev.preventDefault();
    replayIntro(app, { atLanding: parseHash().raw === '/graph' });
  });
}

/**
 * A link to a place on the page, `#name` in prose (a post's citation to its
 * own reference list, say), scrolls to the element with that id.  Every other
 * fragment is a route (`#/graph`), so followed it would open the graph.  A
 * click that opens the link elsewhere (a new tab), or whose target is not on
 * the page, is left alone.
 */
export function watchAnchors(root = typeof document !== 'undefined' && document) {
  if (!root) return;
  root.addEventListener('click', (ev) => {
    const a = ev.target && ev.target.closest && ev.target.closest('a[href^="#"]');
    if (!a || ev.defaultPrevented) return;
    if (ev.button || ev.metaKey || ev.ctrlKey || ev.shiftKey || ev.altKey) return;
    const href = a.getAttribute('href');
    if (href === '#' || href.startsWith('#/')) return;
    let id = href.slice(1);
    try {
      id = decodeURIComponent(id);
    } catch (e) { /* not encoded: the id as written */ }
    const target = document.getElementById(id);
    if (!target) return;
    ev.preventDefault();
    target.scrollIntoView({ block: 'start' });
  });
}

/**
 * A quiet link (`quietLinks`) is followed only by a click with Ctrl held, or
 * ⌘ on a Mac, and then in this tab, as a click on a `[slug]` reference is
 * followed; any other click on it does nothing.  A Stacks link (`stacksLinks`)
 * shows its statement instead, in a card that stays until the reader moves on
 * (`showStacksCard`).  A page that follows one
 * itself (the document, to an entry on the page on screen) has prevented the
 * click before it gets here.  While either key is down `<html>` carries
 * `quiet-follow`, so that the pointer over a quiet link shows that it can be
 * followed (style.css).
 */
export function watchQuietLinks(root = typeof document !== 'undefined' && document) {
  if (!root) return;
  root.addEventListener('click', (ev) => {
    const a = ev.target && ev.target.closest && ev.target.closest('a.quietlink');
    if (!a || ev.defaultPrevented) return;
    ev.preventDefault();
    if (ev.button || ev.shiftKey || ev.altKey || !(ev.ctrlKey || ev.metaKey)) return;
    const tag = a.getAttribute('data-stacks');
    if (tag) {
      showStacksCard(a, tag);
      return;
    }
    const href = a.getAttribute('data-href');
    if (href) location.hash = href;
  });
  const html = document.documentElement;
  const follow = (ev) => html.classList.toggle('quiet-follow', !!(ev.ctrlKey || ev.metaKey));
  root.addEventListener('keydown', follow);
  root.addEventListener('keyup', follow);
  // A key pressed while another window had the focus is known on the way in.
  root.addEventListener('pointerover', follow);
  window.addEventListener('blur', () => html.classList.remove('quiet-follow'));
}

/** Say on the top bar's icon what a click on it does, when it replays the intro. */
function brandTitle(project) {
  const brand = typeof document !== 'undefined' && document.querySelector('.brand');
  if (!brand) return;
  const title = introOf(project) ? 'Play the introduction again' : '';
  for (const icon of brand.querySelectorAll('.brand-mark, .brand-logo')) {
    if (title) icon.setAttribute('title', title);
    else icon.removeAttribute('title');
  }
}

// ---------------------------------------------------------------------------
// chrome: title, tabs, banner
// ---------------------------------------------------------------------------

/**
 * Keep `--topbar-h` at the top bar's height.  Its rows wrap (style.css), so
 * the height changes with the title, the width of the window and the size of
 * the text, Ctrl + included; what sits under the bar (a sticky sidebar, the
 * place a link scrolls an entry to) reads it from there.
 */
function watchTopbar() {
  const bar = typeof document !== 'undefined' && document.querySelector('.topbar');
  if (!bar) return;
  const root = document.documentElement;
  const set = () => {
    const h = bar.offsetHeight;
    if (h > 0) root.style.setProperty('--topbar-h', h + 'px');
  };
  set();
  if (typeof ResizeObserver === 'function') new ResizeObserver(set).observe(bar);
  else if (typeof window.addEventListener === 'function') window.addEventListener('resize', set);
}

/**
 * The project's logo left of the title (`project.logo`) in place of the
 * website's own mark.  With `logoInk` it is a mask filled with the title's
 * colour, so a one-colour logo follows the style and dark mode; otherwise the
 * picture as it is.  The address is resolved as the intro's pictures are.
 */
function brandLogo(project) {
  const brand = document.querySelector('.brand');
  const holder = brand && brand.querySelector('.brand-logo');
  if (!holder) return;
  const logo = project && typeof project.logo === 'string' ? project.logo : '';
  const href = logo ? resolveUrl(logo, snapshotBase(app)) : '';
  const ink = !!(project && project.logoInk);
  if (holder.dataset.href === href && holder.classList.contains('ink') === ink) return;
  holder.dataset.href = href;
  clear(holder);
  holder.hidden = !href;
  brand.classList.toggle('has-logo', !!href);
  holder.classList.toggle('ink', !!href && ink);
  holder.style.removeProperty('--brand-logo');
  if (!href) return;
  if (ink) holder.style.setProperty('--brand-logo', `url(${JSON.stringify(href)})`);
  else holder.appendChild(el('img', { src: href, alt: '', decoding: 'async' }));
}

/**
 * The browser tab's icon: the project's logo (`project.logo`), as it is, when
 * it has one; otherwise whatever the browser shows for a site without one.
 */
export function pageIcon(project) {
  const head = typeof document !== 'undefined' && document.head;
  if (!head) return;
  const logo = project && typeof project.logo === 'string' ? project.logo : '';
  const href = logo ? resolveUrl(logo, snapshotBase(app)) : '';
  let link = head.querySelector('link[data-logo-icon]');
  if (!href) {
    if (link) link.parentNode.removeChild(link);
    return;
  }
  if (!link) {
    link = el('link', { rel: 'icon', 'data-logo-icon': '' });
    head.appendChild(link);
  }
  if (link.getAttribute('href') !== href) link.setAttribute('href', href);
  if (/\.svg(?:[?#]|$)/i.test(logo)) link.setAttribute('type', 'image/svg+xml');
  else link.removeAttribute('type');
}

function updateChrome() {
  const title = (app.model && (app.model.project.title || app.model.project.name)) || 'Blueprint';
  document.getElementById('project-title').textContent = title;
  document.title = title;
  brandLogo(app.model && app.model.project);
  pageIcon(app.model && app.model.project);
  brandTitle(app.model && app.model.project);

  const aside = document.getElementById('topbar-aside');
  clear(aside);
  aside.appendChild(progressToggle());
  if (app.model && app.showProgress) {
    const { counts, total } = model.statusCounts(app.model);
    const pct = total ? Math.round((100 * counts.proved) / total) : 0;
    aside.appendChild(
      el('a.row', { href: '#/progress', title: `${counts.proved} of ${total} countable objects proved` },
        el('span.bar', { style: { width: '70px' } }, el('span', { style: { width: pct + '%' } })),
        el('span.small', `${pct}%`)));
  }

  const banner = document.getElementById('banner');
  clear(banner);
  if (app.viewingSha) {
    const e = app.viewingEntry || {};
    banner.hidden = false;
    banner.className = 'banner warn';
    append(banner, [
      el('strong', 'Viewing snapshot ' + String(app.viewingSha).slice(0, 10)),
      el('span.small.muted', e.date ? '· ' + e.date : ''),
      el('button', { onclick: () => app.showSnapshot(null) }, 'Back to current'),
    ]);
  } else {
    banner.hidden = true;
  }
}

// ---------------------------------------------------------------------------
// the search box in the top bar
// ---------------------------------------------------------------------------

// The Stacks project's quick search: a box in the top bar, "keywords or an
// id", whose Enter asks the search page (search.js), or goes straight to the
// object when what is in it is an id, as a Stacks tag does.  While the search
// page is on screen the two boxes say the same, whichever is typed in.

const gsearch = { form: null, input: null };

function setupGlobalSearch() {
  const form = document.getElementById('gsearch');
  const input = document.getElementById('gsearch-input');
  if (!form || !input) return;
  Object.assign(gsearch, { form, input });

  form.addEventListener('submit', (ev) => {
    ev.preventDefault();
    quickSearch(input.value);
  });
  input.addEventListener('input', () => {
    const page = document.getElementById('search-query');
    if (page) page.value = input.value;
  });
  input.addEventListener('keydown', (ev) => {
    if (ev.key !== 'Escape') return;
    ev.preventDefault();
    input.blur();
  });

  // `/` from anywhere that is not itself taking text.  The graph has no such
  // box in the top bar (style.css): there it is the graph's own search.
  document.addEventListener('keydown', (ev) => {
    if (ev.key !== '/' || ev.ctrlKey || ev.metaKey || ev.altKey || ev.defaultPrevented) return;
    if (takesText(ev.target)) return;
    const box = (app.route && document.documentElement.getAttribute('data-view') === 'graph'
      && document.querySelector('.toolbar .tb-search input')) || input;
    ev.preventDefault();
    box.focus();
    if (typeof box.select === 'function') box.select();
  });
}

// A focused checkbox or slider does not take a `/` (the graph's filters keep
// the focus after a click), so only the kinds of input that do are excluded.
const NON_TEXT_INPUTS = new Set(['checkbox', 'radio', 'range', 'button', 'submit', 'reset', 'color', 'file']);

function takesText(node) {
  if (!node || node.nodeType !== 1) return false;
  if (node.tagName === 'INPUT') return !NON_TEXT_INPUTS.has(String(node.type || 'text').toLowerCase());
  return node.tagName === 'TEXTAREA' || node.tagName === 'SELECT' || !!node.isContentEditable;
}

// ---------------------------------------------------------------------------
// edit mode
// ---------------------------------------------------------------------------

// Edit mode (edit.js, docs/graph-edit.md) is opt-in: its module, its sheet
// and its log are loaded only when the reader asks for it — *Edit graph*
// behind the graph's Filters, or `?edit=1` in the page's URL; no bare key
// does it — and while it is off nothing on the page differs from a site
// without it.  Within a tab it stays on across reloads
// (`sessionStorage`) until the reader leaves it.
const EDIT_SESSION_KEY = 'blueprint.editing';
let editModule = null;

async function setEditing(on, { draw = true } = {}) {
  on = !!on;
  if (on === !!app.editor) return;
  if (on) {
    if (!app.model) return;
    if (app.viewingSha) { refuseEditing(); return; } // only the current snapshot is edited
    if (!editModule) editModule = import('./edit.js');
    let mod;
    try {
      mod = await editModule;
    } catch (e) {
      editModule = null;
      console.error(e);
      return;
    }
    if (app.editor) return;
    app.editor = mod.enter(app);
  } else {
    app.editor.exit();
    app.editor = null;
  }
  try {
    if (on) sessionStorage.setItem(EDIT_SESSION_KEY, 'on');
    else sessionStorage.removeItem(EDIT_SESSION_KEY);
  } catch (e) { /* storage refused: it lasts as long as the page */ }
  if (draw) render();
}

function wantsEditing() {
  if (new URLSearchParams(location.search).get('edit') === '1') return true;
  try { return sessionStorage.getItem(EDIT_SESSION_KEY) === 'on'; } catch (e) { return false; }
}

/** Say, in the past snapshot's banner, why edit mode did not open. */
function refuseEditing() {
  const banner = document.getElementById('banner');
  if (!banner) return;
  const old = banner.querySelector('.edit-refused');
  if (old) old.remove();
  banner.appendChild(el('span.small.edit-refused',
    'Edit mode works on the current blueprint only: go back to current to edit.'));
}

/**
 * Search for `text` from the top bar: an object's id opens its page, anything
 * else the search page.  On the search page its choices (all objects or
 * statements, results per page) stay as they are.  Exported for tests.
 */
export function quickSearch(text) {
  const q = String(text || '').trim();
  if (gsearch.input) gsearch.input.blur();
  if (q && app.model && app.model.byId.has(q)) {
    location.hash = objectHref(q);
    return;
  }
  const params = new URLSearchParams();
  if (q) params.set('query', q);
  if (app.route && app.route.view === 'search') {
    for (const k of ['radius', 'perpage']) if (app.route.params.has(k)) params.set(k, app.route.params.get(k));
  }
  app.go('search', null, params);
}

/** What the top bar's box says: the search page's query there, nothing elsewhere. */
function setQuickSearch(text) {
  if (gsearch.input && gsearch.input.value !== text) gsearch.input.value = text;
}

function updateTabs(view) {
  for (const a of document.querySelectorAll('#tabs a')) {
    a.classList.toggle('active', a.dataset.view === view || (view === 'object' && a.dataset.view === 'document'));
  }
}

// ---------------------------------------------------------------------------
// render
// ---------------------------------------------------------------------------

const root = document.getElementById('app');

// The page the reader was last on, so that moving to a *different* one starts
// at the top.  Without this, leaving a document scrolled 30,000px down and
// clicking "Progress" landed a third of the way down the progress page, which
// is neither where the reader asked to be nor anywhere obvious.  Changes that
// only rewrite the query of the page you are already on — the graph's
// selection, the progress listing's filters, `?focus=` — leave the scroll position alone, and
// a page that scrolls somewhere itself still wins, because it does so from
// `render` below and in the frame after it.
let lastPageKey = null;

function render() {
  app.route = parseHash();
  // Off the search page the top bar's box is empty again, as a page of the
  // Stacks project's is, unless the reader is typing in it.
  if (app.route.view !== 'search' && gsearch.input && document.activeElement !== gsearch.input) setQuickSearch('');
  closePreviews(); // back, forward, a link: the cards are about the page left behind
  closeExport(); // and the export dialog, which is about the page
  updateTabs(app.route.view);
  const pageKey = app.route.view + ' ' + (app.route.id || '');
  if (pageKey !== lastPageKey) {
    lastPageKey = pageKey;
    if (typeof window.scrollTo === 'function') window.scrollTo(0, 0);
  }
  const view = PAGES[app.route.view] ? app.route.view : 'graph';
  // What the top bar shows depends on the page: the graph has its toolbar
  // where the others have the search and Export PDF (style.css).
  document.documentElement.setAttribute('data-view', view);
  const token = ++renderToken;
  // Nothing is fetched in the background while a page is being opened; it
  // goes on once that page is drawn (the graph: laid out), when idle.
  pausePrefetch();
  const drawn = (result) => {
    Promise.resolve(result).catch(() => {}).then(() => {
      if (token === renderToken) resumePrefetch();
    });
  };
  // A page already loaded is drawn at once, as every page was before they
  // were loaded on demand: a page that patches its own DOM after a route
  // change expects it drawn when `render` returns.
  const loaded = loadedPages.get(view);
  if (loaded) {
    drawn(drawPage(() => loaded.render(root, app)));
    app.rendered = Promise.resolve();
    return app.rendered;
  }
  app.rendered = loadPage(view).then(
    (page) => {
      // A later route won while this page's module was on its way.
      if (token === renderToken) drawn(drawPage(() => page.render(root, app)));
    },
    (e) => {
      if (token === renderToken) drawn(drawPage(() => { throw e; }));
    });
  return app.rendered;
}

// Counts the calls to `render`, so only the latest draws once its page is in.
let renderToken = 0;

/** Draw a page; what its `render` returns (a Promise of "drawn", or nothing) is passed on. */
function drawPage(draw) {
  try {
    return draw();
  } catch (e) {
    console.error(e);
    clear(root);
    root.appendChild(
      el('div.error-box',
        el('h1', 'Something went wrong rendering this page'),
        el('div.detail', String((e && e.stack) || e)),
        el('button', { onclick: () => location.reload() }, 'Reload')));
  }
}

function showLoadError(err, url) {
  clear(root);
  const sampleHref = new URL(location.pathname, location.href).href + '?data=' + encodeURIComponent(SAMPLE_DATA);
  root.appendChild(
    el('div.error-box',
      el('h1', 'No blueprint data'),
      el('p', 'The site could not load a snapshot from:'),
      el('div.detail', url),
      el('div.detail', String(err && err.message ? err.message : err)),
      el('p',
        'Serve a ', el('code', 'blueprint.json'),
        ' next to ', el('code', 'index.html'),
        ' (for instance with ', el('code', 'lake exe blueprint build -o web/blueprint.json'),
        '), or point the page at one with ', el('code', '?data=<url>'), '.'),
      el('p', el('a', { href: sampleHref }, 'Load the bundled sample blueprint instead →'))));
  document.getElementById('banner').hidden = true;
}

/**
 * index.html loads app.js `async`, so it may run before the deferred CDN
 * scripts (KaTeX, marked) have; DOMContentLoaded waits for those.
 */
function scriptsReady() {
  if (typeof document === 'undefined' || document.readyState !== 'loading') return Promise.resolve();
  return new Promise((resolve) => document.addEventListener('DOMContentLoaded', resolve, { once: true }));
}

async function boot() {
  watchTopbar();
  watchBrand();
  watchAnchors();
  watchQuietLinks();
  applyShowProgress(currentShowProgress());
  const url = dataUrlFromQuery();
  app.dataUrlOriginal = url;
  // The page on screen starts loading now, beside the snapshot; it is drawn
  // once both are in.  A failure here is `render`'s to report.
  const route = parseHash();
  loadPage(route.view).catch(() => {});
  // The intro, when the site carries it on its own (intro.json, which
  // index.html asked for), starts now and plays while the snapshot is still
  // on its way; otherwise it waits for the snapshot below.
  let intro = null;
  const early = earlyIntro().then(async (project) => {
    if (!project) return;
    // Markdown wants marked; a title in HTML, an animated SVG, plays without.
    if (!/^\s*</.test(project.intro.body)) await proseReady();
    if (!app.model && wantsIntro(project, parseHash(), location.search)) {
      intro = showIntro(app, { project });
    }
  });
  // The snapshot is asked for once the intro has started, or is known to be
  // none (index.html, `blueprintSnapshotGo`).
  early.finally(() => { if (window.blueprintSnapshotGo) window.blueprintSnapshotGo(); });
  // Reading the snapshot waits for a moving title to have played (`held` in
  // intro.js); downloading it does not.
  const titlePlayed = early.then(() => (intro && intro.held ? intro.held() : null)).catch(() => null);
  try {
    await loadInto(url, { before: titlePlayed });
  } catch (err) {
    await early;
    if (intro) intro.leave();
    introDecided();
    await scriptsReady();
    showLoadError(err, new URL(url, location.href).href);
    return;
  }
  await early;
  if (intro) intro.loaded();
  await scriptsReady();
  // The project's intro, over the page while the graph is laid out under it.
  if (!intro && wantsIntro(app.model.project, parseHash(), location.search)) showIntro(app);
  introDecided();
  // The history index matters only to the progress page's time slider, so the
  // first page does not wait for it; the progress page is drawn again when it
  // arrives, if that is where the reader is.
  loadHistory().then(() => {
    if (app.history && app.route && app.route.view === 'progress' && !app.viewingSha) render();
  });
  loadBlog();
  setupGlobalSearch();
  setupPreviews(app);
  setupExport(app);
  setupPrefetch(prefetchTasks());
  // A site with `[site] visits` counts this visit (comments.js).
  import('./comments.js').then((c) => c.countVisit()).catch(() => {});
  window.addEventListener('hashchange', () => {
    if (suppressRoute > 0) {
      suppressRoute -= 1;
      app.route = parseHash();
      return;
    }
    render();
  });
  render();
  if (wantsEditing()) setEditing(true);
}

/**
 * What the reader may open next, for prefetch.js to fetch while they read,
 * most likely first: the other pages' modules, ELK for the graph (the one
 * large download, which a page change aborts) and its worker, warmed up, and
 * the PDF export's code.
 * A page already opened, or ELK already here, is skipped.
 */
function lowMemory() {
  const gb = typeof navigator !== 'undefined' && navigator.deviceMemory;
  return typeof gb === 'number' && gb < 4;
}

function prefetchTasks() {
  const page = (view) => ({
    name: view,
    needed: () => !pageModules.has(view),
    run: () => prefetchModule(`./${view}.js`),
  });
  return [
    page('graph'), page('document'), page('contents'), page('object'),
    {
      name: 'elk',
      big: true,
      needed: () => !loadedPages.has('graph') || loadedPages.get('graph').elkNeeded(),
      run: async (signal) => (await import('./graph.js')).prefetchElk(signal),
    },
    {
      // Its worker, started and warmed up, on a thread of its own; not on a
      // device short of memory, where it would sit idle in what little there is.
      name: 'elk-worker',
      needed: () => !loadedPages.has('graph') && !lowMemory(),
      run: async () => (await import('./graph.js')).warmElk(),
    },
    page('search'), page('progress'),
    { ...page('blog'), needed: () => !!app.blogData && !pageModules.has('blog') },
    { name: 'export', needed: () => true, run: () => prefetchModule('./export/latex.js') },
  ];
}

boot();

export default app;
