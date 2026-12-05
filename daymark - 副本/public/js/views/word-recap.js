/**
 * Weekly / monthly recap.
 *
 * Shows the words whose full memory cycle finished in the selected window and
 * turns them into a reading article — either with Daymark's own AI, or by
 * copying a ready-made prompt into any external assistant.
 */
import { api } from "../api.js";
import { copyPrompt } from "../ai-prompt.js";
import { L } from "../i18n.js";
import { icon } from "../icons.js";
import { escapeHTML, toast } from "../ui.js";

function chipHTML(word, index) {
  return `<span class="recap-chip" style="--i:${index}">
    <strong>${escapeHTML(word.word)}</strong>
    ${word.meaningZh ? `<span>${escapeHTML(word.meaningZh)}</span>` : ""}
  </span>`;
}

function pageHTML(range, data) {
  const words = data?.words || [];
  return `<div class="page-enter recap-page">
    <header class="page-heading">
      <div class="page-heading__copy">
        <p class="eyebrow">${L("Memory recap", "记忆回顾")}</p>
        <h1>${L("Words you finished", "已经记住的词")}</h1>
        <p>${L(
          "Every word below completed a full review cycle in this window. Turn them into a short article so they stay.",
          "下面每个词都走完了完整的复习周期。把它们变成一篇短文，记得更牢。"
        )}</p>
      </div>
      <div class="page-heading__actions recap-range" role="tablist">
        <button class="is-active" data-range="week" type="button">${L("This week", "本周")}</button>
        <button data-range="month" type="button">${L("This month", "本月")}</button>
      </div>
    </header>

    ${words.length
      ? `<div class="recap-count"><strong>${words.length}</strong> ${L("words in this window", "个词")}</div>
         <div class="recap-chips">${words.map(chipHTML).join("")}</div>`
      : `<div class="empty-state"><div class="empty-state__art">${icon("leaf", 26)}</div><h3>${L(
          "Nothing finished yet",
          "还没有完成的词"
        )}</h3><p>${L(
          "Words appear here once their memory cycle is complete.",
          "单词走完记忆周期后就会出现在这里。"
        )}</p><a class="btn btn--primary btn--small" href="/app/vocabulary" data-link>${L("Go to vocabulary", "去背单词")}</a></div>`}

    ${words.length
      ? `<section class="recap-actions">
          <div class="recap-actions__copy">
            <h2>${L("Turn them into an article", "生成一篇文章")}</h2>
            <p>${L(
              "Daymark will write a short passage that reuses every word, then save it as a new reading book.",
              "Daymark 会写一篇用上这些词的短文，并存成一本新的阅读书。"
            )}</p>
          </div>
          <div class="recap-actions__buttons">
            <button class="btn btn--primary" type="button" data-generate-recap>${icon("sparkles", 16)} ${L(
              "Generate with AI",
              "用 AI 生成"
            )}</button>
            <button class="btn btn--ghost" type="button" data-copy-recap-prompt>${icon("copy", 15)} ${L(
              "Copy prompt for another AI",
              "复制提示词到外部 AI"
            )}</button>
          </div>
        </section>`
      : ""}
  </div>`;
}

export async function renderWordRecap(root, { signal } = {}) {
  let range = localStorage.getItem("daymark-recap-range") || "week";
  let data = null;

  root.innerHTML = `<div class="page-loading"><div class="skeleton-line skeleton-line--heading"></div><div class="skeleton-card" style="margin-top:22px;min-height:220px"></div></div>`;

  function paint() {
    root.innerHTML = pageHTML(range, data);
    root.querySelectorAll("[data-range]").forEach((button) => {
      button.classList.toggle("is-active", button.dataset.range === range);
      button.addEventListener("click", async () => {
        range = button.dataset.range;
        localStorage.setItem("daymark-recap-range", range);
        await load();
      });
    });
    root.querySelector("[data-generate-recap]")?.addEventListener("click", generate);
    root.querySelector("[data-copy-recap-prompt]")?.addEventListener("click", copyRecapPrompt);
  }

  async function load() {
    try {
      data = await api.get(`/api/vocabulary/completed?range=${range}`, { signal });
      paint();
    } catch (error) {
      if (error.name === "AbortError") return;
      root.innerHTML = `<div class="fatal-view"><p class="eyebrow">${L("Failed", "加载失败")}</p><h1>${L(
        "Could not load your recap.",
        "回顾加载失败。"
      )}</h1><p>${escapeHTML(error.message)}</p></div>`;
    }
  }

  function copyRecapPrompt() {
    const words = (data?.words || []).map((word) => word.word);
    copyPrompt({
      task: L("Write a reading passage from my vocabulary", "用我的单词写一篇阅读短文"),
      background: L(
        `I am an IELTS learner at band ${data?.level || "6-7"}. I have just finished the memory cycle for ${words.length} words.`,
        `我是目标分数 ${data?.level || "6-7"} 的雅思考生，刚完成了 ${words.length} 个单词的记忆周期。`
      ),
      requirements: L(
        "Write 180–260 words in 3–4 paragraphs using British spelling. Every listed word must appear at least once, used naturally. Then add 3 comprehension questions with answers.",
        "写 180–260 词的短文，3–4 段，英式拼写。每个词至少自然出现一次，最后给 3 道理解题和答案。"
      ),
      content: words.join(", ")
    });
  }

  async function generate() {
    const button = root.querySelector("[data-generate-recap]");
    if (button) {
      button.disabled = true;
      button.dataset.original = button.innerHTML;
      button.innerHTML = `${icon("refresh", 15)} ${L("Writing…", "生成中…")}`;
    }
    try {
      const result = await api.post("/api/vocabulary/recap-article", { range });
      toast(
        L(
          `Article saved to “${result.book?.name || "a new book"}”.`,
          `文章已存进「${result.book?.name || "新阅读书"}」。`
        ),
        { type: "success" }
      );
      if (result.source !== "ai") {
        toast(L("AI was unavailable, so a template was used instead.", "AI 暂不可用，已使用模板生成。"), {
          type: "error"
        });
      }
    } catch (error) {
      toast(error.message, { type: "error" });
    } finally {
      if (button) {
        button.disabled = false;
        if (button.dataset.original) button.innerHTML = button.dataset.original;
      }
    }
  }

  await load();
  return () => {};
}
