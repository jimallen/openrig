"use strict";

// workspaces-q0ygw.5: Shared fail-closed JavaScript AST guard backed by vendored Acorn 8.19.0.
// Used identically by:
//   - Claude Code PreToolUse Bash|REPL hook (`hooks/scripts/rig-body-guard.cjs`)
//   - Pi `tool_call` guard (`pi/rig-body-guard.cjs`)
//   - Cross-harness `openrig_code_exec` host executor (`adapters/code-mode-executor.ts`)
//
// Zero external dependencies beyond `./vendor/acorn.cjs`. Node 22.0-22.2 compatible (never bare
// `process.getBuiltinModule` or bare `require()`). Zero unshadowed eval/Function identifiers.

// TypeScript leaves module.require out of the type of module in JavaScript, so its call is narrowed.
/** @param {string} spec */
const loadLocal = (spec) => (
  typeof process.getBuiltinModule === "function"
    ? process.getBuiltinModule("node:module").createRequire(__filename)(spec)
    : "require" in module && typeof module.require === "function" ? module.require(spec) : undefined
);

/**
 * The tree types are those of the acorn package, whose installed version is the vendored one (vendor/acorn.VENDORED).
 * @typedef {import("acorn").AnyNode} AnyNode
 * @typedef {import("acorn").FunctionDeclaration | import("acorn").AnonymousFunctionDeclaration | import("acorn").FunctionExpression | import("acorn").ArrowFunctionExpression} FunctionNode
 * @typedef {"repl" | "code_exec"} GuardMode
 * @typedef {"bind" | "ref"} NodeRole
 */

/**
 * @typedef {object} AstViolation
 * @property {string} kind
 * @property {string | null} command
 * @property {number} [maxBytes]
 * @property {number} [actualBytes]
 */

/** @typedef {[AstViolation, ...AstViolation[]]} AstViolations */

/**
 * @typedef {object} AstVerdict
 * @property {boolean} block
 * @property {AstViolation[]} violations
 * @property {string} reason
 */

/**
 * @typedef {object} AstCheckOptions
 * @property {GuardMode} [mode]
 * @property {number} [maxBytes]
 * @property {Pick<typeof import("acorn"), "parse"> | null} [acorn]
 * @property {(literal: string) => AstVerdict | null | undefined} [checkStringLiteral]
 */

/** @type {typeof import("acorn") | null | undefined} */
let acornModule;
/** @returns {typeof import("acorn") | null | undefined} */
function loadAcorn() {
  if (acornModule === undefined) {
    try {
      acornModule = loadLocal("./vendor/acorn.cjs");
    } catch {
      acornModule = null;
    }
  }
  return acornModule;
}

const DEFAULT_CODE_EXEC_MAX_BYTES = 65_536;

// Claude REPL global refusal set (CoS ruling, o9o.131 round 4).
const DANGEROUS_REPL_GLOBALS = new Set([
  "process", "require", "module", "Function", "global", "globalThis", "self", "window",
]);

// Superset global refusal set for cross-harness openrig_code_exec (workspaces-q0ygw.5).
const DANGEROUS_CODE_EXEC_GLOBALS = new Set([
  "process", "require", "module", "exports",
  "Function", "AsyncFunction", "GeneratorFunction",
  "global", "globalThis", "self", "window",
  "Proxy", "Reflect", "Buffer", "eval",
]);

// Property names blocked on any MemberExpression in openrig_code_exec mode.
const DANGEROUS_CODE_EXEC_PROPERTIES = new Set([
  "constructor", "__proto__", "prototype",
  "mainModule", "binding", "_linkedBinding", "dlopen", "getBuiltinModule",
]);

// Host objects injected into the openrig_code_exec sandbox; direct dynamic computed member access
// (`ws[expr]`, `ws.readText[expr]`, `console[expr]`) is refused at Layer 1 as defence in depth
// (while `--disallow-code-generation-from-strings` enforces against aliased/reflective escapes).
const HOST_CODE_EXEC_ROOTS = new Set(["ws", "console"]);

/** @param {AnyNode} node */
function memberRootIdentifier(node) {
  let cur = node;
  while (cur && (cur.type === "MemberExpression" || cur.type === "ChainExpression")) {
    cur = cur.type === "ChainExpression" ? cur.expression : cur.object;
  }
  return cur && cur.type === "Identifier" ? cur.name : null;
}

const AST_SKIP_KEYS = new Set(["type", "start", "end", "loc", "range"]);
const FUNCTION_NODES = new Set(["FunctionDeclaration", "FunctionExpression", "ArrowFunctionExpression"]);

/**
 * @param {unknown} value
 * @returns {value is AnyNode}
 */
function isAstNode(value) {
  return typeof value === "object" && value !== null && "type" in value && typeof value.type === "string";
}

/**
 * @param {AnyNode} node
 * @returns {node is FunctionNode}
 */
function isFunctionNode(node) {
  return FUNCTION_NODES.has(node.type);
}

/**
 * The fields of a node, unread: a child node, a list of them, or a plain value.
 * @param {AnyNode} node
 * @returns {[string, unknown][]}
 */
function childEntries(node) {
  return Object.entries(node);
}

/** Whether a callee is the Import node older parsers give a dynamic import() call; acorn 8 gives ImportExpression.
 * @param {{ type: string }} callee */
function isImportCallee(callee) {
  return callee.type === "Import";
}

/** Add every name a binding pattern introduces to `set`.
 * @param {import("acorn").Pattern | null | undefined} node
 * @param {Set<string>} set */
function collectPatternNames(node, set) {
  if (!node || typeof node.type !== "string") return;
  switch (node.type) {
    case "Identifier": set.add(node.name); break;
    case "ObjectPattern":
      for (const p of node.properties) collectPatternNames(p.type === "RestElement" ? p.argument : p.value, set);
      break;
    case "ArrayPattern":
      for (const e of node.elements) if (e) collectPatternNames(e, set);
      break;
    case "AssignmentPattern": collectPatternNames(node.left, set); break;
    case "RestElement": collectPatternNames(node.argument, set); break;
    default: break;
  }
}

/** The names bound directly in a block/program body (let/const/class/function declarations and imports).
 * @param {(import("acorn").Statement | import("acorn").ModuleDeclaration)[]} body
 * @param {Set<string>} set */
function hoistBlockBindings(body, set) {
  for (const s of body) {
    if (!s) continue;
    if (s.type === "VariableDeclaration") {
      for (const d of s.declarations) collectPatternNames(d.id, set);
    } else if (s.type === "FunctionDeclaration" && s.id) {
      set.add(s.id.name);
    } else if (s.type === "ClassDeclaration" && s.id) {
      set.add(s.id.name);
    } else if (s.type === "ImportDeclaration") {
      for (const spec of s.specifiers) set.add(spec.local.name);
    }
  }
}

/** Add every `var` name declared anywhere in a subtree to `set`, NOT crossing into a nested function.
 * @param {unknown} node
 * @param {Set<string>} set */
function collectVarNames(node, set) {
  if (!isAstNode(node) || isFunctionNode(node)) return;
  if (node.type === "VariableDeclaration" && node.kind === "var") {
    for (const d of node.declarations) collectPatternNames(d.id, set);
  }
  for (const [key, child] of childEntries(node)) {
    if (AST_SKIP_KEYS.has(key)) continue;
    if (Array.isArray(child)) {
      for (const c of child) collectVarNames(c, set);
    } else if (isAstNode(child)) {
      collectVarNames(child, set);
    }
  }
}

/** The static property name of a member/property node, from an Identifier key or a string/single-quasi template literal.
 * @param {AnyNode} node
 * @param {boolean} computed */
function staticKeyName(node, computed) {
  if (!computed) return node.type === "Identifier" ? node.name : null;
  if (node.type === "Literal" && typeof node.value === "string") return node.value;
  if (node.type === "TemplateLiteral" && node.expressions.length === 0 && node.quasis.length === 1) {
    const [quasi] = node.quasis;
    if (quasi) return quasi.value.cooked;
  }
  return null;
}

/**
 * @param {string} name
 * @param {Set<string>[]} scopes
 */
function isBound(name, scopes) {
  for (const s of scopes) if (s.has(name)) return true;
  return false;
}

/**
 * Walk an Acorn AST with lexical + var scoping and return `{ violation, strings }`.
 * `mode`: `"repl"` (Claude REPL rules) | `"code_exec"` (strict cross-harness openrig_code_exec rules).
 * @param {import("acorn").Program} ast
 * @param {GuardMode} mode
 * @returns {{ violation: AstViolation | null, strings: string[] }}
 */
function findAstApiViolation(ast, mode) {
  const isCodeExec = mode === "code_exec";
  const dangerousGlobals = isCodeExec ? DANGEROUS_CODE_EXEC_GLOBALS : DANGEROUS_REPL_GLOBALS;
  /** @type {AstViolation | null} */
  let found = null;
  /** @type {string[]} */
  const strings = [];

  /**
   * @param {AnyNode} node
   * @param {string} key
   * @returns {NodeRole}
   */
  function childRole(node, key) {
    if (node.type === "VariableDeclarator" && key === "id") return "bind";
    if (FUNCTION_NODES.has(node.type) && (key === "id" || key === "params")) return "bind";
    if ((node.type === "ClassDeclaration" || node.type === "ClassExpression") && key === "id") return "bind";
    if (node.type === "CatchClause" && key === "param") return "bind";
    if (node.type === "ImportSpecifier" || node.type === "ImportDefaultSpecifier" || node.type === "ImportNamespaceSpecifier") return "bind";
    if ((node.type === "LabeledStatement" || node.type === "BreakStatement" || node.type === "ContinueStatement") && key === "label") return "bind";
    return "ref";
  }

  /**
   * @param {AnyNode} node
   * @param {Set<string>[]} scopes
   */
  function pushScope(node, scopes) {
    /** @type {Set<string> | null} */
    let names = null;
    if (isFunctionNode(node)) {
      names = new Set();
      for (const p of node.params) collectPatternNames(p, names);
      if (node.id && node.type !== "FunctionDeclaration") names.add(node.id.name);
      if (node.body && node.body.type === "BlockStatement") hoistBlockBindings(node.body.body, names);
      if (node.body) collectVarNames(node.body, names);
    } else if (node.type === "ClassDeclaration" || node.type === "ClassExpression") {
      names = new Set();
      if (node.id) names.add(node.id.name);
    } else if (node.type === "BlockStatement" || node.type === "StaticBlock") {
      names = new Set();
      hoistBlockBindings(node.body, names);
    } else if (node.type === "CatchClause") {
      names = new Set();
      if (node.param) collectPatternNames(node.param, names);
    } else if (node.type === "ForStatement" || node.type === "ForInStatement" || node.type === "ForOfStatement") {
      names = new Set();
      const init = node.type === "ForStatement" ? node.init : node.left;
      if (init && init.type === "VariableDeclaration") {
        for (const d of init.declarations) collectPatternNames(d.id, names);
      }
    }
    return names ? [...scopes, names] : scopes;
  }

  /**
   * @param {unknown} node
   * @param {Set<string>[]} scopes
   * @param {NodeRole} role
   */
  function visit(node, scopes, role) {
    if (found || !isAstNode(node)) return;

    // Collect all string and template-literal values for downstream shell-rule scanning.
    if (node.type === "Literal" && typeof node.value === "string") strings.push(node.value);
    if (node.type === "TemplateLiteral") {
      for (const q of node.quasis) if (q.value.cooked != null) strings.push(q.value.cooked);
    }

    // Any unshadowed reference to a dangerous global refuses.
    if (node.type === "Identifier" && role === "ref" && dangerousGlobals.has(node.name) && !isBound(node.name, scopes)) {
      found = { kind: isCodeExec ? "code-exec-api" : "repl-api", command: `the global \`${node.name}\`` };
      return;
    }

    // MemberExpression defence in depth: prototype/constructor/host-binding chains.
    if (node.type === "MemberExpression") {
      const propName = staticKeyName(node.property, node.computed);
      if (!isCodeExec && propName === "constructor") {
        found = { kind: "repl-api", command: "a .constructor access (reaches the Function constructor)" };
        return;
      }
      if (isCodeExec && typeof propName === "string" && DANGEROUS_CODE_EXEC_PROPERTIES.has(propName)) {
        found = { kind: "code-exec-api", command: `a .${propName} property access` };
        return;
      }
      if (isCodeExec && node.computed && propName === null) {
        const rootName = memberRootIdentifier(node.object);
        if (rootName && HOST_CODE_EXEC_ROOTS.has(rootName) && !isBound(rootName, scopes)) {
          found = { kind: "code-exec-api", command: `a dynamic computed member access on host object \`${rootName}\`` };
          return;
        }
      }
    }

    // Module import/export rules.
    if (isCodeExec) {
      if (
        node.type === "ImportDeclaration" ||
        node.type === "ImportExpression" ||
        node.type === "ExportNamedDeclaration" ||
        node.type === "ExportDefaultDeclaration" ||
        node.type === "ExportAllDeclaration" ||
        (node.type === "CallExpression" && node.callee && isImportCallee(node.callee))
      ) {
        found = { kind: "code-exec-api", command: "module import/export syntax" };
        return;
      }
      if (node.type === "MetaProperty") {
        found = { kind: "code-exec-api", command: "import.meta / new.target meta-property" };
        return;
      }
    } else if (node.type === "ImportExpression" || (node.type === "CallExpression" && node.callee && isImportCallee(node.callee))) {
      const arg = node.type === "ImportExpression" ? node.source : (node.arguments && node.arguments[0]);
      const spec = arg ? staticKeyName(arg, true) : null;
      if (typeof spec === "string" && /(^|[:/])child_process$/.test(spec)) {
        found = { kind: "repl-api", command: "child_process" };
        return;
      }
    }

    // SwitchStatement: discriminant is outside the shared case lexical scope.
    if (node.type === "SwitchStatement") {
      const caseNames = new Set();
      for (const c of node.cases) hoistBlockBindings(c.consequent, caseNames);
      const inner = [...scopes, caseNames];
      visit(node.discriminant, scopes, "ref");
      for (const c of node.cases) {
        if (c.test) visit(c.test, inner, "ref");
        for (const s of c.consequent) visit(s, inner, "ref");
      }
      return;
    }

    const childScopes = pushScope(node, scopes);
    for (const [key, child] of childEntries(node)) {
      if (AST_SKIP_KEYS.has(key)) continue;
      if (Array.isArray(child)) {
        for (const c of child) visit(c, childScopes, childRole(node, key));
      } else if (isAstNode(child)) {
        if (node.type === "MemberExpression" && key === "property" && !node.computed) continue;
        if ((node.type === "Property" || node.type === "MethodDefinition" || node.type === "PropertyDefinition") && key === "key" && !node.computed) continue;
        visit(child, childScopes, childRole(node, key));
      }
    }
  }

  const top = new Set();
  if (ast.type === "Program") {
    hoistBlockBindings(ast.body, top);
    for (const s of ast.body) collectVarNames(s, top);
  }
  visit(ast, [top], "ref");
  return { violation: found, strings };
}

/** @param {AstViolations} violations */
function replRefusalMessage(violations) {
  const v = violations[0];
  const why = v.kind === "repl-api"
    ? `this code references ${v.command}, which reaches the host outside the tool calls this guard checks`
    : "the guard could not parse this code with its JavaScript parser, so it refused it (fail closed)";
  return [
    "rig-body-guard BLOCKED this code before it ran. Nothing was executed.",
    `Why: ${why}. This check is defence in depth over Claude Code's own refusal of module loading in REPL code, not a sandbox.`,
    "Fix: run commands through the shell tool from code (await Bash({ command: \"...\" }) or the $ tag), whose commands this guard checks, and read files with the tool globals (Read, Glob, Grep). Do not reach for child_process, process.binding, process.dlopen or the Function constructor.",
  ].join("\n");
}

/** @param {AstViolations} violations */
function codeExecRefusalMessage(violations) {
  const v = violations[0];
  let why;
  if (v.kind === "code-exec-size") {
    why = `code exceeds the maximum allowed size of ${String(v.maxBytes)} bytes`;
  } else if (v.kind === "code-exec-api") {
    why = `this code references ${v.command}, which is forbidden inside read-only openrig_code_exec`;
  } else if (v.kind === "code-exec-missing") {
    why = "code must be a non-empty string";
  } else {
    why = "the guard could not parse this code with its JavaScript parser, so it refused it (fail closed)";
  }
  return [
    "openrig_code_exec BLOCKED this script before it ran. Nothing was executed.",
    `Why: ${why}.`,
    "Fix: use only the read-only ws helpers (ws.readText, ws.listFiles, ws.grep, ws.gitRead, ws.rigRead) and plain JavaScript values. File edits stay on native harness tools.",
  ].join("\n");
}

/**
 * Validate JavaScript source through the shared vendored Acorn 8.19.0 AST guard.
 * `opts.mode`: `"repl"` (default) | `"code_exec"`.
 * `opts.checkStringLiteral`: optional `(literal) => { block, violations, reason }` callback.
 * @param {unknown} code
 * @param {AstCheckOptions} [opts]
 * @returns {AstVerdict}
 */
function checkAstCode(code, opts) {
  const mode = opts && opts.mode === "code_exec" ? "code_exec" : "repl";
  const isCodeExec = mode === "code_exec";
  const formatRefusal = isCodeExec ? codeExecRefusalMessage : replRefusalMessage;

  if (typeof code !== "string" || code.length === 0) {
    if (isCodeExec) {
      /** @type {AstViolations} */
      const violations = [{ kind: "code-exec-missing", command: null }];
      return { block: true, violations, reason: formatRefusal(violations) };
    }
    return { block: false, violations: [], reason: "" };
  }

  if (isCodeExec) {
    const maxBytes = opts && typeof opts.maxBytes === "number" ? opts.maxBytes : DEFAULT_CODE_EXEC_MAX_BYTES;
    const byteLen = Buffer.byteLength(code, "utf8");
    if (byteLen > maxBytes) {
      /** @type {AstViolations} */
      const violations = [{ kind: "code-exec-size", command: null, maxBytes, actualBytes: byteLen }];
      return { block: true, violations, reason: formatRefusal(violations) };
    }
  }

  const acorn = opts && Object.prototype.hasOwnProperty.call(opts, "acorn") ? opts.acorn : loadAcorn();
  if (!acorn) {
    /** @type {AstViolations} */
    const violations = [{ kind: isCodeExec ? "unparseable-code-exec" : "unparseable-repl", command: null }];
    return { block: true, violations, reason: formatRefusal(violations) };
  }

  /** @type {import("acorn").Program} */
  let ast;
  try {
    ast = acorn.parse(code, {
      ecmaVersion: "latest",
      sourceType: "module",
      allowReturnOutsideFunction: true,
      allowAwaitOutsideFunction: true,
      allowImportExportEverywhere: true,
      allowSuperOutsideMethod: true,
    });
  } catch {
    /** @type {AstViolations} */
    const violations = [{ kind: isCodeExec ? "unparseable-code-exec" : "unparseable-repl", command: null }];
    return { block: true, violations, reason: formatRefusal(violations) };
  }

  /** @type {ReturnType<typeof findAstApiViolation>} */
  let result;
  try {
    result = findAstApiViolation(ast, mode);
  } catch {
    /** @type {AstViolations} */
    const violations = [{ kind: isCodeExec ? "unparseable-code-exec" : "unparseable-repl", command: null }];
    return { block: true, violations, reason: formatRefusal(violations) };
  }

  if (result.violation) {
    /** @type {AstViolations} */
    const violations = [result.violation];
    return { block: true, violations, reason: formatRefusal(violations) };
  }

  if (opts && typeof opts.checkStringLiteral === "function") {
    for (const literal of result.strings) {
      const verdict = opts.checkStringLiteral(literal);
      if (verdict && verdict.block) return verdict;
    }
  }

  return { block: false, violations: [], reason: "" };
}

module.exports = {
  loadAcorn,
  findAstApiViolation,
  checkAstCode,
  replRefusalMessage,
  codeExecRefusalMessage,
  DANGEROUS_REPL_GLOBALS,
  DANGEROUS_CODE_EXEC_GLOBALS,
  DANGEROUS_CODE_EXEC_PROPERTIES,
  DEFAULT_CODE_EXEC_MAX_BYTES,
};
