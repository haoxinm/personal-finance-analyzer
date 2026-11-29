import * as React from "react";

import { ApiError, apiClient, throwIfError } from "@/api/client";
import { Button } from "@/components/ui/button";
import { Dialog, DialogBody, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { isPdfNotFound, useStatementPages } from "@/screens/import/api";
import { pageImageUrl } from "@/screens/import/pfa-token";

import { PageViewer } from "./page-viewer";
import { PdfNotFoundNote } from "./pdf-not-found-note";

async function fetchStatementPageText(statementId: number, pageNumber: number): Promise<string> {
  const { data, error } = await apiClient.GET("/statements/{statement_id}/pages/{page_number}/text", {
    params: { path: { statement_id: statementId, page_number: pageNumber } },
  });
  throwIfError(error);
  if (!data) throw new ApiError("The page text came back empty.", null);
  return data.text;
}

export interface StatementPageViewerProps {
  statementId: number;
  /** Page to open on. */
  initialPage?: number;
  heightClassName?: string;
  className?: string;
}

/** The readable page viewer wired to an imported statement's stored PDF (local endpoints only).
 * Says so, instead of showing broken images, when the kept copy is gone. */
export function StatementPageViewer({ statementId, initialPage = 1, heightClassName, className }: StatementPageViewerProps) {
  const pages = useStatementPages(statementId, true);
  const [page, setPage] = React.useState(initialPage);
  if (isPdfNotFound(pages.error)) return <PdfNotFoundNote />;
  if (pages.isError) {
    return (
      <p role="alert" className="text-sm text-destructive">
        The statement&rsquo;s pages could not be loaded.
      </p>
    );
  }
  const total = pages.data?.length ?? 0;
  if (pages.isPending) return <p className="text-sm text-muted-foreground">Loading the statement&rsquo;s pages…</p>;
  if (total === 0) return null;
  return (
    <PageViewer
      total={total}
      page={page}
      onPageChange={setPage}
      imageUrl={(n, width) => pageImageUrl(statementId, n, width)}
      fetchText={(n) => fetchStatementPageText(statementId, n)}
      textKey={["statement", statementId]}
      renderTextError={(error) => (isPdfNotFound(error) ? <PdfNotFoundNote /> : null)}
      heightClassName={heightClassName}
      className={className}
    />
  );
}

export interface StatementPageViewerDialogProps {
  statementId: number;
  initialPage: number;
  onClose: () => void;
}

/** A page enlarged from a thumbnail: the viewer in a wide dialog. */
export function StatementPageViewerDialog({ statementId, initialPage, onClose }: StatementPageViewerDialogProps) {
  const titleId = React.useId();
  return (
    <Dialog onClose={onClose} aria-labelledby={titleId} className="max-w-5xl">
      <DialogHeader>
        <DialogTitle id={titleId}>Statement page</DialogTitle>
      </DialogHeader>
      <DialogBody>
        <StatementPageViewer statementId={statementId} initialPage={initialPage} heightClassName="h-[60vh]" />
      </DialogBody>
      <DialogFooter>
        <Button type="button" size="sm" variant="outline" onClick={onClose}>
          Close
        </Button>
      </DialogFooter>
    </Dialog>
  );
}
