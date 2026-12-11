import { cn } from "@/lib/utils";
import type { JSX } from "react";

export interface RegistrationMarksProps {
  testIdPrefix?: string | undefined;
  className?: string;
}

export function RegistrationMarks({ testIdPrefix, className }: RegistrationMarksProps): JSX.Element {
  const tid = (corner: "tl" | "tr" | "bl" | "br") =>
    testIdPrefix ? `${testIdPrefix}-reg-${corner}` : undefined;
  return (
    <>
      <span className={cn("reg-tl", className)} data-testid={tid("tl")} aria-hidden="true" />
      <span className={cn("reg-tr", className)} data-testid={tid("tr")} aria-hidden="true" />
      <span className={cn("reg-bl", className)} data-testid={tid("bl")} aria-hidden="true" />
      <span className={cn("reg-br", className)} data-testid={tid("br")} aria-hidden="true" />
    </>
  );
}
