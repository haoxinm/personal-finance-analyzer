import { IssuerPanel } from "./issuer-panel";
import { BuiltinParserUsage, SpecPanel } from "./spec-panel";
import { TemplatesPanel } from "./templates-panel";

/** Extractors tab (P3-F): layout specs (list/approve/revise/paste) plus issuer CRUD (§2f). */
export function ExtractorsTab() {
  return (
    <div className="flex flex-col gap-4">
      <SpecPanel />
      <BuiltinParserUsage />
      <TemplatesPanel />
      <IssuerPanel />
    </div>
  );
}
