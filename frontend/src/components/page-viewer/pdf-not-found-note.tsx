/** The "PDF not found" state for a statement whose kept copy was moved out of the documents folder
 * or deleted: not an error to retry, but something to put back. */
export function PdfNotFoundNote() {
  return (
    <p role="alert" className="text-sm text-destructive" data-testid="pdf-not-found">
      PDF not found. The copy of this statement is no longer in your documents folder (it was moved out or
      deleted). Put it back, or import the file again.
    </p>
  );
}
