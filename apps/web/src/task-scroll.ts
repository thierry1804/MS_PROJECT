/** Scroll offset that keeps row `index` inside a viewport of `viewport` px. */
export function scrollTopForRow(index: number, rowHeight: number, viewport: number): number {
  const rowTop = index * rowHeight;
  if (viewport <= rowHeight) return rowTop;
  return Math.max(0, rowTop - (viewport - rowHeight) / 2);
}
