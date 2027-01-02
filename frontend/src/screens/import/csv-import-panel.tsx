import * as React from "react";

import { ApiError } from "@/api/client";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { useAccounts } from "@/screens/dashboard/hooks";

import { useIssuers, useUploadTransactionCsv, type CsvAmountDirection } from "./api";

const selectClass = "h-9 rounded-md border border-input bg-transparent px-3 text-sm text-foreground";

export function CsvImportPanel({ userId }: { userId: number | null }) {
  return (
    <details className="rounded-md border border-border px-4 py-3">
      <summary className="cursor-pointer text-sm font-medium">Import transactions from CSV</summary>
      <CsvImportForm key={userId ?? "no-user"} userId={userId} />
    </details>
  );
}

function CsvImportForm({ userId }: { userId: number | null }) {
  const accounts = useAccounts();
  const issuers = useIssuers();
  const upload = useUploadTransactionCsv();
  const [file, setFile] = React.useState<File | null>(null);
  const [accountId, setAccountId] = React.useState("");
  const [amountDirection, setAmountDirection] = React.useState<CsvAmountDirection | "">("");
  const fileInput = React.useRef<HTMLInputElement>(null);

  const ownerAccounts = accounts.data?.filter((account) => account.user_id === userId) ?? [];
  const selectedAccount = ownerAccounts.find((account) => String(account.id) === accountId);
  const selectedAccountUnavailable = accountId !== "" && selectedAccount === undefined;
  const addAccountHint = userId !== null && accounts.isSuccess && ownerAccounts.length === 0;
  const result = upload.data;

  function submit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (userId === null || file === null || upload.isPending || selectedAccountUnavailable) return;
    upload.mutate({
      file,
      userId,
      accountId: selectedAccount?.id,
      amountDirection: amountDirection || undefined,
    }, {
      onSuccess: () => {
        setFile(null);
        if (fileInput.current) fileInput.current.value = "";
      },
    });
  }

  return (
    <>
      {userId === null ? (
        <p className="mt-3 text-sm text-muted-foreground">Choose a user above to import a CSV.</p>
      ) : null}
      <form className="mt-3 flex flex-col gap-3" onSubmit={submit}>
        <fieldset disabled={userId === null || upload.isPending} className="flex flex-wrap items-start gap-3">
          <label className="flex flex-col gap-1 text-sm">
            Transaction CSV
            <Input
              ref={fileInput}
              type="file"
              accept=".csv,text/csv"
              onChange={(event) => {
                setFile(event.target.files?.[0] ?? null);
                upload.reset();
              }}
            />
          </label>
          <label className="flex flex-col gap-1 text-sm">
            Account
            <select
              className={selectClass}
              aria-describedby="csv-account-hint"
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
          <label className="flex flex-col gap-1 text-sm">
            Amount direction
            <select
              className={selectClass}
              aria-describedby="csv-direction-hint"
              value={amountDirection}
              onChange={(event) => setAmountDirection(event.target.value as CsvAmountDirection | "")}
            >
              <option value="">Automatic</option>
              <option value="positive_spending">Positive amounts are spending</option>
              <option value="positive_income">Positive amounts are income</option>
            </select>
          </label>
        </fieldset>
        <p id="csv-account-hint" className="text-sm text-muted-foreground">
          Choose an existing account for exports other than Discover.
          {addAccountHint ? " Add an account in Settings to import other formats." : ""}
          {selectedAccountUnavailable ? " The selected account is unavailable. Choose another account or Automatic." : ""}
        </p>
        <p id="csv-direction-hint" className="text-sm text-muted-foreground">
          Use Automatic for Discover exports or separate debit and credit columns. For other exports with a single amount column, choose what positive amounts mean.
        </p>
        {accounts.isError && userId !== null ? (
          <p className="flex items-center gap-2 text-sm text-muted-foreground">
            Could not load accounts.
            <Button type="button" variant="outline" size="sm" onClick={() => void accounts.refetch()}>Retry</Button>
          </p>
        ) : null}
        <div>
          <Button type="submit" disabled={userId === null || file === null || upload.isPending || selectedAccountUnavailable}>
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
        {result ? (
          <p role="status" className="text-sm text-muted-foreground">
            {result.duplicate ? "This CSV was already imported. " : "CSV imported. "}
            {result.inserted} added · {result.skipped_duplicates} already present
          </p>
        ) : null}
      </form>
    </>
  );
}
