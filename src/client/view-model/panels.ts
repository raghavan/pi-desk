/**
 * The panels beside the conversation (the reader, the artifacts, Dev Tools) in the order they were opened.
 * Pure: the window keeps the list and the stylesheet reads the last name off the row (`data-front`). Where the
 * row is too narrow for all of them, only that one is shown beside the conversation; the others wait behind
 * it and come back when it is closed or the window is widened.
 */
export type SidePanel = "reader" | "dock" | "context";

/**
 * The open panels, oldest first. One that stayed open keeps its place, one that closed leaves, one that
 * opened goes last. `touched` is a panel that was asked for again while open (a file link opens another
 * file in the reader): it goes last too, so what was just asked for is what is seen.
 */
export function panelOrder(previous: readonly SidePanel[], open: Readonly<Record<SidePanel, boolean>>, touched?: SidePanel): SidePanel[] {
  const kept = previous.filter((panel) => open[panel] && panel !== touched);
  const opened = (["reader", "dock", "context"] as const).filter((panel) => open[panel] && !kept.includes(panel) && panel !== touched);
  return [...kept, ...opened, ...(touched !== undefined && open[touched] ? [touched] : [])];
}

/** The panel that stays beside the conversation in a narrow row: the one opened (or asked for) last. */
export function frontPanel(order: readonly SidePanel[]): SidePanel | undefined {
  return order[order.length - 1];
}
