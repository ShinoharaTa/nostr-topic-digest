import { describe, expect, it } from "vitest";
import { formatTime } from "../cli/collect-report.js";
import { parseLocalTime } from "../cli/time.js";

describe("parseLocalTime", () => {
  it("マシンの時間帯の時刻として読む", () => {
    const ts = parseLocalTime("2026-11-29 08:00");
    expect(ts).not.toBeNull();
    // formatTime も同じ時間帯で出すので、往復すると元の時刻になる。
    expect(formatTime(ts as number)).toBe("11/29 08:00:00");
    expect(new Date((ts as number) * 1000).getFullYear()).toBe(2026);
  });

  it("日付と時刻のあいだは T でもよく、前後の空白は無視する", () => {
    expect(parseLocalTime(" 2026-11-29T08:00 ")).toBe(parseLocalTime("2026-11-29 08:00"));
  });

  it("1 時間違えば 3600 秒違う", () => {
    const a = parseLocalTime("2026-11-30 15:00") as number;
    const b = parseLocalTime("2026-11-30 16:00") as number;
    expect(b - a).toBe(3600);
  });

  it("形が違うもの、ありえない日時は null", () => {
    for (const text of [
      "",
      "2026-11-29",
      "08:00",
      "2026/11/29 08:00",
      "2026-11-29 8:00",
      "2026-13-01 00:00",
      "2026-11-31 00:00",
      "2026-11-29 24:00",
      "2026-11-29 08:60",
      "2026-11-29 08:00:00",
    ]) {
      expect(parseLocalTime(text), text).toBeNull();
    }
  });
});
