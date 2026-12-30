"use client";

import { useEffect, useState, type ComponentType } from "react";
import { Skeleton } from "@/components/ui/skeleton";

// These panels are opened after hydration. An ordinary state update lets each
// one appear as soon as its module resolves, without nesting suspense delays.
// Only the code is shared. Every mount gets its own case and review state.
export function reviewSection<P extends object>(
  load: () => Promise<ComponentType<P>>,
) {
  let pending: Promise<ComponentType<P>> | undefined;
  function preload() {
    return (pending ??= load().catch((error) => {
      pending = undefined;
      throw error;
    }));
  }

  function ReviewSection(props: P) {
    const [Panel, setPanel] = useState<ComponentType<P> | null>(null);
    const [failed, setFailed] = useState(false);
    useEffect(() => {
      if (failed) return;
      let active = true;
      void preload().then(
        (component) => {
          if (active) setPanel(() => component);
        },
        () => {
          if (active) setFailed(true);
        },
      );
      return () => {
        active = false;
      };
    }, [failed]);
    if (failed)
      return (
        <div role="alert" className="p-4 text-sm">
          We couldn’t load this section.{" "}
          <button
            type="button"
            className="underline"
            onClick={() => setFailed(false)}
          >
            Try again
          </button>
        </div>
      );
    return Panel ? <Panel {...props} /> : <Skeleton className="h-32 w-full" />;
  }
  return Object.assign(ReviewSection, {
    preload: () => {
      void preload().catch(() => {});
    },
  });
}
