import * as React from "react";

import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { useToast } from "@/components/ui/use-toast";
import { ErrorState, LoadingState } from "@/components/primitives/states";
import {
  useParserTemplates,
  useResetTemplateName,
  useSetTemplateName,
  type ParserTemplate,
} from "@/api/templates";

const MAX_NAME_LENGTH = 80;

function TemplateRow({ template }: { template: ParserTemplate }) {
  const [editing, setEditing] = React.useState(false);
  const [name, setName] = React.useState(template.display_name ?? "");
  const setName_ = useSetTemplateName();
  const reset = useResetTemplateName();
  const { toast } = useToast();
  const busy = setName_.isPending || reset.isPending;

  function startEdit() {
    setName(template.display_name ?? "");
    setEditing(true);
  }

  async function save() {
    const trimmed = name.trim();
    if (trimmed.length === 0) return;
    try {
      await setName_.mutateAsync({ id: template.id, displayName: trimmed });
      setEditing(false);
    } catch (error) {
      toast({
        title: "Could not rename the template",
        description: error instanceof Error ? error.message : undefined,
        variant: "destructive",
      });
    }
  }

  async function resetName() {
    try {
      await reset.mutateAsync(template.id);
      setEditing(false);
    } catch (error) {
      toast({
        title: "Could not reset the name",
        description: error instanceof Error ? error.message : undefined,
        variant: "destructive",
      });
    }
  }

  return (
    <li className="flex flex-col gap-2 border-b border-border py-3 last:border-b-0 sm:flex-row sm:items-center sm:justify-between">
      <div className="min-w-0">
        <div className="truncate text-sm font-medium" title={template.id}>
          {template.display_name ?? template.default_label}
        </div>
        <div className="truncate text-xs text-muted-foreground">
          <code>{template.id}</code>
          {template.display_name ? ` · ${template.default_label}` : null}
        </div>
      </div>
      {editing ? (
        <form
          className="flex items-center gap-2"
          onSubmit={(event) => {
            event.preventDefault();
            void save();
          }}
        >
          <Input
            aria-label={`Display name for ${template.id}`}
            value={name}
            maxLength={MAX_NAME_LENGTH}
            placeholder={template.default_label}
            onChange={(event) => setName(event.target.value)}
            className="h-8 w-64"
          />
          <Button size="sm" type="submit" disabled={busy || name.trim().length === 0}>
            Save
          </Button>
          <Button size="sm" type="button" variant="ghost" onClick={() => setEditing(false)}>
            Cancel
          </Button>
        </form>
      ) : (
        <div className="flex items-center gap-2">
          <Button size="sm" variant="outline" onClick={startEdit} aria-label={`Rename ${template.id}`}>
            Rename
          </Button>
          {template.display_name ? (
            <Button
              size="sm"
              variant="ghost"
              disabled={busy}
              onClick={() => void resetName()}
              aria-label={`Reset name of ${template.id}`}
            >
              Reset
            </Button>
          ) : null}
        </div>
      )}
    </li>
  );
}

/**
 * Templates: every built-in extractor template with its descriptive default label and an inline
 * rename. The stable id never changes (it stays visible and is what the API takes); a display name
 * is a local label only and is never sent to an LLM.
 */
export function TemplatesPanel() {
  const query = useParserTemplates();
  return (
    <Card>
      <CardHeader>
        <CardTitle>Templates ({query.data?.length ?? 0})</CardTitle>
        <p className="text-xs text-muted-foreground">
          Give any built-in template a name you will recognise. Names stay on this computer.
        </p>
      </CardHeader>
      <CardContent>
        {query.isLoading ? <LoadingState rows={3} /> : null}
        {query.isError ? (
          <ErrorState
            description={query.error instanceof Error ? query.error.message : undefined}
            onRetry={() => void query.refetch()}
          />
        ) : null}
        {query.data ? (
          <ul>
            {query.data.map((template) => (
              <TemplateRow key={template.id} template={template} />
            ))}
          </ul>
        ) : null}
      </CardContent>
    </Card>
  );
}
