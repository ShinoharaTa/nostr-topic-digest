import { describe, expect, it } from "vitest";
import { guard } from "../pages/guard.js";
import {
  IpRuleError,
  ipAllowed,
  LOOPBACK_RULES,
  parseIp,
  parseIpRule,
  parseIpRules,
} from "../pages/ip.js";

describe("parseIp", () => {
  it("IPv4 と IPv6 を読む。IPv4 を IPv6 の形で書いたものは IPv4 として読む", () => {
    expect(parseIp("10.1.111.5")).toEqual({ family: 4, value: 0x0a016f05n });
    expect(parseIp("::1")).toEqual({ family: 6, value: 1n });
    expect(parseIp("2001:db8::1")).toEqual({ family: 6, value: (0x20010db8n << 96n) | 1n });
    expect(parseIp("::ffff:10.1.111.5")).toEqual({ family: 4, value: 0x0a016f05n });
    expect(parseIp("::FFFF:0a01:6f05")).toEqual({ family: 4, value: 0x0a016f05n });
    expect(parseIp("1:2:3:4:5:6:7:8")?.family).toBe(6);
  });

  it.each([
    "",
    "10.1.111",
    "10.1.111.256",
    "10.01.1.1",
    "1:2:3:4:5:6:7:8:9",
    "1::2::3",
    "fe80::1%en0",
    "x.example",
    "12345::",
  ])("読めないもの(%s)は null", (text) => {
    expect(parseIp(text)).toBeNull();
  });
});

describe("ipAllowed", () => {
  const rules = parseIpRules("203.0.113.7, 100.64.0.0/10\n2001:db8:1::/48");

  it("IP アドレスとアドレスの範囲で判定する", () => {
    expect(ipAllowed("203.0.113.7", rules)).toBe(true);
    expect(ipAllowed("203.0.113.8", rules)).toBe(false);
    expect(ipAllowed("100.127.255.255", rules)).toBe(true);
    expect(ipAllowed("100.128.0.0", rules)).toBe(false);
    expect(ipAllowed("2001:db8:1:ffff::1", rules)).toBe(true);
    expect(ipAllowed("2001:db8:2::1", rules)).toBe(false);
    expect(ipAllowed("::ffff:203.0.113.7", rules)).toBe(true);
  });

  it("IPv4 と IPv6 は混ぜない。読めないアドレスとアドレスのないものは入れない", () => {
    expect(ipAllowed("::1", parseIpRules("0.0.0.0/0"))).toBe(false);
    expect(ipAllowed("10.0.0.1", parseIpRules("::/0"))).toBe(false);
    expect(ipAllowed("not-an-ip", parseIpRules("0.0.0.0/0"))).toBe(false);
    expect(ipAllowed(null, parseIpRules("0.0.0.0/0"))).toBe(false);
    expect(ipAllowed(undefined, parseIpRules("0.0.0.0/0"))).toBe(false);
  });

  it("範囲の頭でない書き方(10.1.111.5/24)も、範囲として読む", () => {
    expect(parseIpRule("10.1.111.5/24")).toEqual({ family: 4, network: 0x0a016f00n, prefix: 24 });
    expect(ipAllowed("10.1.111.200", [parseIpRule("10.1.111.5/24")])).toBe(true);
  });

  it("この Mac 自身の一覧", () => {
    expect(ipAllowed("127.0.0.1", LOOPBACK_RULES)).toBe(true);
    expect(ipAllowed("::1", LOOPBACK_RULES)).toBe(true);
    expect(ipAllowed("10.0.0.1", LOOPBACK_RULES)).toBe(false);
  });

  it.each([
    "10.1.111",
    "10.0.0.0/33",
    "::/129",
    "10.0.0.0/8/1",
    "10.0.0.0/x",
    "::ffff:10.0.0.1",
    "example.com",
  ])("書き方の違う許可(%s)は誤りにする", (rule) => {
    expect(() => parseIpRule(rule)).toThrow(IpRuleError);
  });
});

describe("guard(Pages の前段の処理)", () => {
  const request = (ip: string | null) =>
    new Request("https://example.pages.dev/nostrasia-2026/", {
      headers: ip === null ? {} : { "CF-Connecting-IP": ip },
    });
  const ok = () => Promise.resolve(new Response("流れのページの本文", { status: 200 }));

  it("許可した IP アドレスの端末には、ページを返す", async () => {
    const response = await guard(request("203.0.113.7"), { ALLOWED_IPS: "203.0.113.7" }, ok);
    expect(response.status).toBe(200);
    expect(await response.text()).toBe("流れのページの本文");
  });

  it("許可していない端末、IP の分からない要求には 403 を返し、ページを出さない", async () => {
    for (const ip of ["203.0.113.8", null, "unknown"]) {
      let called = false;
      const response = await guard(request(ip), { ALLOWED_IPS: "203.0.113.7" }, () => {
        called = true;
        return ok();
      });
      expect(response.status).toBe(403);
      expect(called).toBe(false);
      expect(await response.text()).not.toContain("流れのページの本文");
      expect(response.headers.get("X-Robots-Tag")).toBe("noindex, nofollow");
    }
  });

  it("許可の一覧がないとき、書き方が違うときは、誰にも返さない", async () => {
    expect((await guard(request("203.0.113.7"), {}, ok)).status).toBe(403);
    expect((await guard(request("203.0.113.7"), { ALLOWED_IPS: " " }, ok)).status).toBe(403);
    const broken = await guard(request("203.0.113.7"), { ALLOWED_IPS: "203.0.113.7, x" }, ok);
    expect(broken.status).toBe(403);
    expect(await broken.text()).toContain("書き方が違う");
  });
});
