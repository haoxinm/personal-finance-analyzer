import * as React from "react";

import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { useToast } from "@/components/ui/use-toast";
import { ErrorState, LoadingState } from "@/components/primitives/states";
import { useIssuers, useUpdateIssuer } from "./hooks";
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
  const [choosingIssuer, setChoosingIssuer] = React.useState(false);
  const issuersQuery = useIssuers();
  const updateIssuer = useUpdateIssuer();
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

  function applyToIssuer(issuerId: number) {
    const issuer = issuersQuery.data?.find((i) => i.id === issuerId);
    if (!issuer) return;
    const current = issuer.default_spec_id != null ? "a layout" : issuer.default_parser_id;
    if (
      current &&
      current !== template.id &&
      !window.confirm(
        `${issuer.name} already uses ${current === "a layout" ? "a saved layout" : `the "${current}" extractor`} by default. Replace it with ${template.display_name ?? template.default_label}?`,
      )
    ) {
      setChoosingIssuer(false);
      return;
    }
    updateIssuer.mutate(
      { id: issuerId, body: { default_parser_id: template.id } },
      {
        onSuccess: () => {
          toast({
            title: `${issuer.name} will use ${template.display_name ?? template.default_label}`,
            variant: "success",
          });
          setChoosingIssuer(false);
        },
        onError: (error) => {
          toast({
            title: "Could not set the default extractor",
            description: error instanceof Error ? error.message : undefined,
            variant: "destructive",
          });
        },
      },
    );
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
      ) : choosingIssuer ? (
        <div className="flex items-center gap-2">
          <select
            className="h-8 rounded-md border border-input bg-transparent px-2 text-sm text-foreground"
            aria-label={`Issuer to use ${template.id} for`}
            defaultValue=""
            disabled={updateIssuer.isPending}
            onChange={(event) => applyToIssuer(Number(event.target.value))}
          >
            <option value="" disabled>
              {(issuersQuery.data ?? []).length === 0 ? "No issuers yet" : "Choose an issuer…"}
            </option>
            {(issuersQuery.data ?? []).map((issuer) => (
              <option key={issuer.id} value={issuer.id}>
                {issuer.name}
                {issuer.default_parser_id === template.id ? " (current)" : ""}
              </option>
            ))}
          </select>
          <Button size="sm" type="button" variant="ghost" onClick={() => setChoosingIssuer(false)}>
            Cancel
          </Button>
        </div>
      ) : (
        <div className="flex items-center gap-2">
          <Button
            size="sm"
            variant="outline"
            onClick={() => setChoosingIssuer(true)}
            aria-label={`Use ${template.id} for an issuer`}
          >
            Use for issuer…
          </Button>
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
          Give any built-in template a name you will recognise, or make it an issuer's default extractor. Names stay on this computer.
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
