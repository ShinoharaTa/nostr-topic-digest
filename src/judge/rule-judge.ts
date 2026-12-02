/**
 * 規則だけの偽の判定役を、コマンドとして動かす入口。
 * stdin から入力の JSON を 1 個読み、stdout に出力の JSON を 1 個書く。
 */
import type { BucketInput } from "../analyze/contract.js";
import { ruleJudge } from "./rule.js";

const chunks: Buffer[] = [];
for await (const chunk of process.stdin) chunks.push(chunk as Buffer);

try {
  const input = JSON.parse(Buffer.concat(chunks).toString("utf8")) as BucketInput;
  process.stdout.write(`${JSON.stringify({ ...ruleJudge(input), meta: { model: "rule-v1" } })}\n`);
} catch (error) {
  console.error(`入力を読めない: ${(error as Error).message}`);
  process.exitCode = 1;
}
