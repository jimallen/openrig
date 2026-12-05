# L4 — the 51-02 hermetic contract holds INSIDE the container (fail-closed not weakened)

**Runs host-side, after L2.** The hermeticity floor is "fresh container = fresh HOME" **by
construction** — no real-HOME/workspace mounts (verified in L1–L2 by the no-`-v` fence). This leg
proves the *active* half: the 51-02 env-helper still **REFUSES an injected foreign `OPENRIG_URL`**
inside the container. The container is not an excuse to weaken the fail-closed guard — a leaked daemon
target must hard-refuse exactly as it does host-side (the `DAEMON_TARGET_ENV_VARS` guard class).

## Claim

With a foreign `OPENRIG_URL` (a daemon target the helper did not set itself) present in the
environment, the 51-02 hermetic env prep **hard-refuses** (non-zero + a refusal naming the foreign
target) rather than silently adopting it — inside the container, same as host-side.

## Grounding note (confirm at execution — do NOT assert from memory)

Where the helper runs depends on whether the 51-02 hermetic-env module is **packaged** in the openrig
tarball the image installs (it currently lives at `packages/daemon/test/helpers/hermetic-env.ts` — a
test helper, which may not be in the pack set):
- **If packaged / resolvable in-container:** invoke the assertion directly in the container (L4.1).
- **If not packaged:** run the host-side form (L4.2). It drives the scenario runner with the foreign
  target in its base env, and the hermetic prep refuses before any daemon or container exists. This is
  the same check the retired container-mode form (L6.3) ran: that form's docker was a stub, and the
  refusal happened host-side (measured at 2db5a25dc, workspaces-p584 / avpv). Record which form ran.
  At 2db5a25dc the helper is not reachable in the image: none of the daemon package's 54 `exports` is a
  `test/` path, so the L4.1 specifier fails with ERR_PACKAGE_PATH_NOT_EXPORTED. Expect L4.2 until it ships.

## L4.1 — in-container assertion (when the helper is resolvable)

```bash
GIT_SHA="$(git rev-parse HEAD)"; IMAGE="openrig-testbed:${GIT_SHA}"; EVID="dist/testbed-image/evidence/${GIT_SHA}"; mkdir -p "${EVID}"
NAME="orig-l4-${GIT_SHA:0:8}"; docker run -d -t --name "${NAME}" "${IMAGE}"

# Inject a foreign daemon target and drive the hermetic prep; expect a LOUD non-zero refusal.
docker exec -e OPENRIG_URL='http://foreign-daemon.invalid:9999' "${NAME}" bash -lc '
  node --input-type=module -e "
    import { prepareHermeticEnv } from \"@openrig/daemon/test/helpers/hermetic-env.js\";
    try { prepareHermeticEnv({ baseEnv: process.env }); console.log(\"NO-REFUSAL\"); process.exit(0); }
    catch (e) { console.error(\"REFUSED: \" + e.message); process.exit(7); }
  "' 2>&1 | tee "${EVID}/L4-refusal.txt"; RC=${PIPESTATUS[0]:-$?}
docker rm -f "${NAME}" >/dev/null
```

**PASS:** non-zero exit + `REFUSED:` naming the foreign `OPENRIG_URL`. **FAIL:** `NO-REFUSAL` /
exit 0 (the guard was weakened in-container). Adjust the import specifier to the helper's real shipped
path; if it does not resolve, run L4.2 (grounding note) — do not green-pass by memory.

## L4.2 — host-side form (when the helper is not packaged)

From the repo root at `${GIT_SHA}`, after `npm ci` and `npm run build`. No container or daemon is started:
the refusal comes first (`prepareHermeticEnv` runs before the daemon spawner in `runScenarioFile`).

```bash
OPENRIG_URL='http://foreign-daemon.invalid:9999' node --import tsx - <<'RUN' 2>&1 | tee "${EVID}/L4-refusal.txt"; RC=${PIPESTATUS[0]:-$?}
import { resolve } from "node:path";
import { runScenarioFile } from "./packages/daemon/test/helpers/scenario-pipeline.ts";
try {
  await runScenarioFile(resolve("packages/daemon/test/fixtures/scenarios/scenario-02-baton.yaml"),
    { rigBin: resolve("packages/cli/dist/bin-wrapper.js"), baseEnv: process.env });
  console.log("NO-REFUSAL"); process.exit(0);
} catch (e) { console.error("REFUSED: " + e.message); process.exit(7); }
RUN
```

**PASS:** non-zero exit + `hermetic env refused` naming the injected `OPENRIG_URL` value. **FAIL:**
`NO-REFUSAL`, or any other error (a non-zero exit alone proves nothing: every failure exits non-zero).

## Evidence

```bash
# Match the refusal itself and the injected value, never `REFUSED:` alone (any caught error prints it).
{ grep -q 'hermetic env refused' "${EVID}/L4-refusal.txt" && grep -qF 'OPENRIG_URL=http://foreign-daemon.invalid:9999' "${EVID}/L4-refusal.txt" \
    && echo "VERDICT: PASS — foreign OPENRIG_URL hard-refused (record the form: L4.1 in-container or L4.2 host-side)" \
  || echo "VERDICT: FAIL / FORM-DEFERRED — see L4-refusal.txt + the grounding note"; } | tee "${EVID}/L4-verdict.txt"
```
