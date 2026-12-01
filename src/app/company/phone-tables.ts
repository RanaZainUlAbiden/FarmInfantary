/**
 * On a phone each table row is shown as a card of "Heading: value" lines (see
 * company.scss). CSS cannot read the heading row, so its text is copied onto
 * each cell. Only attributes and a class are added.
 */
export function labelTables(root: ParentNode): void {
  root.querySelectorAll('table').forEach(table => {
    const [head, ...rows] = Array.from(table.rows);
    if (!head || !head.cells.length || head.cells[0].tagName !== 'TH') return;
    const labels = Array.from(head.cells, cell => (cell.textContent ?? '').trim());
    for (const row of rows) {
      Array.from(row.cells).forEach((cell, i) => {
        const label = cell.colSpan === 1 ? labels[i] ?? '' : '';
        if (cell.getAttribute('data-label') !== label) cell.setAttribute('data-label', label);
      });
    }
    table.classList.add('co-cards');
  });
}

export function watchTables(root: HTMLElement): () => void {
  let queued = false;
  const schedule = () => {
    if (queued) return;
    queued = true;
    // A timer, not an animation frame: frames pause while the tab is hidden.
    setTimeout(() => { queued = false; labelTables(root); });
  };
  const observer = new MutationObserver(schedule);
  observer.observe(root, { childList: true, subtree: true, characterData: true });
  schedule();
  return () => observer.disconnect();
}
