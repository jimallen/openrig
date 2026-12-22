import { useLayoutEffect, useRef, type JSX } from "react";

/** Offer the exact text for manual copying when clipboard access fails. */
export function CopyFailure({ failure }: { failure: { text: string } }): JSX.Element {
  const field = useRef<HTMLTextAreaElement>(null);
  useLayoutEffect(() => {
    field.current?.focus();
    field.current?.select();
  }, [failure]);
  return (
    <div role="alert" className="w-full space-y-1 text-sm text-on-surface">
      <p>Copy failed. Copy the selected text manually.</p>
      <textarea ref={field} aria-label="Text to copy" readOnly value={failure.text} className="w-full font-mono text-xs" />
    </div>
  );
}
