import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { buildFlow, type FlowInput } from "../flow/build.js";
import { renderFlowPage, renderPage, TEMPLATES_DIR } from "../flow/page.js";

const read = (name: string) => JSON.parse(readFileSync(`${TEMPLATES_DIR}/flow/${name}`, "utf8"));

describe("templates/flow の見本", () => {
  it("sample.json は、sample-input.json から組み立てたものと同じ", () => {
    expect(read("sample.json")).toEqual(buildFlow(read("sample-input.json") as FlowInput));
  });
});

describe("renderFlowPage", () => {
  const html = renderFlowPage(read("sample.json"));

  it("題、期間、数、帯グラフ、目次を出す。テンプレートのタグは残らない", () => {
    expect(html).toContain("<title>もくもく会 当日の流れ(見本)</title>");
    expect(html).toContain(
      '<p class="period">01/15 17:00〜18:00<span class="sep">·</span>取得元: 見本のデータ(作りものの投稿)</p>',
    );
    expect(html).toContain("<dt>最初に見せる投稿</dt><dd>17<small>件</small></dd>");
    expect(html.match(/<a class="bar" /g)).toHaveLength(6);
    expect(html).toContain(
      '<li class="is-together"><a href="#m-1800001320"><span class="num">2</span><span class="tt">17:22</span><span class="ti">クイズ大会</span>',
    );
    expect(html).not.toMatch(/\{\{|\}\}/);
  });

  it("レーンと出どころの絞り込みを、スクリプトなしで出す(ほかの投稿は最初は隠す)", () => {
    expect(html).toContain('<input type="checkbox" id="f-lane-talk" checked>');
    expect(html).toContain('<input type="checkbox" id="f-kind-tagged" checked>');
    expect(html).toContain('<input type="checkbox" id="f-kind-other"><label for="f-kind-other"');
    expect(html).toContain(
      'main:has(#f-lane-talk:not(:checked)) .post[data-lane="talk"] { display: none; }',
    );
    expect(html).toContain(
      'main:has(#f-kind-other:not(:checked)) .post[data-kind="other"] { display: none; }',
    );
    expect(html).toContain("main:has(#f-bot:checked) .post[data-bot] { display: none; }");
    expect(html).toContain("main:not(:has(#f-kind-other:checked)) .row.quiet { display: none; }");
  });

  it("分かれている時間と交わっている時間を並べ、境目に寄る線と分かれる線を引く", () => {
    expect(html.match(/<section class="split"/g)).toHaveLength(2);
    expect(html.match(/<section class="together"/g)).toHaveLength(1);
    expect(html).toContain("<h2>クイズ大会</h2>");
    expect(html).toContain('<p class="knot-plan">予定 17:20 クイズ大会(2 分あと)</p>');
    expect(html).toContain('<p class="knot-terms"><span>クイズ</span><span>優勝</span></p>');
    expect(html.match(/<path d="M \S+ 0 C/g)).toHaveLength(8);
    expect(html).toContain('<span class="mk is-moment">場内の話題「スライド」 4 人</span>');
    expect(html).toContain('<span class="mk is-planned">予定 片付け</span>');
  });

  it("投稿に、レーン・出どころ・画像・ボットの印と、行の中での順番を付ける", () => {
    expect(html).toContain(
      '<article class="post" data-lane="talk" data-kind="tagged" style="--c: #257de0; --cd: #338ced; order: 1">',
    );
    expect(html).toContain('data-kind="other"');
    expect(html).toMatch(/<article class="post" data-lane="chat" data-kind="tagged" data-bot /);
    expect(html).toContain('<span class="name">まとめくん</span><span class="badge">bot</span>');
  });

  it("拾った理由と、目立たせる語を出す", () => {
    expect(html).toContain('<p class="why">場内の話題「スライド」</p>');
    expect(html).toContain(
      '<div class="body"><mark>スライド</mark>はここ <span class="link">slides.example.com/…</span> です</div>',
    );
  });

  it("本文の HTML は文字として出す。閲覧注意の投稿は中身を出さない", () => {
    expect(html).toContain("&lt;b&gt;太字&lt;/b&gt; と書いても太字にはならない");
    expect(html).not.toContain("<b>太字</b>");
    expect(html).toContain('<p class="cw">閲覧注意の投稿</p>');
    expect(html).not.toContain("閲覧注意の付いた投稿は中身を出さない");
  });

  it("名前を整えて出す。分からなければ公開鍵の先頭。アイコンがなければ頭文字", () => {
    expect(html).toContain('<span class="name">たぬき</span>');
    expect(html).toContain('<span class="name">01234567…</span>');
    expect(html).toContain('<div class="av" aria-hidden="true"><span>ね</span></div>');
  });

  it("スクリプトを動かさない指定を入れ、スクリプトを含まない", () => {
    expect(html).toContain(
      `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src https: http:; style-src 'unsafe-inline'">`,
    );
    expect(html).not.toMatch(/<script|onerror=|onload=|javascript:/i);
  });

  it("他人の文字列がどこに入っても、タグや属性として解釈されない", () => {
    const evil = `"><img src=x onerror=alert(1)><script>alert(2)</script>`;
    const data = buildFlow({
      title: evil,
      window: { from: 1_800_000_000, until: 1_800_000_600 },
      time_zone: "Asia/Tokyo",
      lanes: [{ id: "a", name: evil, default: true }],
      moments: [
        {
          from: 1_800_000_000,
          until: 1_800_000_200,
          title: evil,
          terms: [evil],
          people: 5,
          planned: { at: 1_800_000_000, title: evil },
          together: true,
        },
      ],
      schedule: [{ from: 1_800_000_000, until: 1_800_000_300, title: evil }],
      coverage: evil,
      note: evil,
      posts: [
        {
          at: 1_800_000_010,
          name: evil,
          lane: "a",
          kind: "picked",
          why: evil,
          marks: ["<img"],
          avatar: `https://x.example/a.png" onerror="alert(4)`,
          content: `${evil} https://x.example/a.png?"onerror="alert(3)`,
        },
      ],
    });
    const page = renderFlowPage(data);
    expect(page).not.toMatch(/<script|<img src=x/i);
    expect(page).not.toMatch(/onerror=alert\(1\)>/);
    // 画像は本文の 1 枚だけ(アイコンの URL は形が違うので捨てる)。URL は引用符の手前で切れる。
    expect(page.match(/<img /g)).toHaveLength(1);
    expect(page).toContain('<img src="https://x.example/a.png" alt=""');
    expect(page).toContain("<mark>&lt;img</mark>");
  });
});

describe("renderPage", () => {
  it("テンプレートの名前に、場所をたどる文字は使えない", () => {
    expect(() => renderPage("../flow", {})).toThrow(/テンプレートの名前/);
    expect(() => renderPage("flow/../../x", {})).toThrow(/テンプレートの名前/);
  });

  it("ないテンプレートは、名前を添えて誤りにする", () => {
    expect(() => renderPage("nothing", {})).toThrow(/テンプレート nothing がない/);
  });
});
