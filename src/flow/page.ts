import { existsSync, readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { renderTemplate, TemplateError } from "../template/render.js";
import type { FlowData } from "./build.js";

/** リポジトリの templates/ の場所。 */
export const TEMPLATES_DIR = fileURLToPath(new URL("../../templates/", import.meta.url));

/**
 * テンプレート(templates/<名前>/)でページを描く。
 * page.html が本体。同じ場所にあるほかのファイル(.json 以外)は {{> ファイル名}} で差し込める。
 */
export function renderPage(
  templateName: string,
  data: unknown,
  templatesDir = TEMPLATES_DIR,
): string {
  if (!/^[a-z0-9][a-z0-9_-]*$/.test(templateName)) {
    throw new TemplateError(
      `テンプレートの名前は英小文字・数字・ハイフン・下線で書く(${templateName} は使えない)`,
    );
  }
  const dir = `${templatesDir}/${templateName}`;
  if (!existsSync(`${dir}/page.html`)) {
    throw new TemplateError(
      `テンプレート ${templateName} がない(templates/${templateName}/page.html)`,
    );
  }
  const partials: Record<string, string> = {};
  for (const file of readdirSync(dir)) {
    if (file === "page.html" || file.endsWith(".json")) continue;
    partials[file] = readFileSync(`${dir}/${file}`, "utf8");
  }
  return renderTemplate(readFileSync(`${dir}/page.html`, "utf8"), data, partials);
}

/** 流れのページを描く。 */
export function renderFlowPage(data: FlowData, templateName = "flow"): string {
  return renderPage(templateName, data);
}
