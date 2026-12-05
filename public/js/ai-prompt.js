/**
 * "Copy the prompt" helper.
 *
 * Every AI surface in Daymark can hand the exact background + requirements +
 * the learner's own text to an external assistant, so the feature still works
 * when the in-app AI key is missing or the user prefers another model.
 */
import { L } from "./i18n.js";
import { escapeHTML, toast } from "./ui.js";

/** Clipboard with a textarea fallback for non-secure origins. */
export async function copyText(text) {
  const value = String(text || "");
  if (!value) return false;
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(value);
      return true;
    }
  } catch {
    /* fall through to the legacy path */
  }
  try {
    const area = document.createElement("textarea");
    area.value = value;
    area.setAttribute("readonly", "");
    area.style.position = "fixed";
    area.style.opacity = "0";
    document.body.appendChild(area);
    area.select();
    const ok = document.execCommand("copy");
    document.body.removeChild(area);
    return ok;
  } catch {
    return false;
  }
}

/**
 * Build the block that gets pasted into an external AI.
 * Sections are labelled so the outside model has the same context we do.
 */
export function buildPrompt({ task, background, requirements, content, language = "English" }) {
  const lines = [];
  lines.push(`# ${task || L("Daymark task", "Daymark 任务")}`);
  if (background) lines.push(`\n## Background\n${background}`);
  if (requirements) lines.push(`\n## Requirements\n${requirements}`);
  if (content) lines.push(`\n## My content\n${content}`);
  lines.push(`\n## Output\nAnswer in ${language}.`);
  return lines.join("\n");
}

export async function copyPrompt(payload, { quiet = false } = {}) {
  const ok = await copyText(buildPrompt(payload));
  if (!quiet) {
    toast(
      ok
        ? L("Prompt copied. Paste it into any AI you like.", "提示词已复制，可以粘贴到任意 AI 里。")
        : L("Could not copy. Select the text instead.", "复制失败，请手动选择文本。"),
      { type: ok ? "success" : "error" }
    );
  }
  return ok;
}

/** Small button markup shared by the AI surfaces. */
export function copyPromptButton({ id = "copy-ai-prompt", label = "" } = {}) {
  return `<button class="btn btn--ghost btn--small ai-copy" type="button" id="${escapeHTML(id)}">${escapeHTML(
    label || L("Copy prompt for another AI", "复制提示词到外部 AI")
  )}</button>`;
}
