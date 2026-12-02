import { describe, expect, it } from "vitest";
import { runJudge } from "../analyze/judge.js";

const node = (code: string) => [process.execPath, "-e", code];

describe("runJudge", () => {
  it("stdin を渡し、stdout・stderr・終了コードを受け取る", async () => {
    const run = await runJudge(
      node(
        'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{console.log(s.toUpperCase());console.error("診断");process.exitCode=3})',
      ),
      "abc",
      10_000,
    );
    expect(run).toMatchObject({ stdout: "ABC\n", stderr: "診断\n", exitCode: 3, timedOut: false });
    expect(run.error).toBeUndefined();
    expect(run.durationMs).toBeGreaterThanOrEqual(0);
  });

  it("時間内に終わらなければ止める", async () => {
    const run = await runJudge(node("setTimeout(() => {}, 60000)"), "", 300);
    expect(run.timedOut).toBe(true);
    expect(run.exitCode).toBeNull();
    expect(run.durationMs).toBeLessThan(5000);
  });

  it("起動できないコマンドは、理由を返す", async () => {
    const run = await runJudge(["/nonexistent/judge-command"], "", 1000);
    expect(run.exitCode).toBeNull();
    expect(run.error).toMatch(/起動できなかった/);
    expect((await runJudge([], "", 1000)).error).toBe("判定役のコマンドが空");
  });

  it("入力を読まずに終わる判定役でも落ちない", async () => {
    const run = await runJudge(node("process.exit(0)"), "x".repeat(1_000_000), 10_000);
    expect(run.exitCode).toBe(0);
  });

  it("空の作業ディレクトリで動かし、終わったら消す", async () => {
    const run = await runJudge(
      node('console.log(JSON.stringify({cwd:process.cwd(),files:require("fs").readdirSync(".")}))'),
      "",
      10_000,
    );
    const { cwd, files } = JSON.parse(run.stdout) as { cwd: string; files: string[] };
    expect(files).toEqual([]);
    expect(cwd).not.toBe(process.cwd());
    const { existsSync } = await import("node:fs");
    expect(existsSync(cwd)).toBe(false);
  });

  it("決めた環境変数だけを渡す(秘密は渡さない)", async () => {
    process.env.NTD_TEST_SECRET = "nsec1secret";
    try {
      const run = await runJudge(
        node("console.log(JSON.stringify(Object.keys(process.env)))"),
        "",
        10_000,
      );
      const names = JSON.parse(run.stdout) as string[];
      expect(names).not.toContain("NTD_TEST_SECRET");
      expect(names).toContain("PATH");
      const allowed = [
        "PATH",
        "HOME",
        "USER",
        "LOGNAME",
        "LANG",
        "LC_ALL",
        "TZ",
        "TMPDIR",
        "XDG_RUNTIME_DIR",
        "DBUS_SESSION_BUS_ADDRESS",
      ];
      // macOS は子プロセスに __CF_USER_TEXT_ENCODING を足すことがある。
      expect(names.filter((name) => !allowed.includes(name) && !name.startsWith("__"))).toEqual([]);
    } finally {
      delete process.env.NTD_TEST_SECRET;
    }
  });
});
