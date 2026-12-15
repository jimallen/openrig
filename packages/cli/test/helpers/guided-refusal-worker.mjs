import { pathToFileURL } from "node:url";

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

function decodeChunk(chunk, encoding) {
  if (typeof chunk === "string") return chunk;
  if (chunk instanceof Uint8Array) {
    return Buffer.from(chunk).toString(typeof encoding === "string" ? encoding : "utf8");
  }
  return String(chunk);
}

function makeCaptureWrite(append) {
  return (chunk, encodingOrCb, maybeCb) => {
    const encoding = typeof encodingOrCb === "string" ? encodingOrCb : undefined;
    const cb = typeof encodingOrCb === "function" ? encodingOrCb : typeof maybeCb === "function" ? maybeCb : undefined;
    append(decodeChunk(chunk, encoding));
    if (cb) cb();
    return true;
  };
}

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

process.on("message", async (msg) => {
  if (!msg || typeof msg !== "object" || msg.type !== "run") return;
  const { id, args, cwd, env } = msg;

  let stdout = "";
  let stderr = "";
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
  process.exit = (code) => {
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
  };

  try {
    applyEnv(env);
    process.chdir(cwd);
    const argv = [process.execPath, binWrapperPath, ...args];
    process.argv = argv;
    process.exitCode = undefined;
    const program = cli.createProgram();
    await cli.runProgram(program, argv, {
      exit: (code) => {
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
