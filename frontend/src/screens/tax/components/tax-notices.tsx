import * as React from "react";

// Store only an opaque UI preference. A changed message needs a fresh review.
function noticeKey(scope: string, message: string): string {
  let code = 0;
  for (let i = 0; i < message.length; i++) {
    code = (Math.imul(code, 31) + message.charCodeAt(i)) | 0;
  }
  return `pfa:tax-notice:${scope}:${code}`;
}

interface NoticeProps {
  scope: string;
  messages: readonly string[];
  heading?: string;
  bannerId?: string;
}

export function TaxNotices(props: NoticeProps) {
  return <NoticeList key={JSON.stringify([props.scope, props.messages])} {...props} />;
}

function NoticeList({ scope, messages, heading, bannerId }: NoticeProps) {
  const entries = [...new Set(messages)].map((message) => ({
    message, key: noticeKey(scope, message),
  }));
  const [hidden, setHidden] = React.useState(() => {
    try {
      return new Set(entries.filter(({ key }) => localStorage.getItem(key) === "1").map(({ key }) => key));
    } catch {
      return new Set<string>();
    }
  });
  function dismiss(key: string) {
    setHidden(new Set([...hidden, key]));
    try {
      localStorage.setItem(key, "1");
    } catch {
      // Dismissal still works until this view is closed.
    }
  }
  function restore() {
    setHidden(new Set());
    try {
      hidden.forEach((key) => localStorage.removeItem(key));
    } catch {
      // Storage is optional.
    }
  }
  const visible = entries.filter(({ key }) => !hidden.has(key));
  return (
    <>
      {visible.length > 0 && (
        <div
          role="status"
          data-testid={bannerId}
          className={bannerId ? "rounded-md border border-amber-500/40 bg-amber-500/10 p-3 text-sm" : "text-xs"}
        >
          {heading && <p className="font-medium">{heading}</p>}
          <ul className="space-y-1 text-muted-foreground">
            {visible.map(({ key, message }) => (
              <li className="flex items-start justify-between gap-3" key={key}>
                <span>{message}</span>
                <button type="button" className="shrink-0 text-xs underline underline-offset-2" onClick={() => dismiss(key)}>
                  Dismiss
                </button>
              </li>
            ))}
          </ul>
        </div>
      )}
      {hidden.size > 0 && (
        <button type="button" className="self-start text-xs text-muted-foreground underline underline-offset-2" onClick={restore}>
          Show dismissed notices ({hidden.size})
        </button>
      )}
    </>
  );
}
