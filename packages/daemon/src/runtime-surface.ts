// The runtime vocabulary, for the CLI and any other package that must not re-type it (workspaces-pocg.12). The definition is domain/runtime.ts (workspaces-pocg.5).
export {
  RUNTIMES, NATIVE_RUNTIMES, VENDORS,
  isRuntime, isNativeRuntime, isVendor, vendorOf, nativeRuntimeOf, parseRuntime,
  type Runtime, type NativeRuntime, type Vendor,
} from "./domain/runtime.js";
