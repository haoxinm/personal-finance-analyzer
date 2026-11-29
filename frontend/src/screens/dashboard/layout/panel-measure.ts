import * as React from "react";

/** What the grid gives each panel so its content can report the height it needs. */
export interface PanelMeasure {
  /** Report the panel's natural height in px (the whole card), or `null` to stop reporting. */
  report: (px: number | null) => void;
}

export const PanelMeasureContext = React.createContext<PanelMeasure | null>(null);
