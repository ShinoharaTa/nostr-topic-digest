import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** 判定役を 1 回動かした結果。 */
export interface JudgeRun {
  readonly stdout: string;
  readonly stderr: string;
  /** 終了コード。起動できなかったときやシグナルで終わったときは null。 */
  readonly exitCode: number | null;
  readonly timedOut: boolean;
  readonly durationMs: number;
  /** 起動できなかった、出力が大きすぎた、などの理由。 */
  readonly error?: string;
}

/** 判定役に渡す環境変数。Bot の鍵や取り込み口の秘密を、判定役の側へ渡さないため、これ以外は渡さない。 */
const ENV_ALLOWLIST = [
  "PATH",
  "HOME",
  "USER",
  "LOGNAME",
  "LANG",
  "LC_ALL",
  "TZ",
  "TMPDIR",
  // ログイン情報を OS のキーリングから読む判定役(agy)のため。段階 0 の結果で見直す。
  "XDG_RUNTIME_DIR",
  "DBUS_SESSION_BUS_ADDRESS",
] as const;

/** stdout と stderr それぞれの上限。超えたら止める。 */
const MAX_OUTPUT_BYTES = 4 * 1024 * 1024;

/**
 * 判定役のコマンドを起動し、stdin に入力を渡して、stdout を受け取る。
 * シェルは通さない。作業ディレクトリは毎回作る空のディレクトリ(design.md 6.3 節)。
 */
export function runJudge(
  command: readonly string[],
  stdin: string,
  timeoutMs: number,
): Promise<JudgeRun> {
  const [program, ...args] = command;
  const started = Date.now();
  if (program === undefined) {
    return Promise.resolve({
      stdout: "",
      stderr: "",
      exitCode: null,
      timedOut: false,
      durationMs: 0,
      error: "判定役のコマンドが空",
    });
  }

  const cwd = mkdtempSync(join(tmpdir(), "ntd-judge-"));
  const env: Record<string, string> = {};
  for (const name of ENV_ALLOWLIST) {
    const value = process.env[name];
    if (value !== undefined) env[name] = value;
  }

  return new Promise((resolve) => {
    const child = spawn(program, args, { cwd, env, shell: false, stdio: ["pipe", "pipe", "pipe"] });
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    let outBytes = 0;
    let errBytes = 0;
    let timedOut = false;
    let failure: string | undefined;
    let settled = false;

    const finish = (exitCode: number | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      rmSync(cwd, { recursive: true, force: true });
      const run = {
        stdout: Buffer.concat(out).toString("utf8"),
        stderr: Buffer.concat(err).toString("utf8"),
        exitCode,
        timedOut,
        durationMs: Date.now() - started,
      };
      resolve(failure === undefined ? run : { ...run, error: failure });
    };
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, timeoutMs);

    child.stdout.on("data", (chunk: Buffer) => {
      outBytes += chunk.length;
      if (outBytes > MAX_OUTPUT_BYTES) {
        failure = `stdout が ${MAX_OUTPUT_BYTES} バイトを超えた`;
        child.kill("SIGKILL");
        return;
      }
      out.push(chunk);
    });
    child.stderr.on("data", (chunk: Buffer) => {
      errBytes += chunk.length;
      if (errBytes <= MAX_OUTPUT_BYTES) err.push(chunk);
    });
    child.on("error", (error) => {
      failure = `起動できなかった: ${error.message}`;
      finish(null);
    });
    child.on("close", (code) => finish(code));
    // 判定役が入力を読まずに終わっても、書き込みの失敗でこちらを落とさない。
    child.stdin.on("error", () => {});
    child.stdin.end(stdin);
  });
}
