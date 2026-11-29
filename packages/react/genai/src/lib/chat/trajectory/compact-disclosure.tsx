import { cn } from 'cn';
import { ChevronRight } from 'lucide-react';

export function CompactDisclosureChevron({
  className,
}: {
  className?: string;
}) {
  return (
    <ChevronRight
      aria-hidden
      className={cn(
        'size-3.5 shrink-0 transition-transform group-data-[panel-open]:rotate-90 rtl:not-group-data-[panel-open]:rotate-180',
        className,
      )}
    />
  );
}

export function compactDisclosureTriggerClass(extra?: string) {
  return cn(
    'group hover:bg-muted/30 flex min-h-7 w-full gap-2 rounded-sm py-1 text-start transition-colors',
    extra,
  );
}
