import {
  Toast,
  ToastAction,
  ToastClose,
  ToastContent,
  ToastDescription,
  ToastPortal,
  ToastProvider,
  ToastTitle,
  ToastViewport,
  toast,
  useToastManager,
} from '@zukhruf/shadcn';
import {
  CircleCheckIcon,
  InfoIcon,
  Loader2Icon,
  OctagonXIcon,
  TriangleAlertIcon,
} from 'lucide-react';
import type { ReactNode } from 'react';

/**
 * The kit's toasts placed top-center, stacking downward and dismissed by a
 * flick up, as in the Codex app, so they never cover the composer's Send and
 * Stop (#6373).
 */
export function TopToaster({ children }: { children: ReactNode }) {
  return (
    <ToastProvider toastManager={toast}>
      {children}
      <ToastPortal>
        <ToastViewport className="top-4 bottom-auto sm:start-4 sm:mx-auto">
          <ToastList />
        </ToastViewport>
      </ToastPortal>
    </ToastProvider>
  );
}

/** A copy of the kit's `ToastList`, placed at the top; see docs/copied-toast-list.md. */
function ToastList() {
  const { toasts } = useToastManager();
  return toasts.map((item) => (
    <Toast
      key={item.id}
      toast={item}
      swipeDirection={['up', 'left', 'right']}
      className="top-0 bottom-auto origin-top [transform:translateX(var(--toast-swipe-movement-x))_translateY(calc(var(--toast-swipe-movement-y)+(var(--toast-index)*var(--peek))+(var(--shrink)*var(--height))))_scale(var(--scale))] [--offset-y:calc(var(--toast-offset-y)+calc(var(--toast-index)*var(--gap))+var(--toast-swipe-movement-y))] after:top-auto after:bottom-full data-starting-style:[transform:translateY(-150%)] [&[data-ending-style]:not([data-limited]):not([data-swipe-direction])]:[transform:translateY(-150%)]"
    >
      <ToastContent>
        <ToastIcon type={item.type} />
        <div className="flex min-w-0 flex-1 flex-col gap-1">
          <ToastTitle />
          <ToastDescription />
        </div>
        <ToastAction />
        <ToastClose />
      </ToastContent>
    </Toast>
  ));
}

/** A copy of the kit's `ToastIcon`; see docs/copied-toast-list.md. */
function ToastIcon({ type }: { type: string | undefined }) {
  let icon: ReactNode = null;
  if (type === 'success') icon = <CircleCheckIcon aria-hidden="true" />;
  if (type === 'info') icon = <InfoIcon aria-hidden="true" />;
  if (type === 'warning') icon = <TriangleAlertIcon aria-hidden="true" />;
  if (type === 'error') {
    icon = <OctagonXIcon className="text-destructive" aria-hidden="true" />;
  }
  if (type === 'loading') {
    icon = <Loader2Icon className="animate-spin" aria-hidden="true" />;
  }
  if (!icon) return null;
  return (
    <span
      data-slot="toast-icon"
      className="shrink-0 [&_svg]:pointer-events-none [&_svg:not([class*='size-'])]:size-4"
    >
      {icon}
    </span>
  );
}
