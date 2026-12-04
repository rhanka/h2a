import { DEFAULT_PANEL_SIDE, type PanelSide } from "../config.js";

export type { PanelSide };

export const PANEL_MIN_CHILD_COLS = 40;
export const PANEL_MIN_ROWS = 10;
export const PANEL_STRIP_COLS = 1;

/**
 * Inputs to the single panel/child geometry calculator (`ARCH.md §3 L4`).
 *
 * Outer columns are 1-based (`1..W`).
 *   left:  panel = [1, R],         child = [R + 1, W],   childX = outerX - R
 *   right: child = [1, W - R],     panel = [W - R + 1, W], childX = outerX
 *   panel disabled or too short: R = 0. Collapsed strip: R = 1 when supported.
 *   Active status bar owns bottom row across all W columns.
 */
export type PanelGeometryInput = Readonly<{
  totalCols: number;
  totalRows?: number | undefined;
  panelWidth: number;
  side?: PanelSide | undefined;
  enabled?: boolean | undefined;
  open: boolean;
  statusBarActive?: boolean | undefined;
  collapsedStripSupported?: boolean | undefined;
}>;

export type PanelGeometry = Readonly<{
  totalCols: number;
  totalRows: number;
  side: PanelSide;
  enabled: boolean;
  /** True when the panel can reserve columns (enabled, W > 0, and H >= 10 when known). */
  panelActive: boolean;
  /** True when the panel is open at full width (not collapsed, narrow, or disabled). */
  panelOpen: boolean;
  /** Effective reserved columns R (0 when disabled/too short, 1 for strip, or open width). */
  reservedCols: number;
  /** Child terminal columns (W - R). */
  childCols: number;
  /** Rows usable by the child and panel (H - 1 when status bar is active, else H). */
  childRows: number;
  panelRows: number;
  statusBarActive: boolean;
  /** 1-based bottom status bar row when active, else undefined. */
  statusBarRow: number | undefined;
  /** 1-based inclusive panel column range (0..0 when reservedCols === 0). */
  panelStartCol: number;
  panelEndCol: number;
  /** 1-based inclusive child column range (0..0 when childCols === 0). */
  childStartCol: number;
  childEndCol: number;
  /** 0-based horizontal offset of child column 1 (`R` on left, `0` on right). */
  childColOffset: number;
}>;

/**
 * Single geometry function shared by station and native attach (`ARCH.md §3 L4`).
 * Supplies renderer placement, PTY size, cursor restoration/reports, mouse
 * routing/encoding, tab/footer hit spans, resize, and collapsed strip.
 */
export function computePanelGeometry(input: PanelGeometryInput): PanelGeometry {
  const totalCols = Math.max(0, Math.trunc(input.totalCols || 0));
  const hasExplicitRows = input.totalRows !== undefined;
  const totalRows = hasExplicitRows ? Math.max(0, Math.trunc(input.totalRows!)) : 0;
  const side: PanelSide = input.side === "right" ? "right" : DEFAULT_PANEL_SIDE;
  const enabled = input.enabled !== false;
  const statusBarActive = input.statusBarActive === true;
  const collapsedStripSupported = input.collapsedStripSupported !== false;
  const desiredWidth = Math.max(0, Math.trunc(input.panelWidth || 0));

  const tooShort = hasExplicitRows && totalRows < PANEL_MIN_ROWS;
  const panelActive = enabled && totalCols > 0 && !tooShort;

  let reservedCols = 0;
  let panelOpen = false;
  if (panelActive) {
    if (input.open && desiredWidth > 0 && totalCols - desiredWidth >= PANEL_MIN_CHILD_COLS) {
      reservedCols = desiredWidth;
      panelOpen = true;
    } else if (collapsedStripSupported && totalCols > PANEL_STRIP_COLS) {
      reservedCols = PANEL_STRIP_COLS;
      panelOpen = false;
    }
  }

  const childCols = Math.max(0, totalCols - reservedCols);
  const effectiveRows = hasExplicitRows
    ? statusBarActive
      ? Math.max(0, totalRows - 1)
      : totalRows
    : 0;
  const statusBarRow = statusBarActive && totalRows > 0 ? totalRows : undefined;

  let panelStartCol = 0;
  let panelEndCol = 0;
  let childStartCol = childCols > 0 ? 1 : 0;
  let childEndCol = childCols;
  let childColOffset = 0;

  if (reservedCols > 0) {
    if (side === "left") {
      panelStartCol = 1;
      panelEndCol = reservedCols;
      childStartCol = childCols > 0 ? reservedCols + 1 : 0;
      childEndCol = childCols > 0 ? totalCols : 0;
      childColOffset = reservedCols;
    } else {
      childStartCol = childCols > 0 ? 1 : 0;
      childEndCol = childCols;
      panelStartCol = childCols + 1;
      panelEndCol = totalCols;
      childColOffset = 0;
    }
  }

  return {
    totalCols,
    totalRows,
    side,
    enabled,
    panelActive,
    panelOpen,
    reservedCols,
    childCols,
    childRows: effectiveRows,
    panelRows: effectiveRows,
    statusBarActive,
    statusBarRow,
    panelStartCol,
    panelEndCol,
    childStartCol,
    childEndCol,
    childColOffset,
  };
}

/** True when 1-based `outerX` falls inside the panel's column range. */
export function isOuterColInPanel(geom: PanelGeometry, outerX: number): boolean {
  return geom.reservedCols > 0 && outerX >= geom.panelStartCol && outerX <= geom.panelEndCol;
}

/** True when 1-based `outerX` falls inside the child's column range. */
export function isOuterColInChild(geom: PanelGeometry, outerX: number): boolean {
  return geom.childCols > 0 && outerX >= geom.childStartCol && outerX <= geom.childEndCol;
}

/** Convert 1-based outer column in the child rectangle to 1-based child column. */
export function outerColToChildCol(geom: PanelGeometry, outerX: number): number {
  const translated = outerX - geom.childColOffset;
  if (geom.childCols <= 0) return Math.max(1, translated);
  return Math.max(1, Math.min(geom.childCols, translated));
}

/** Convert 1-based child column to 1-based outer terminal column. */
export function childColToOuterCol(geom: PanelGeometry, childX: number): number {
  const clamped =
    geom.childCols > 0 ? Math.max(1, Math.min(geom.childCols, Math.trunc(childX))) : Math.max(1, Math.trunc(childX));
  return geom.childColOffset + clamped;
}

/**
 * Translate an outer-terminal Cursor Position Report (`ESC[row;colR` or
 * `ESC[?row;colR`) into child-local 1-based coordinates.
 */
export function translateCursorReportForChild(
  geom: PanelGeometry,
  row: number,
  outerCol: number,
): { readonly row: number; readonly col: number } {
  const safeRow = geom.childRows > 0 ? Math.max(1, Math.min(geom.childRows, row)) : Math.max(1, row);
  const safeCol = outerColToChildCol(geom, outerCol);
  return { row: safeRow, col: safeCol };
}

/**
 * Compute the 1-based column span handed back to the child when the panel
 * narrows, collapses, or deactivates (e.g. terminal shrunk below 10 rows).
 */
export function freedPanelColumnSpan(
  before: PanelGeometry,
  after: PanelGeometry,
): { readonly startCol: number; readonly width: number } | undefined {
  if (before.reservedCols <= 0) return undefined;
  const maxCol = after.totalCols > 0 ? after.totalCols : before.totalCols;
  if (maxCol <= 0) return undefined;
  if (after.reservedCols <= 0 || before.side !== after.side) {
    const startCol = Math.min(before.panelStartCol, maxCol);
    const endCol = Math.min(before.panelEndCol, maxCol);
    return endCol >= startCol ? { startCol, width: endCol - startCol + 1 } : undefined;
  }
  if (after.reservedCols >= before.reservedCols) return undefined;
  if (before.side === "left") {
    const startCol = after.reservedCols + 1;
    const endCol = Math.min(before.reservedCols, maxCol);
    return endCol >= startCol ? { startCol, width: endCol - startCol + 1 } : undefined;
  }
  // Right side: the panel moved rightward; clear columns from old panelStartCol up to new panelStartCol - 1.
  const startCol = before.panelStartCol;
  const endCol = Math.min(after.panelStartCol - 1, maxCol);
  return endCol >= startCol ? { startCol, width: endCol - startCol + 1 } : undefined;
}
