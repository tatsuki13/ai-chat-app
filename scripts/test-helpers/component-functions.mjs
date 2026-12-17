import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";
import ts from "typescript";

// Exercise real callbacks while controlling browser state and asynchronous services.
export function componentFunctions(path, names, globals) {
  const source = ts.createSourceFile(path, readFileSync(path, "utf8"), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const found = [];
  function walk(node) {
    if (ts.isFunctionDeclaration(node) && names.includes(node.name?.text)) found.push(node.getText(source).replace(/^export\s+(?:default\s+)?/, ""));
    ts.forEachChild(node, walk);
  }
  walk(source);
  assert.equal(found.length, names.length);
  vm.createContext(globals);
  vm.runInContext(ts.transpileModule(found.join("\n"), {
    compilerOptions: { target: ts.ScriptTarget.ES2022 },
  }).outputText, globals);
  return globals;
}
