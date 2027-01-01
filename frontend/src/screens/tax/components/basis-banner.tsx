import { TaxNotices } from "./tax-notices";
import { basisNotice, incomeBasisLabel, type TaxSummary } from "../logic";

/** Notices above the numbers: income-basis fallback/mixed, plus the backend's reconciliation
 * warnings (wage mismatch, estimate caveat, corrected forms). */
export function BasisBanner({ summary, userId }: { summary: TaxSummary; userId: number | null }) {
  const notice = basisNotice(summary.income_basis);
  const messages = notice
    ? [`Income basis: ${incomeBasisLabel(summary.income_basis)}. ${notice}`, ...summary.warnings]
    : summary.warnings;
  return (
    <TaxNotices
      bannerId="basis-banner"
      scope={`overview:${userId ?? "all"}:${summary.tax_year}`}
      messages={messages}
    />
  );
}
