/**
 * Daily study reminder.
 *
 * No email and no push service: the app shows an in-app banner when it is open,
 * and asks the browser for a system notification if the learner allows one.
 * That keeps it free and works on Railway without any extra dependency.
 *
 * Honest limits: a closed browser cannot fire a timer, and on iOS the site must
 * be added to the Home Screen before notifications are allowed.
 */
import { api } from "./api.js";
import { L } from "./i18n.js";
import { icon } from "./icons.js";
import { store } from "./store.js";

const STORAGE_KEY = "daymark-reminder-fired";
const CHECK_INTERVAL = 60_000;

let checkTimer = null;
let bannerEl = null;
let cached = null;

export function notificationSupported() {
  return typeof window !== "undefined" && "Notification" in window;
}

export function notificationPermission() {
  if (!notificationSupported()) return "unsupported";
  return Notification.permission;
}

export async function requestNotificationPermission() {
  if (!notificationSupported()) return "unsupported";
  if (Notification.permission === "granted" || Notification.permission === "denied") {
    return Notification.permission;
  }
  try {
    return await Notification.requestPermission();
  } catch {
    return Notification.permission || "denied";
  }
}

export async function loadReminder() {
  try {
    const data = await api.get("/api/reminder");
    cached = data.reminder || null;
    return cached;
  } catch {
    return cached;
  }
}

export async function saveReminder(patch) {
  const data = await api.patch("/api/reminder", patch);
  cached = data.reminder || cached;
  return cached;
}

function todayKey() {
  const now = new Date();
  const month = String(now.getMonth() + 1).padStart(2, "0");
  const day = String(now.getDate()).padStart(2, "0");
  return `${now.getFullYear()}-${month}-${day}`;
}

function minutesSinceMidnight() {
  const now = new Date();
  return now.getHours() * 60 + now.getMinutes();
}

function parseTime(value) {
  const match = /^(\d{1,2}):(\d{2})$/.exec(String(value || ""));
  if (!match) return 20 * 60;
  return Math.min(23 * 60 + 59, Number(match[1]) * 60 + Number(match[2]));
}

function alreadyFiredToday() {
  try {
    return localStorage.getItem(STORAGE_KEY) === todayKey();
  } catch {
    return false;
  }
}

function markFired() {
  try {
    localStorage.setItem(STORAGE_KEY, todayKey());
  } catch {
    /* storage unavailable: remind once per page load instead */
  }
}

function studiedToday() {
  const summary = store.summary;
  if (!summary) return true; // unknown yet: do not nag
  if (summary.todayCompleted && summary.todayCompleted > 0) return true;
  if (Array.isArray(summary.today?.types) && summary.today.types.length) return true;
  return false;
}

function dismissBanner() {
  bannerEl?.remove();
  bannerEl = null;
}

function showBanner() {
  if (bannerEl) return;
  bannerEl = document.createElement("div");
  bannerEl.className = "reminder-banner";
  bannerEl.setAttribute("role", "status");
  bannerEl.innerHTML = `
    <span class="reminder-banner__icon">${icon("bell", 18)}</span>
    <div class="reminder-banner__copy">
      <strong>${L("Today is still open", "今天还没开始")}</strong>
      <span>${L("A short session keeps your streak alive.", "练几分钟，连胜就还在。")}</span>
    </div>
    <a class="btn btn--primary btn--small" href="/app/vocabulary" data-link>${L("Study now", "去背单词")}</a>
    <button class="icon-button" type="button" data-dismiss-reminder aria-label="${L("Dismiss", "关闭")}">${icon("x", 15)}</button>`;
  document.body.appendChild(bannerEl);
  bannerEl.querySelector("[data-dismiss-reminder]")?.addEventListener("click", () => {
    dismissBanner();
    markFired();
  });
  bannerEl.querySelector("a[data-link]")?.addEventListener("click", () => {
    dismissBanner();
    markFired();
  });
}

function fireSystemNotification(prefs) {
  if (!notificationSupported() || Notification.permission !== "granted") return;
  try {
    const title = L("Time to practise", "该练习了");
    const body =
      prefs.style === "firm"
        ? L("You skipped yesterday. Ten words now takes three minutes.", "昨天没练，现在十个单词只要三分钟。")
        : L("A few words today keeps your memory curve moving.", "今天练几个词，记忆曲线就不会断。");
    const notification = new Notification(title, { body, tag: "daymark-daily", icon: "/favicon.svg" });
    notification.onclick = () => {
      window.focus();
      window.location.href = "/app/vocabulary";
    };
  } catch {
    /* notifications can throw on some platforms; the banner still shows */
  }
}

function evaluate() {
  if (!cached?.enabled) return;
  if (alreadyFiredToday()) return;
  if (studiedToday()) return;
  if (minutesSinceMidnight() < parseTime(cached.time)) return;
  markFired();
  showBanner();
  fireSystemNotification(cached);
}

/** Called once from app.js after the shell is ready. */
export async function initReminders() {
  await loadReminder();
  if (!cached?.enabled) return;
  evaluate();
  if (checkTimer) clearInterval(checkTimer);
  checkTimer = setInterval(evaluate, CHECK_INTERVAL);
  checkTimer.unref?.();
}

export function refreshReminderState(prefs) {
  cached = prefs || cached;
  if (cached?.enabled) {
    evaluate();
    if (checkTimer) clearInterval(checkTimer);
    checkTimer = setInterval(evaluate, CHECK_INTERVAL);
    checkTimer.unref?.();
  } else if (checkTimer) {
    clearInterval(checkTimer);
    checkTimer = null;
    dismissBanner();
  }
}
