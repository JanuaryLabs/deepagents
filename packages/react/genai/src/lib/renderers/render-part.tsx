import { Button } from '@zukhruf/shadcn';
import { type ToolUIPart, getStaticToolName } from 'ai';
import { Loader } from 'lucide-react';

import { useAgent, useAgentMessages } from '../chat/agent-context.tsx';
import { ToolOutput } from '../elements/Tool.tsx';
import { useGenaiMessages } from '../i18n/provider.tsx';
import { resolveToolEntry } from '../tools/helpers.ts';
import type { ComponentRegistry } from '../tools/registry.ts';

function ToolApproval({ part }: { part: ToolUIPart }) {
  const { addToolApprovalResponse } = useAgentMessages();
  const t = useGenaiMessages();
  if (part.state !== 'approval-requested') return null;

  const name = part.title ?? getStaticToolName(part);

  return (
    <div
      aria-label={t('approval.request', { tool: name })}
      className="border-border bg-muted/30 space-y-3 rounded-lg border p-3"
      role="group"
    >
      <div className="space-y-1">
        <p className="text-sm font-medium">{name}</p>
        {part.approval.requestReason !== undefined &&
          part.approval.requestReason !== '' && (
            <p className="text-muted-foreground text-sm">
              {part.approval.requestReason}
            </p>
          )}
      </div>
      <div className="flex justify-end gap-2">
        <Button
          type="button"
          variant="destructive"
          onClick={() =>
            void addToolApprovalResponse({
              id: part.approval.id,
              approved: false,
            })
          }
        >
          {t('approval.deny')}
        </Button>
        <Button
          type="button"
          onClick={() =>
            void addToolApprovalResponse({
              id: part.approval.id,
              approved: true,
            })
          }
        >
          {t('approval.approve')}
        </Button>
      </div>
    </div>
  );
}

export function RenderPart({ part }: { part: ToolUIPart }) {
  const { registry } = useAgent();

  if (part.input === undefined) {
    return part.state === 'output-error' ? (
      <ToolOutput output={part.output} errorText={part.errorText} />
    ) : (
      <Loader className="size-4 animate-spin" />
    );
  }

  const approval = <ToolApproval part={part} />;

  if (!registry) return approval;
  const entries: Partial<ComponentRegistry> = registry;
  const progress = entries.progress;

  const { toolEntry: customRenderer } = resolveToolEntry(part, registry);
  if (customRenderer) {
    const Renderer = customRenderer.component;
    return (
      <div className="space-y-2">
        {progress && <progress.component part={part} />}
        <Renderer part={part} />
        {approval}
      </div>
    );
  } else {
    return (
      <>
        {progress && <progress.component part={part} />}
        {approval}
      </>
    );
  }
}
