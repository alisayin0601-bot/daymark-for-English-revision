/**
 * Feedback inbox.
 *
 * Visible to the site owner only (the server decides via `isAdmin`, and RLS
 * decides what rows actually come back). Regular users never see this page in
 * the navigation.
 */
import { api } from "../api.js";
import { L } from "../i18n.js";
import { icon } from "../icons.js";
import { escapeHTML } from "../ui.js";

function itemHTML(item, index) {
  const when = item.updatedAt ? new Date(item.updatedAt) : null;
  const label = when && !Number.isNaN(when.getTime()) ? when.toLocaleString() : "";
  return `<article class="feedback-item">
    <header class="feedback-item__head">
      <span class="feedback-item__index">${index + 1}</span>
      <div>
        <strong>${escapeHTML(item.userLabel || item.author || L("Unknown learner", "未知用户"))}</strong>
        <span class="feedback-item__meta">${escapeHTML(item.level || "")} · ${escapeHTML(item.page || "")} · ${escapeHTML(label)}</span>
      </div>
      <span class="feedback-item__mood">${escapeHTML(item.mood || "neutral")}</span>
    </header>
    <p class="feedback-item__body">${escapeHTML(item.message || "")}</p>
  </article>`;
}

function pageHTML(data) {
  const items = data.items || [];
  const notice = data.cloud === false
    ? `<div class="feedback-note">${icon("info", 15)} ${L(
        "Supabase is not connected, so nothing can be listed right now.",
        "Supabase 未连接，暂时读不到反馈。"
      )}</div>`
    : "";
  return `<div class="page-enter feedback-inbox">
    <header class="page-heading">
      <div class="page-heading__copy">
        <p class="eyebrow">${L("Owner only", "仅站长可见")}</p>
        <h1>${L("Feedback inbox", "反馈收件箱")}</h1>
        <p>${L("Everything learners send from the word review screen.", "从背单词页发来的所有反馈。")}</p>
      </div>
      <div class="page-heading__actions">
        <button class="btn btn--ghost btn--small" type="button" data-reload-feedback>${icon("refresh", 14)} ${L("Reload", "刷新")}</button>
      </div>
    </header>
    ${notice}
    ${items.length
      ? `<div class="feedback-list">${items.map(itemHTML).join("")}</div>`
      : `<div class="empty-state"><div class="empty-state__art">${icon("mail", 26)}</div><h3>${L(
          "No feedback yet",
          "还没有反馈"
        )}</h3><p>${L(
          "Messages appear here as soon as someone sends one from the word review screen.",
          "有人在背单词页提交后，这里就会出现。"
        )}</p></div>`}
  </div>`;
}

export async function renderFeedbackInbox(root, { signal } = {}) {
  root.innerHTML = `<div class="page-loading"><div class="skeleton-line skeleton-line--heading"></div><div class="skeleton-card" style="margin-top:22px;min-height:200px"></div></div>`;
  async function load() {
    try {
      const data = await api.get("/api/feedback/inbox", { signal });
      root.innerHTML = pageHTML(data);
      root.querySelector("[data-reload-feedback]")?.addEventListener("click", load);
    } catch (error) {
      if (error.name === "AbortError") return;
      root.innerHTML = `<div class="fatal-view"><p class="eyebrow">${L("Failed", "加载失败")}</p><h1>${L(
        "Could not load feedback.",
        "反馈加载失败。"
      )}</h1><p>${escapeHTML(error.message)}</p></div>`;
    }
  }
  await load();
  return () => {};
}
