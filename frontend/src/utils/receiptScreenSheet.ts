// How the print window shows the sheet ON SCREEN. Nothing here reaches paper:
// the rules are inside @media screen. The receipt window and settings preview
// frame their sheet with receiptSheetCardMaxWidth (receiptItemColumns.ts).

/**
 * The strip of roll the printer leaves blank on EACH side of what it prints
 * (80 mm roll, 72 mm driver form: 4 mm). Only the printer-paper mode prints
 * narrower than the roll; anything else already carries its margins inside the
 * sheet.
 */
export function receiptPrinterBandMm({ onPrinterPaper, rollWidthMm, printWidthMm }: { onPrinterPaper: boolean; rollWidthMm: number; printWidthMm: number }): number {
  return onPrinterPaper ? Math.max(0, (rollWidthMm - printWidthMm) / 2) : 0
}

// The print window's screen rules. Margin and box-shadow only: the frame's width
// and height are read back right before print() (measured page length), so they
// must stay what they are.
export function receiptPreviewScreenCss(bandMm: number): string {
  return `@media screen {
        .receipt-stage { justify-content: flex-start; }
        .receipt-frame {
          margin: ${bandMm}mm auto;
          border-radius: 0;
          box-shadow: 0 0 0 ${bandMm}mm #ffffff, 0 16px 38px rgba(15, 23, 42, 0.12);
        }
      }
      @media screen and (max-width: 360px) {
        .receipt-shell { padding-left: 4px; padding-right: 4px; }
      }`
}
