import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

/**
 * 規則だけの偽の判定役を起動するコマンド。どの作業ディレクトリからでも動くよう、絶対パスで組む。
 * TypeScript のまま動かしているとき(tsx、テスト)は tsx を通し、ビルド後は node でそのまま動かす。
 */
export function ruleJudgeCommand(): string[] {
  const self = fileURLToPath(import.meta.url);
  if (!self.endsWith(".ts")) {
    return [process.execPath, join(dirname(self), "rule-judge.js")];
  }
  const tsxRoot = dirname(createRequire(import.meta.url).resolve("tsx/package.json"));
  const loader = pathToFileURL(join(tsxRoot, "dist", "loader.mjs")).href;
  return [process.execPath, "--import", loader, join(dirname(self), "rule-judge.ts")];
}
