import fs from "node:fs";
import path from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";

const SRC_ROOT = path.resolve(__dirname, "..");
const HOOK_RE = /^use[A-Z]/;

function walkSourceFiles(dir: string, out: string[] = []): string[] {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === "tests" || entry.name === "__tests__" || entry.name === "node_modules") continue;
      walkSourceFiles(full, out);
    } else if (full.endsWith(".tsx") || full.endsWith(".ts")) {
      out.push(full);
    }
  }
  return out;
}

describe("React Rules of Hooks static AST guard (prevents Minified React Error #310)", () => {
  it("has zero React hook calls after an early return or inside conditionals/loops across all src/ components and hooks", () => {
    const files = walkSourceFiles(SRC_ROOT);
    expect(files.length).toBeGreaterThan(20);

    const violations: string[] = [];

    for (const file of files) {
      const code = fs.readFileSync(file, "utf8");
      const sf = ts.createSourceFile(
        file,
        code,
        ts.ScriptTarget.Latest,
        true,
        file.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS
      );

      const checkBlock = (block: ts.Block, fnName: string) => {
        let seenReturn = false;
        let returnLine = -1;

        const hasReturn = (node: ts.Node): boolean => {
          if (ts.isFunctionLike(node)) return false;
          if (ts.isReturnStatement(node)) return true;
          let found = false;
          ts.forEachChild(node, (child) => {
            if (!found && hasReturn(child)) found = true;
          });
          return found;
        };

        const scanHooks = (node: ts.Node, insideCond: boolean) => {
          if (ts.isFunctionLike(node)) return;
          if (ts.isCallExpression(node)) {
            const expr = node.expression;
            let name = "";
            if (ts.isIdentifier(expr)) {
              name = expr.text;
            } else if (ts.isPropertyAccessExpression(expr) && expr.expression.getText(sf) === "React") {
              name = expr.name.text;
            }
            if (HOOK_RE.test(name)) {
              const line = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
              const rel = path.relative(SRC_ROOT, file).replace(/\\/g, "/");
              if (seenReturn) {
                violations.push(`AFTER_RETURN ${rel}:${line} (${fnName}) calls ${name}() after return at line ${returnLine}`);
              } else if (insideCond) {
                violations.push(`CONDITIONAL_HOOK ${rel}:${line} (${fnName}) calls ${name}() inside branch/loop`);
              }
            }
          }
          const nextCond =
            insideCond ||
            ts.isIfStatement(node) ||
            ts.isConditionalExpression(node) ||
            ts.isForStatement(node) ||
            ts.isWhileStatement(node) ||
            ts.isForOfStatement(node) ||
            ts.isForInStatement(node) ||
            ts.isSwitchStatement(node) ||
            (ts.isBinaryExpression(node) &&
              (node.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken ||
                node.operatorToken.kind === ts.SyntaxKind.BarBarToken));
          ts.forEachChild(node, (child) => scanHooks(child, nextCond));
        };

        for (const stmt of block.statements) {
          scanHooks(stmt, false);
          if (!seenReturn && hasReturn(stmt)) {
            seenReturn = true;
            returnLine = sf.getLineAndCharacterOfPosition(stmt.getStart(sf)).line + 1;
          }
        }
      };

      const visit = (node: ts.Node) => {
        if (
          (ts.isFunctionDeclaration(node) || ts.isArrowFunction(node) || ts.isFunctionExpression(node)) &&
          node.body &&
          ts.isBlock(node.body)
        ) {
          let fnName = node.name?.text || "";
          if (!fnName && ts.isVariableDeclaration(node.parent) && ts.isIdentifier(node.parent.name)) {
            fnName = node.parent.name.text;
          }
          if (/^[A-Z]/.test(fnName) || HOOK_RE.test(fnName)) {
            checkBlock(node.body, fnName);
          }
        }
        ts.forEachChild(node, visit);
      };

      visit(sf);
    }

    expect(violations).toEqual([]);
  });
});
