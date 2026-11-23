// workspaces-pocg.2, group 2: the domain now sends through the terminal port's verbs (SeatDelivery.sendMessage / sendKeystrokes), while the runtime adapters
// beside it still call the host's own `sendText` / `sendKeys`. A test double for the terminal answers to both names with ONE function, so an assertion
// on `sendText` still sees what the domain sent through `sendMessage`. `senderAlias(this, "sendText")` is the getter body that does it: it returns the
// double's own member of that name. Its type is `never` (the generic default), which stands for whatever function type the double is read as, with no `any` and no cast.

export function senderAlias<T = never>(self: unknown, member: "sendText" | "sendKeys"): T {
  if (typeof self !== "object" || self === null) throw new Error(`senderAlias: ${member} was asked of something that is not a test double`);
  const alias: unknown = Reflect.get(self, member);
  return alias as T;
}
