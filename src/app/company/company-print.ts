/**
 * Bills, vouchers and statements on paper. The page is built with DOM text nodes
 * only, so nothing typed by a user can turn into markup.
 */
export interface PrintDoc {
  business: string;
  title: string;
  /** Label and value pairs above the table. */
  facts: [string, string][];
  columns?: string[];
  rows?: string[][];
  totals?: [string, string][];
  footer?: string;
}

function el(tag: string, text = '', className = '') {
  const node = document.createElement(tag);
  if (text) node.textContent = text;
  if (className) node.className = className;
  return node;
}

export function buildPrintPage(doc: PrintDoc): HTMLElement {
  const root = el('div', '', 'co-print-root');
  root.append(el('h1', doc.business), el('h2', doc.title));
  const pairs = (list: [string, string][], className: string) => {
    const box = el('table', '', className);
    for (const [label, value] of list) {
      const row = el('tr'); row.append(el('th', label), el('td', value)); box.append(row);
    }
    return box;
  };
  root.append(pairs(doc.facts.filter(f => f[1]), 'co-print-facts'));
  if (doc.columns && doc.rows) {
    const table = el('table', '', 'co-print-lines'), head = el('tr');
    for (const column of doc.columns) head.append(el('th', column));
    table.append(head);
    for (const cells of doc.rows) {
      const row = el('tr');
      for (const cell of cells) row.append(el('td', cell));
      table.append(row);
    }
    root.append(table);
  }
  if (doc.totals) root.append(pairs(doc.totals, 'co-print-totals'));
  if (doc.footer) root.append(el('p', doc.footer));
  root.append(el('p', 'Signature: ______________________', 'co-print-sign'));
  return root;
}

export function printDocument(doc: PrintDoc) {
  document.querySelectorAll('.co-print-root').forEach(n => n.remove());
  const page = buildPrintPage(doc);
  document.body.append(page);
  document.body.classList.add('co-printing');
  const done = () => {
    document.body.classList.remove('co-printing');
    page.remove();
    window.removeEventListener('afterprint', done);
  };
  window.addEventListener('afterprint', done);
  window.print();
}
