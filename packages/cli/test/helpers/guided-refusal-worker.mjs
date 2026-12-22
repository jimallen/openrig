import { pathToFileURL } from "node:url";

/**
 * @typedef {object} RunMessage
 * @property {"run"} type
 * @property {number} id
 * @property {string[]} args
 * @property {string} cwd
 * @property {Record<string, string>} env
 */

/** @typedef {(error?: Error | null) => void} WriteCallback */

const distIndexPath = process.argv[2];
const binWrapperPath = process.argv[3];
if (!distIndexPath || !binWrapperPath) {
  throw new Error("guided-refusal-worker requires <distIndexPath> <binWrapperPath>");
}

const baseCwd = process.cwd();
const cli = await import(pathToFileURL(distIndexPath).href);
const origStdoutWrite = process.stdout.write.bind(process.stdout);
const origStderrWrite = process.stderr.write.bind(process.stderr);
const origExit = process.exit.bind(process);

process.once("disconnect", () => {
  origExit(0);
});

/**
 * @param {unknown} chunk
 * @param {BufferEncoding | undefined} encoding
 */
function decodeChunk(chunk, encoding) {
  if (typeof chunk === "string") return chunk;
  if (chunk instanceof Uint8Array) {
    return Buffer.from(chunk).toString(encoding ?? "utf8");
  }
  return String(chunk);
}

/** @param {(text: string) => void} append */
function makeCaptureWrite(append) {
  /**
   * @param {string | Uint8Array} chunk
   * @param {BufferEncoding | WriteCallback} [encodingOrCb]
   * @param {WriteCallback} [maybeCb]
   */
  return (chunk, encodingOrCb, maybeCb) => {
    const encoding = typeof encodingOrCb === "string" ? encodingOrCb : undefined;
    const cb = typeof encodingOrCb === "function" ? encodingOrCb : typeof maybeCb === "function" ? maybeCb : undefined;
    append(decodeChunk(chunk, encoding));
    if (cb) cb();
    return true;
  };
}

/** @param {Record<string, string>} nextEnv */
function applyEnv(nextEnv) {
  for (const key of Object.keys(process.env)) {
    if (!(key in nextEnv)) {
      Reflect.deleteProperty(process.env, key);
    }
  }
  for (const [key, value] of Object.entries(nextEnv)) {
    process.env[key] = value;
  }
}

/**
 * @param {object} payload
 * @param {() => void} [cb]
 */
function sendIpc(payload, cb) {
  if (typeof process.send === "function") {
    if (cb) {
      process.send(payload, cb);
    } else {
      process.send(payload);
    }
  } else if (cb) {
    cb();
  }
}

/**
 * @param {unknown} msg
 * @returns {msg is RunMessage}
 */
function isRunMessage(msg) {
  return typeof msg === "object" && msg !== null && "type" in msg && msg.type === "run";
}

process.on("message", async (msg) => {
  if (!isRunMessage(msg)) return;
  const { id, args, cwd, env } = msg;

  let stdout = "";
  let stderr = "";
  /** @type {number | undefined} */
  let explicitExit;
  let responded = false;

  const restore = () => {
    process.stdout.write = origStdoutWrite;
    process.stderr.write = origStderrWrite;
    process.exit = origExit;
    try {
      process.chdir(baseCwd);
    } catch {
      /* base cwd unavailable */
    }
  };

  process.stdout.write = makeCaptureWrite((text) => { stdout += text; });
  process.stderr.write = makeCaptureWrite((text) => { stderr += text; });
  // The capture returns to its caller once the result is sent, so it is not the never-returning process.exit it stands in for.
  Reflect.set(process, "exit", (/** @type {string | number | null | undefined} */ code) => {
    const numeric = typeof code === "number"
      ? code
      : typeof process.exitCode === "number"
        ? process.exitCode
        : 0;
    if (!responded) {
      responded = true;
      restore();
      sendIpc({ type: "result", id, stdout, stderr, exit: numeric }, () => {
        origExit(numeric);
      });
      return;
    }
    origExit(numeric);
  });

  try {
    applyEnv(env);
    process.chdir(cwd);
    const argv = [process.execPath, binWrapperPath, ...args];
    process.argv = argv;
    process.exitCode = undefined;
    const program = cli.createProgram();
    await cli.runProgram(program, argv, {
      exit: (/** @type {number} */ code) => {
        explicitExit = code;
      },
    });
  } catch (error) {
    if (!responded) {
      const detail = error instanceof Error ? (error.stack ?? error.message) : String(error);
      stderr += `${detail}\n`;
      explicitExit = 1;
    }
  } finally {
    restore();
    if (!responded) {
      responded = true;
      const rawCode = explicitExit !== undefined
        ? explicitExit
        : typeof process.exitCode === "number"
          ? process.exitCode
          : typeof process.exitCode === "string"
            ? Number(process.exitCode)
            : 0;
      const exit = Number.isNaN(rawCode) ? 1 : rawCode;
      sendIpc({ type: "result", id, stdout, stderr, exit });
    }
  }
});

sendIpc({ type: "ready" });
