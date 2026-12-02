/**
 * テンプレートの描画(design.md 9 章)。記法は、値の埋め込みと繰り返しだけ。
 *
 *   {{name}}                 値を埋め込む。必ず HTML の特殊文字を置き換える
 *   {{#name}}…{{/name}}      配列なら要素ごとに繰り返す。それ以外は、値があるときだけ出す
 *   {{^name}}…{{/name}}      値がないとき(空の配列を含む)だけ出す
 *   {{> file}}               テンプレートに付いている別ファイルを、その場に差し込む
 *   {{! 説明 }}              何も出さない
 *
 * 置き換えずに埋め込む書き方({{{name}}} と {{& name}})は使えない。
 * 投稿の本文や名前は他人が書いた文字列なので、テンプレートがどう書かれていても、
 * データが HTML として解釈されることがないようにするため。
 */

export class TemplateError extends Error {}

type Node =
  | { readonly type: "text"; readonly text: string }
  | { readonly type: "value"; readonly name: string }
  | { readonly type: "partial"; readonly name: string }
  | {
      readonly type: "section";
      readonly name: string;
      readonly inverted: boolean;
      readonly children: Node[];
    };

const TAG = /\{\{\s*([#^/>!&]?)\s*([^{}]*?)\s*\}\}/g;

/** 差し込み(partial)の入れ子の上限。互いに差し込み合うテンプレートで止まらなくなるのを防ぐ。 */
const MAX_PARTIAL_DEPTH = 8;

function parse(template: string): Node[] {
  if (template.includes("{{{")) {
    throw new TemplateError("{{{ }}} は使えない(値は必ず置き換えて埋め込む)");
  }
  const root: Node[] = [];
  const stack: { name: string; children: Node[] }[] = [{ name: "", children: root }];
  const top = () => stack.at(-1) as { name: string; children: Node[] };
  let last = 0;
  for (const match of template.matchAll(TAG)) {
    const [whole, kind, name = ""] = match;
    if (match.index > last)
      top().children.push({ type: "text", text: template.slice(last, match.index) });
    last = match.index + whole.length;
    if (kind === "!") continue;
    if (name === "") throw new TemplateError(`名前のないタグがある: ${whole}`);
    if (kind === "&") throw new TemplateError("{{& }} は使えない(値は必ず置き換えて埋め込む)");
    if (kind === "#" || kind === "^") {
      const children: Node[] = [];
      top().children.push({ type: "section", name, inverted: kind === "^", children });
      stack.push({ name, children });
    } else if (kind === "/") {
      if (stack.length === 1 || top().name !== name) {
        throw new TemplateError(`{{/${name}}} に対応する開始がない`);
      }
      stack.pop();
    } else if (kind === ">") {
      top().children.push({ type: "partial", name });
    } else {
      top().children.push({ type: "value", name });
    }
  }
  if (stack.length > 1) throw new TemplateError(`{{#${top().name}}} が閉じていない`);
  if (last < template.length) root.push({ type: "text", text: template.slice(last) });
  return root;
}

const ESCAPES: Record<string, string> = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&#39;",
};

export function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, (char) => ESCAPES[char] as string);
}

/** 内側の文脈から順に name を探す。「.」はいまの要素そのもの。「a.b」は a の中の b。 */
function lookup(contexts: readonly unknown[], name: string): unknown {
  if (name === ".") return contexts.at(-1);
  const [head, ...rest] = name.split(".");
  for (let i = contexts.length - 1; i >= 0; i--) {
    const context = contexts[i];
    if (typeof context !== "object" || context === null || Array.isArray(context)) continue;
    if (!Object.hasOwn(context, head as string)) continue;
    let value: unknown = (context as Record<string, unknown>)[head as string];
    for (const key of rest) {
      if (typeof value !== "object" || value === null || !Object.hasOwn(value, key))
        return undefined;
      value = (value as Record<string, unknown>)[key];
    }
    return value;
  }
  return undefined;
}

function isEmpty(value: unknown): boolean {
  return (
    value === undefined ||
    value === null ||
    value === false ||
    value === "" ||
    (Array.isArray(value) && value.length === 0)
  );
}

function renderNodes(
  nodes: readonly Node[],
  contexts: readonly unknown[],
  partials: Readonly<Record<string, string>>,
  depth: number,
): string {
  let out = "";
  for (const node of nodes) {
    if (node.type === "text") {
      out += node.text;
    } else if (node.type === "value") {
      const value = lookup(contexts, node.name);
      // 関数や入れ子の値は埋め込まない(文字列・数・真偽だけ)。
      if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
        out += escapeHtml(String(value));
      }
    } else if (node.type === "partial") {
      const partial = partials[node.name];
      if (partial === undefined) throw new TemplateError(`差し込むファイル ${node.name} がない`);
      if (depth >= MAX_PARTIAL_DEPTH) {
        throw new TemplateError(`差し込みが ${MAX_PARTIAL_DEPTH} 段を超えた(${node.name})`);
      }
      out += renderNodes(parse(partial), contexts, partials, depth + 1);
    } else {
      const value = lookup(contexts, node.name);
      if (node.inverted) {
        if (isEmpty(value)) out += renderNodes(node.children, contexts, partials, depth);
      } else if (Array.isArray(value)) {
        for (const item of value)
          out += renderNodes(node.children, [...contexts, item], partials, depth);
      } else if (!isEmpty(value)) {
        const inner = typeof value === "object" ? [...contexts, value] : contexts;
        out += renderNodes(node.children, inner, partials, depth);
      }
    }
  }
  return out;
}

/**
 * template に data を埋め込んだ文字列を返す。
 * partials は、{{> 名前}} で差し込めるファイルの中身(テンプレートに付いているもの。データではない)。
 */
export function renderTemplate(
  template: string,
  data: unknown,
  partials: Readonly<Record<string, string>> = {},
): string {
  return renderNodes(parse(template), [data], partials, 0);
}
