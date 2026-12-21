/**
 * What the clipper takes from a page. `clipPage` runs in the page itself
 * (`chrome.scripting.executeScript` sends its source text), so it must stay self-contained:
 * nothing from outside the function, no imports.
 *
 * - `selection`: the selected HTML (and its text), or `empty` when nothing is selected.
 * - `article`: the page's main text, found the way reader modes do it, in short: every
 *   paragraph scores its parent (and half for the grandparent) by its length and commas;
 *   navigation, sidebars, comments, ads and forms don't count, and link-heavy blocks lose; the
 *   best block is cleaned (scripts, styles, frames, forms, hidden and boilerplate parts out).
 *
 * Links and images get absolute addresses; the HTML is cut to `maxBytes` at a block boundary.
 */
export interface PageClip {
  title: string;
  url: string;
  html: string;
  text: string;
  /** Selection mode with nothing selected. */
  empty: boolean;
}

export function clipPage(mode: 'article' | 'selection', maxBytes: number): PageClip {
  const BOILERPLATE =
    /(^|[\s_-])(comment|comments|disqus|sidebar|footer|foot|nav|navbar|menu|breadcrumb|share|sharing|social|promo|sponsor|advert|ads?|banner|cookie|consent|newsletter|subscribe|related|recommend|popup|modal|masthead|header|skip|outbrain|taboola)([\s_-]|$)/i;
  const DROP =
    'script,style,noscript,iframe,frame,object,embed,form,button,input,select,textarea,nav,aside,footer,svg,canvas,template,dialog,[hidden],[aria-hidden="true"],[role="navigation"],[role="complementary"],[role="banner"],[role="contentinfo"]';
  const meta = (name: string) =>
    document
      .querySelector<HTMLMetaElement>(`meta[property="${name}"], meta[name="${name}"]`)
      ?.content?.trim() ?? '';
  const title = (meta('og:title') || document.title || '').trim().slice(0, 300);
  const url = location.href;

  /** Absolute links and images; lazy images get their real address. */
  const absolute = (root: Element) => {
    for (const a of root.querySelectorAll<HTMLAnchorElement>('a[href]')) {
      if (/^javascript:/i.test(a.getAttribute('href') ?? '')) a.removeAttribute('href');
      else a.setAttribute('href', a.href);
    }
    for (const img of root.querySelectorAll<HTMLImageElement>('img')) {
      const lazy = img.getAttribute('data-src') || img.getAttribute('data-lazy-src');
      if (lazy) img.setAttribute('src', lazy);
      const src = img.getAttribute('src');
      if (src) img.setAttribute('src', new URL(src, document.baseURI).href);
      img.removeAttribute('srcset');
      img.removeAttribute('loading');
    }
  };

  const named = (el: Element) => `${el.id} ${el.getAttribute('class') ?? ''}`;

  const clean = (root: Element) => {
    for (const el of [...root.querySelectorAll(DROP)]) el.remove();
    const total = (root.textContent ?? '').length;
    for (const el of [...root.querySelectorAll('*')]) {
      if (!root.contains(el) || el.tagName === 'ARTICLE' || el.tagName === 'MAIN') continue;
      // Boilerplate by name, unless it holds much of the text (some sites name everything).
      if (BOILERPLATE.test(named(el)) && (el.textContent ?? '').length < 0.3 * total) el.remove();
    }
    for (const el of root.querySelectorAll('*')) {
      for (const attr of [...el.attributes]) {
        if (/^on|^style$|^data-/i.test(attr.name)) el.removeAttribute(attr.name);
      }
    }
    absolute(root);
    return root;
  };

  /** HTML of `root`'s children, up to `maxBytes` (whole blocks only). */
  const sized = (root: Element) => {
    let html = '';
    for (const child of [...root.childNodes]) {
      const part = child instanceof Element ? child.outerHTML : (child.textContent ?? '');
      if (html.length + part.length > maxBytes) break;
      html += part;
    }
    return html;
  };

  if (mode === 'selection') {
    const selection = getSelection();
    const text = selection?.toString().trim() ?? '';
    if (!selection || selection.isCollapsed || !text) {
      return { title, url, html: '', text: '', empty: true };
    }
    const box = document.createElement('div');
    for (let i = 0; i < selection.rangeCount; i++) {
      box.append(selection.getRangeAt(i).cloneContents());
    }
    clean(box);
    return { title, url, html: sized(box), text: text.slice(0, maxBytes), empty: false };
  }

  const hiddenAway = (el: Element) => {
    for (let e: Element | null = el; e && e !== document.body; e = e.parentElement) {
      if (e.matches('nav, aside, footer, header, form, [role="navigation"]')) return true;
      if (BOILERPLATE.test(named(e)) && e.tagName !== 'ARTICLE' && e.tagName !== 'MAIN') {
        return true;
      }
    }
    return false;
  };
  const textLength = (el: Element) => (el.textContent ?? '').replace(/\s+/g, ' ').trim().length;
  const linkDensity = (el: Element) => {
    const all = textLength(el);
    if (!all) return 1;
    let links = 0;
    for (const a of el.querySelectorAll('a')) links += textLength(a);
    return links / all;
  };

  const scores = new Map<Element, number>();
  for (const p of document.body.querySelectorAll('p, pre, blockquote, li, td')) {
    const length = textLength(p);
    if (length < 25 || hiddenAway(p)) continue;
    const score = 1 + (p.textContent ?? '').split(/[,،，]/).length + Math.min(length / 100, 3);
    const parent = p.parentElement;
    if (!parent) continue;
    scores.set(parent, (scores.get(parent) ?? 0) + score);
    const grand = parent.parentElement;
    if (grand && grand !== document.documentElement) {
      scores.set(grand, (scores.get(grand) ?? 0) + score / 2);
    }
  }
  let best: Element | null = null;
  let top = 0;
  for (const [el, score] of scores) {
    let s = score * (1 - linkDensity(el));
    if (/article|content|entry|post|story|main|body|text/i.test(named(el))) s *= 1.25;
    if (el.tagName === 'ARTICLE' || el.tagName === 'MAIN') s *= 1.25;
    if (s > top) {
      top = s;
      best = el;
    }
  }
  // A page without paragraphs: its <article> or <main>, else the body.
  const chosen = best ?? document.querySelector('article, main, [role="main"]') ?? document.body;
  const copy = chosen.cloneNode(true) as Element;
  clean(copy);
  const html = sized(copy);
  return { title, url, html, text: '', empty: false };
}
