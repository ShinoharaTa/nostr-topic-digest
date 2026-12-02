import { describe, expect, it } from "vitest";
import { escapeHtml, renderTemplate, TemplateError } from "../template/render.js";

describe("renderTemplate: 値の埋め込み", () => {
  it("値を埋め込む。ない値は空になる", () => {
    expect(renderTemplate("<h1>{{ title }}</h1>{{none}}", { title: "今週の話題" })).toBe(
      "<h1>今週の話題</h1>",
    );
    expect(renderTemplate("{{n}} 件 {{ok}}", { n: 3, ok: true })).toBe("3 件 true");
    expect(renderTemplate("{{a.b.c}}/{{a.x.y}}", { a: { b: { c: "深い" } } })).toBe("深い/");
  });

  it("HTML の特殊文字を必ず置き換える", () => {
    const text = `<script>alert("x")</script> & 'y'`;
    expect(renderTemplate("<p>{{text}}</p>", { text })).toBe(
      "<p>&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt; &amp; &#39;y&#39;</p>",
    );
    expect(renderTemplate('<img src="{{url}}">', { url: '" onerror="alert(1)' })).toBe(
      '<img src="&quot; onerror=&quot;alert(1)">',
    );
  });

  it("データの中の {{ }} は、テンプレートとして解釈しない", () => {
    expect(renderTemplate("{{text}}", { text: "{{secret}} {{> style.css}}", secret: "漏れ" })).toBe(
      "{{secret}} {{&gt; style.css}}",
    );
  });

  it("配列やオブジェクト、関数は埋め込まない", () => {
    expect(
      renderTemplate("[{{list}}][{{obj}}][{{fn}}]", { list: [1], obj: { a: 1 }, fn: () => "x" }),
    ).toBe("[][][]");
  });

  it("置き換えずに埋め込む書き方は使えない", () => {
    expect(() => renderTemplate("{{{text}}}", { text: "x" })).toThrow(TemplateError);
    expect(() => renderTemplate("{{& text}}", { text: "x" })).toThrow(/使えない/);
  });
});

describe("renderTemplate: 繰り返しと出し分け", () => {
  it("配列は要素ごとに繰り返す。外側の値も見える", () => {
    const data = {
      unit: "件",
      lanes: [
        { name: "交流", n: 2 },
        { name: "発表", n: 5 },
      ],
    };
    expect(renderTemplate("{{#lanes}}{{name}}:{{n}}{{unit}} {{/lanes}}", data)).toBe(
      "交流:2件 発表:5件 ",
    );
  });

  it("文字列の配列は {{.}} で要素を出す", () => {
    expect(renderTemplate("{{#tags}}#{{.}} {{/tags}}", { tags: ["a", "<b>"] })).toBe(
      "#a #&lt;b&gt; ",
    );
  });

  it("入れ子の繰り返しでは、内側の名前が先に当たる", () => {
    const data = { name: "外", rows: [{ name: "行", cells: [{ name: "セル" }, {}] }] };
    expect(renderTemplate("{{#rows}}{{#cells}}[{{name}}]{{/cells}}{{/rows}}", data)).toBe(
      "[セル][行]",
    );
  });

  it("値があるときだけ出す、ないときだけ出す", () => {
    const template = "{{#warning}}閲覧注意{{/warning}}{{^warning}}{{text}}{{/warning}}";
    expect(renderTemplate(template, { warning: true, text: "本文" })).toBe("閲覧注意");
    expect(renderTemplate(template, { warning: false, text: "本文" })).toBe("本文");
    expect(renderTemplate("{{^posts}}投稿なし{{/posts}}", { posts: [] })).toBe("投稿なし");
    expect(renderTemplate("{{#title}}<h2>{{title}}</h2>{{/title}}", { title: "" })).toBe("");
  });

  it("オブジェクトは 1 回だけ出し、その中の値が見える", () => {
    expect(
      renderTemplate("{{#window}}{{from}}〜{{until}}{{/window}}", {
        window: { from: 1, until: 2 },
      }),
    ).toBe("1〜2");
  });

  it("説明のタグは何も出さない", () => {
    expect(renderTemplate("a{{! ここは説明 }}b", {})).toBe("ab");
  });

  it("閉じていない、対応していないタグは誤りにする", () => {
    expect(() => renderTemplate("{{#a}}x", {})).toThrow(/閉じていない/);
    expect(() => renderTemplate("x{{/a}}", {})).toThrow(/対応する開始がない/);
    expect(() => renderTemplate("{{#a}}{{#b}}{{/a}}{{/b}}", {})).toThrow(TemplateError);
    expect(() => renderTemplate("{{ }}", {})).toThrow(/名前のないタグ/);
  });

  it("__proto__ のような、データに元からない名前は値にならない", () => {
    expect(renderTemplate("[{{constructor}}][{{__proto__}}][{{toString}}]", {})).toBe("[][][]");
  });
});

describe("renderTemplate: 差し込み", () => {
  it("別ファイルを差し込み、いまの文脈で描く", () => {
    const partials = { "post.html": "<p>{{name}}: {{text}}</p>" };
    const data = {
      posts: [
        { name: "a", text: "1" },
        { name: "b", text: "<2>" },
      ],
    };
    expect(renderTemplate("{{#posts}}{{> post.html}}{{/posts}}", data, partials)).toBe(
      "<p>a: 1</p><p>b: &lt;2&gt;</p>",
    );
  });

  it("差し込むファイルの中身は置き換えない(スタイルシートなど)", () => {
    expect(
      renderTemplate(
        "<style>{{> style.css}}</style>",
        {},
        { "style.css": "a > b { color: red; }" },
      ),
    ).toBe("<style>a > b { color: red; }</style>");
  });

  it("ないファイル、止まらない差し込みは誤りにする", () => {
    expect(() => renderTemplate("{{> none.html}}", {})).toThrow(/none\.html がない/);
    expect(() => renderTemplate("{{> a}}", {}, { a: "{{> a}}" })).toThrow(/段を超えた/);
  });
});

describe("escapeHtml", () => {
  it("5 つの特殊文字を置き換える", () => {
    expect(escapeHtml(`&<>"'`)).toBe("&amp;&lt;&gt;&quot;&#39;");
  });
});
