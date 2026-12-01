import { Injectable, signal } from '@angular/core';
import { URDU } from '../i18n/urdu.dictionary';

export type Lang = 'en' | 'ur';

const STORAGE_KEY = 'farminfantary_lang';
const ATTRS = ['placeholder', 'title'];
const SKIP_TAGS = new Set(['SCRIPT', 'STYLE', 'TEXTAREA', 'NOSCRIPT', 'CODE']);

interface Memo { orig: string; out: string; }

/**
 * App language (English / Urdu).
 *
 * Screens are written in plain English templates, so rather than touching 60+
 * templates this service translates what is ON SCREEN: it walks the DOM, swaps text
 * nodes and placeholder/title attributes for their Urdu phrase (urdu.dictionary.ts),
 * and keeps a MutationObserver running so text Angular renders later is translated too.
 * Each node remembers its English original, so switching back restores it exactly.
 * Text with no dictionary entry (names, numbers, long sentences) is left alone.
 * Layout direction is deliberately NOT mirrored; only the words change.
 */
@Injectable({ providedIn: 'root' })
export class LanguageService {
  readonly lang = signal<Lang>('en');

  private map = new Map<string, string>();
  private textMemo = new WeakMap<Text, Memo>();
  private attrMemo = new WeakMap<Element, Record<string, Memo>>();
  private observer?: MutationObserver;
  private busy = false;

  constructor() {
    for (const [k, v] of Object.entries(URDU)) this.map.set(k.trim().toLowerCase(), v);
    let saved: string | null = null;
    try { saved = localStorage.getItem(STORAGE_KEY); } catch { /* storage may be blocked */ }
    if (saved === 'ur') this.set('ur');
  }

  toggle(): void { this.set(this.lang() === 'ur' ? 'en' : 'ur'); }

  set(lang: Lang): void {
    this.lang.set(lang);
    try { localStorage.setItem(STORAGE_KEY, lang); } catch { /* ignore */ }
    document.documentElement.lang = lang;

    if (lang === 'ur') {
      this.startObserver();
      this.run(() => this.walk(document.body, true));
    } else {
      this.observer?.disconnect();
      this.observer = undefined;
      this.run(() => this.walk(document.body, false));
    }
  }

  /** Urdu for a string, or null when there is no entry. Keeps leading/trailing symbols. */
  translate(s: string): string | null {
    const lead = (s.match(/^[^A-Za-z]*/) as RegExpMatchArray)[0];
    const rest = s.slice(lead.length);
    if (!rest) return null;
    const trail = (rest.match(/[\s*:.…→]*$/) as RegExpMatchArray)[0];
    const core = rest.slice(0, rest.length - trail.length);
    // Phrases are stored with their own full stop / ellipsis ("Loading...", "Please select a flock first.").
    const dots = trail.replace(/[^.…]/g, '');
    const full = dots ? this.lookup(core + dots) : undefined;
    if (full) return lead + full + trail.replace(/[.…]/g, '');
    const hit = this.lookup(core);
    if (hit) return lead + hit + trail;

    // "Name (kind)" in pick lists — translate the bracketed word, keep the name.
    const bracket = /^(.+) \(([^()]+)\)$/.exec(core);
    const kind = bracket && this.lookup(bracket[2]);
    if (bracket && kind) return lead + (this.translate(bracket[1]) ?? bracket[1]) + ' (' + kind + ')' + trail;

    // "Label: value" — translate the label, keep the value.
    const i = core.indexOf(':');
    if (i > 0) {
      const label = this.lookup(core.slice(0, i));
      if (label) {
        const valueRaw = core.slice(i + 1);
        const value = this.translate(valueRaw);
        return lead + label + ':' + (value ?? valueRaw) + trail;
      }
    }
    return null;
  }

  private lookup(core: string): string | undefined {
    return this.map.get(core.trim().toLowerCase());
  }

  // ── DOM plumbing ──

  private run(fn: () => void): void {
    this.busy = true;
    try { fn(); } finally {
      this.observer?.takeRecords();
      this.busy = false;
    }
  }

  private startObserver(): void {
    if (this.observer) return;
    this.observer = new MutationObserver(records => {
      if (this.busy) return;
      this.run(() => {
        for (const r of records) {
          if (r.type === 'characterData') this.text(r.target as Text, true);
          else if (r.type === 'attributes') this.attrs(r.target as Element, true);
          else r.addedNodes.forEach(n => this.walk(n, true));
        }
      });
    });
    this.observer.observe(document.body, {
      subtree: true, childList: true, characterData: true,
      attributes: true, attributeFilter: ATTRS,
    });
  }

  private walk(node: Node, toUrdu: boolean): void {
    if (node.nodeType === Node.TEXT_NODE) { this.text(node as Text, toUrdu); return; }
    if (node.nodeType !== Node.ELEMENT_NODE) return;
    const el = node as Element;
    if (SKIP_TAGS.has(el.tagName)) return;
    this.attrs(el, toUrdu);
    for (let c = el.firstChild; c; c = c.nextSibling) this.walk(c, toUrdu);
  }

  private text(n: Text, toUrdu: boolean): void {
    const memo = this.textMemo.get(n);
    if (!toUrdu) {
      if (memo && n.data === memo.out) n.data = memo.orig;
      this.textMemo.delete(n);
      return;
    }
    if (memo && n.data === memo.out) return;      // already translated, unchanged
    const out = this.translate(n.data);
    if (out === null) { this.textMemo.delete(n); return; }
    this.textMemo.set(n, { orig: n.data, out });
    n.data = out;
  }

  private attrs(el: Element, toUrdu: boolean): void {
    for (const a of ATTRS) {
      const cur = el.getAttribute(a);
      if (cur === null) continue;
      const memos = this.attrMemo.get(el) ?? {};
      const memo = memos[a];
      if (!toUrdu) {
        if (memo && cur === memo.out) el.setAttribute(a, memo.orig);
        delete memos[a];
        continue;
      }
      if (memo && cur === memo.out) continue;
      const out = this.translate(cur);
      if (out === null) { delete memos[a]; continue; }
      memos[a] = { orig: cur, out };
      this.attrMemo.set(el, memos);
      el.setAttribute(a, out);
    }
  }
}
