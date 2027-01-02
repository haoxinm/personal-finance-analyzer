import * as React from "react";

import { ApiError } from "@/api/client";
import { Button } from "@/components/ui/button";
import { useAccounts } from "@/screens/dashboard/hooks";

import { useIssuers, useUploadTransactionCsv, type CsvAmountDirection } from "./api";

const selectClass = "h-9 max-w-full rounded-md border border-input bg-transparent px-3 text-sm text-foreground";

export interface CsvImportItem {
  id: number;
  fileName: string;
  file: File | null;
  userId: number;
  ownerName: string;
}

export function CsvImportPanel({ item, hidden, onImported, onDismiss }: {
  item: CsvImportItem;
  hidden: boolean;
  onImported: () => void;
  onDismiss: () => void;
}) {
  const accounts = useAccounts();
  const issuers = useIssuers();
  const upload = useUploadTransactionCsv();
  const fileNameId = React.useId();
  const accountHintId = React.useId();
  const directionHintId = React.useId();
  const [accountId, setAccountId] = React.useState("");
  const [amountDirection, setAmountDirection] = React.useState<CsvAmountDirection | "">("");

  const ownerAccounts = accounts.data?.filter((account) => account.user_id === item.userId) ?? [];
  const selectedAccount = ownerAccounts.find((account) => String(account.id) === accountId);
  const selectedAccountUnavailable = accountId !== "" && selectedAccount === undefined;
  const addAccountHint = accounts.isSuccess && ownerAccounts.length === 0;
  const result = upload.data;

  function submit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (item.file === null || upload.isPending || selectedAccountUnavailable) return;
    upload.mutate({
      file: item.file,
      userId: item.userId,
      accountId: selectedAccount?.id,
      amountDirection: amountDirection || undefined,
    }, { onSuccess: onImported });
  }

  return (
    <section
      aria-labelledby={fileNameId}
      hidden={hidden}
      className={`${hidden ? "hidden" : "flex"} min-w-0 flex-col gap-3 rounded-md border border-border px-4 py-3`}
    >
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0">
          <h2 id={fileNameId} className="break-words text-sm font-medium">{item.fileName}</h2>
          <p className="text-sm text-muted-foreground">Importing for {item.ownerName}</p>
        </div>
        <Button type="button" variant="ghost" size="sm" onClick={onDismiss} disabled={upload.isPending}>Dismiss</Button>
      </div>
      {result ? (
        <p role="status" className="text-sm text-muted-foreground">
          {result.duplicate ? "This CSV was already imported. " : "CSV imported. "}
          {result.inserted} added · {result.skipped_duplicates} already present
        </p>
      ) : (
        <form className="flex flex-col gap-3" onSubmit={submit}>
          <fieldset disabled={upload.isPending} className="flex min-w-0 flex-wrap items-start gap-3">
            <label className="flex min-w-0 max-w-full flex-col gap-1 text-sm">
              Account
              <select
                className={selectClass}
                aria-describedby={accountHintId}
                disabled={accounts.isPending || accounts.isError}
                value={accountId}
                onChange={(event) => setAccountId(event.target.value)}
              >
                <option value="">Automatic (Discover only)</option>
                {selectedAccountUnavailable ? <option value={accountId} disabled>Previously selected account</option> : null}
                {ownerAccounts.map((account) => {
                  const issuer = issuers.data?.find((item) => item.id === account.issuer_id);
                  return (
                    <option key={account.id} value={account.id}>
                      {issuer?.name ? `${issuer.name} ` : ""}{account.account_type} #{account.id} ({account.currency})
                    </option>
                  );
                })}
              </select>
            </label>
            <label className="flex min-w-0 max-w-full flex-col gap-1 text-sm">
              Amount direction
              <select
                className={selectClass}
                aria-describedby={directionHintId}
                value={amountDirection}
                onChange={(event) => setAmountDirection(event.target.value as CsvAmountDirection | "")}
              >
                <option value="">Automatic</option>
                <option value="positive_spending">Positive amounts are spending</option>
                <option value="positive_income">Positive amounts are income</option>
              </select>
            </label>
          </fieldset>
          <p id={accountHintId} className="text-sm text-muted-foreground">
            Choose an existing account for exports other than Discover.
            {addAccountHint ? " Add an account in Settings to import other formats." : ""}
            {selectedAccountUnavailable ? " The selected account is unavailable. Choose another account or Automatic." : ""}
          </p>
          <p id={directionHintId} className="text-sm text-muted-foreground">
            Use Automatic for Discover exports or separate debit and credit columns. For other exports with a single amount column, choose what positive amounts mean.
          </p>
          {accounts.isError ? (
            <p className="flex items-center gap-2 text-sm text-muted-foreground">
              Could not load accounts.
              <Button type="button" variant="outline" size="sm" onClick={() => void accounts.refetch()}>Retry</Button>
            </p>
          ) : null}
          <div>
            <Button type="submit" disabled={item.file === null || upload.isPending || selectedAccountUnavailable}>
              {upload.isPending ? "Importing CSV…" : "Import CSV"}
            </Button>
          </div>
          {upload.isError ? (
            <p role="alert" className="text-sm text-destructive">
              {upload.error instanceof ApiError && typeof upload.error.detail === "string"
                ? upload.error.detail
                : "Could not import the CSV. Try uploading it again."}
            </p>
          ) : null}
        </form>
      )}
    </section>
  );
}
