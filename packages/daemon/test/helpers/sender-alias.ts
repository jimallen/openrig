import type { BlockedDeliveryPolicy } from "../../src/domain/seat-terminal.js";

// workspaces-pocg.2, group 2: the domain now sends through the terminal port's verbs (SeatDelivery.sendMessage / submitInput), while the runtime adapters
// beside it still call the host's own `sendText` / `sendKeys`. A test double for the terminal answers to both names with ONE function, so an assertion
// on `sendText` still sees what the domain sent through `sendMessage`. `senderAlias(this, "sendText")` is the getter body that does it: it returns the
// double's own member of that name. Its type is `never` (the generic default), which stands for whatever function type the double is read as, with no `any` and no cast.

export function senderAlias<T = never>(self: unknown, member: "sendText" | "sendKeys"): T {
  if (typeof self !== "object" || self === null) throw new Error(`senderAlias: ${member} was asked of something that is not a test double`);
  const alias: unknown = Reflect.get(self, member);
  return alias as T;
}

/** workspaces-43k2.69: SeatDelivery.submitInput is the domain's submit, and the tmux adapter's translation of it is its own sendKeys with the
 *  Enter key placed after the target and the caller's other arguments after that. `submitAlias(this)` is the getter body that gives a test double
 *  the same translation, so a double's `sendKeys` sees the call the domain made before submitInput existed (an assertion on
 *  `sendKeys(seat, ["Enter"])` keeps its arity). It reads the double's `sendKeys` when called, so a test that swaps the member later is followed. */
export function submitAlias<T = never>(self: unknown): T {
  if (typeof self !== "object" || self === null) throw new Error("submitAlias: submitInput was asked of something that is not a test double");
  const submit = (target: string, ...rest: unknown[]): unknown => {
    const sendKeys: unknown = Reflect.get(self, "sendKeys");
    if (typeof sendKeys !== "function") throw new Error("submitAlias: the test double has no sendKeys");
    return Reflect.apply(sendKeys, self, [target, ["Enter"], ...rest]);
  };
  const alias: unknown = submit;
  return alias as T;
}

type SubmitRest = [beforeInput?: () => void, options?: { blocked?: BlockedDeliveryPolicy }];

/** workspaces-43k2.69: the same translation for a plain-object double that holds a `sendKeys` function: `submitInput: submitThrough(sendKeys)`. */
export function submitThrough<R>(sendKeys: (target: string, keys: string[], ...rest: SubmitRest) => R): (target: string, ...rest: SubmitRest) => R {
  return (target, ...rest) => sendKeys(target, ["Enter"], ...rest);
}
