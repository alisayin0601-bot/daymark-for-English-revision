# Supabase 接入说明（登录 + 跨设备数据）

Daymark 现在用 **Supabase Auth** 登录，并把学习数据存进 Supabase 的
`public.daymark_user_data` 表。这样重启服务器、换设备、或者 Render 免费实例把
磁盘清空，数据都能回来。

---

## 0. 先说一个必须核对的地方

你最初给的 Project URL 是：

```text
https://aalqzffjrztqvadbzlzkn.supabase.co   ← 多了一个 z，21 位，DNS 不存在
```

正确的是（20 位）：

```text
https://aalqzffjrztqvadblzkn.supabase.co
```

已写入 `.env`。如果以后换项目，只改 `SUPABASE_URL` 和 `SUPABASE_ANON_KEY` 即可。

---

## 1. 在 Supabase SQL Editor 里执行这段 SQL

一次性、幂等，重复执行不会丢数据。

```sql
-- 通用用户数据表：一行 = 一个用户的一个模块
create table if not exists public.daymark_user_data (
  user_id    uuid        not null references auth.users (id) on delete cascade,
  data_key   text        not null,
  payload    jsonb       not null default '{}'::jsonb,
  updated_at timestamptz not null default now(),
  primary key (user_id, data_key)
);

-- 行级安全：每个人只能看见/修改自己的行
alter table public.daymark_user_data enable row level security;

drop policy if exists "daymark_select_own" on public.daymark_user_data;
drop policy if exists "daymark_insert_own" on public.daymark_user_data;
drop policy if exists "daymark_update_own" on public.daymark_user_data;
drop policy if exists "daymark_delete_own" on public.daymark_user_data;

create policy "daymark_select_own" on public.daymark_user_data
  for select to authenticated using (auth.uid() = user_id);

create policy "daymark_insert_own" on public.daymark_user_data
  for insert to authenticated with check (auth.uid() = user_id);

create policy "daymark_update_own" on public.daymark_user_data
  for update to authenticated using (auth.uid() = user_id)
  with check (auth.uid() = user_id);

create policy "daymark_delete_own" on public.daymark_user_data
  for delete to authenticated using (auth.uid() = user_id);

-- 关键：表权限（GRANT）
-- 实测你的项目返回 42501 permission denied，说明 anon 角色没有表权限。
-- RLS 只管"能看哪些行"，GRANT 管"能不能碰这张表"，两者都要有。
grant usage on schema public to anon, authenticated;
grant select, insert, update, delete on public.daymark_user_data to authenticated;
```

> **为什么要单独 GRANT？**
> 如果只开 RLS 但没有表权限，请求会直接报
> `42501 permission denied for table daymark_user_data`。
> Daymark 会把这条错误翻译成中文/英文提示显示在界面上，而不是白屏。

---

## 2. 邮箱确认（重要）

你的项目当前是：

```json
{ "mailer_autoconfirm": false }
```

意思是**注册后必须点邮箱里的确认链接才能登录**。Daymark 已经处理了这种情况：
注册后会显示「请确认你的邮箱」提示，而不是报错。

两种选择：

- **保留确认**（更安全，推荐给公开站点）
  注册 → 收邮件 → 点链接 → 回 Daymark 登录。
- **关掉确认**（自己用更省事）
  Supabase 后台 → **Authentication → Sign In / Providers → Email** →
  关闭 **Confirm email** → Save。关闭后注册即登录。

---

## 3. `.env` 配置

```ini
SUPABASE_URL=https://aalqzffjrztqvadblzkn.supabase.co
SUPABASE_ANON_KEY=sb_publishable_ayYWrj7JIyOr2DzS3qnVVg_JqsJC6ih

# 生产环境建议设置，让登录状态在重新部署后仍然有效
# DAYMARK_SESSION_SECRET=换成一串很长的随机字符
```

`SUPABASE_ANON_KEY` 只放在服务器端，不会下发到浏览器。
数据请求带的是当前用户的 access token，所以 Supabase 的 RLS 会真正生效。

---

## 4. 它是怎么工作的

```
浏览器 ──cookie──> Daymark 服务器 ──用户 JWT──> Supabase (RLS)
                        │
                        └── 本地 SQLite 只是「工作副本」
```

- **登录 / 注册 / 会话恢复**：全部走 Supabase Auth（邮箱 + 密码）。
  注册时把 `name` 和 `level` 写进 `user_metadata`。
- **会话**：HttpOnly 签名 cookie 里放 Supabase 的 refresh token，
  服务器不依赖数据库保存会话 → 重启不掉登录。
- **读取**：每次进页面先 `pull`（Supabase → 本地），30 秒内只拉一次。
- **写入**：任何修改在响应发出后约 250ms 自动 `push`（本地 → Supabase），
  且只上传内容真的变了的模块。
- **AI 批改**：`/api/writing/evaluate` 等接口完全没动，仍走原来的
  OpenRouter / Qwen / Gemini 配置。

### 数据分片（`data_key`）

| data_key | 内容 |
|---|---|
| `profile` | 姓名、目标分数、连续天数、积分、每日目标、正在读的文章 |
| `memory` | 记忆曲线偏好（long / short / mixed，单词与错题开关） |
| `vocabulary` | 自定义词书、单词、复习记录 |
| `reading` | 阅读书、文章、每日文章、答题记录 |
| `writing` | 写作提交历史与评分反馈 |
| `speaking` | 口语提交历史与反馈 |
| `mistakes` | 错题本 |
| `grammar` | 语法练习记录 |
| `listening` | 听力练习与答题记录 |
| `today` | 每日任务、积分发放记录 |
| `activity` | 学习活动事件（连续天数、周统计） |

每个 `payload` 形如：

```json
{
  "format": 1,
  "tables": {
    "word_books": [{ "id": 1, "name": "My words", "...": "..." }],
    "vocabulary": [{ "id": 1, "book_id": 1, "word": "ubiquitous", "...": "..." }],
    "vocab_reviews": []
  }
}
```

> 主键不跨设备信任：导入时会用新的自增 id 重建，并自动重映射所有外键
> （`book_id`、`vocab_id`、`passage_id`、`exercise_id` 等），
> 所以两台设备的自增编号不需要一致。

---

## 5. 部署时要加的变量

托管平台（Render / VPS / Docker）请在这些地方设置，**不要**提交 `.env`：

```ini
SUPABASE_URL=https://aalqzffjrztqvadblzkn.supabase.co
SUPABASE_ANON_KEY=sb_publishable_...
DAYMARK_SESSION_SECRET=<长随机字符串>
HOST=0.0.0.0
```

`.env` 和 `data/` 都在 `.gitignore` 里。有了 Supabase 之后：

- **不需要**再给 Render 挂 Disk，学习数据在云端；
- 但本地 `data/daymark.db` 仍是工作副本，重启后被清空也不影响，
  下次登录会自动从 Supabase 拉回来。

---

## 6. 验证清单

```powershell
# 1. 启动
node server.js

# 2. 看状态：storage 应为 supabase
curl http://127.0.0.1:4173/api/status

# 3. 浏览器打开 http://127.0.0.1:4173 ，注册 → 确认邮箱 → 登录
# 4. 建一个词书、加两个单词
# 5. 到 Supabase Table Editor 看 public.daymark_user_data
#    应出现 data_key = vocabulary 的一行
```

也可以直接跑仓库自带的检查脚本：

```powershell
node scripts/check-supabase.mjs
```

它会检查：域名能不能解析、Auth 服务是否在线、表是否存在、表权限是否够，
并在有问题时直接打印该执行的 SQL。

### 跨设备验证

1. 电脑上登录，加几个单词；
2. 手机上打开同一个网址，用同一账号登录；
3. 词书应自动出现。

---

## 7. 排查表

| 现象 | 原因 | 处理 |
|---|---|---|
| 界面提示 `The public.daymark_user_data table is missing` | 表没建 | 执行第 1 节 SQL |
| 界面提示 `missing table privileges` / 服务器日志 42501 | 少了 GRANT | 执行第 1 节最后两行 GRANT |
| 能登录但换设备没数据 | 写入还没同步 / 被 RLS 挡 | 看服务器日志的 `[sync] push failed`；确认 GRANT |
| 注册后登录提示 `Email not confirmed` | 项目要求邮箱确认 | 去邮箱点确认，或关闭 Confirm email |
| 一直提示 `Your session expired` | `DAYMARK_SESSION_SECRET` 变了 | 保持该值不变，或重新登录 |
| `/api/status` 里 `storage` 是 `local-only` | `.env` 没读到变量 | 确认 `.env` 在项目根目录且变量名正确 |
| Supabase 连不上 | 域名/网络 | `node scripts/check-supabase.mjs` |

---

## 8. 已知边界

- **同步粒度是「模块」**：两个人同时改同一模块时以最后一次上传为准
  （last-write-wins）。个人复习工具场景足够。
- **写入有约 250ms 防抖**：正常关闭/重启不会丢；进程被强杀时，
  最后 1 秒内的操作可能没上传。
- **旧账号不迁移**：之前本地 SQLite 的账号是 scrypt 哈希，无法直接搬到
  Supabase Auth，需要重新注册（数据也从零开始，这是你确认过的方案）。
- **`public.daymark_user_data` 单行大小**：Supabase 默认不限，但建议单个模块
  控制在几百 KB 内；词书上限 5×1000 词，正常不会超。

---

## 9. 反馈收件箱（本次新增，需要一条策略）

反馈入口在「背单词」结束页。提交后写入 Supabase，每条一行、data_key 形如
`feedback:<时间戳>:<随机>`，存在**提交者自己的 user_id** 下（所以 RLS 不会拦写入）。

要让**你**在 `/app/feedback-inbox` 看到所有人的反馈，需要给管理员加一条**只读**策略：

```sql
-- 把 <ADMIN_UUID> 换成 Supabase → Authentication → Users 里
-- alisayin0601@gmail.com 那一行的 UUID
create policy "daymark_feedback_admin_read" on public.daymark_user_data
  for select to authenticated
  using (
    data_key like 'feedback:%'
    and auth.uid() = '<ADMIN_UUID>'::uuid
  );
```

- 不加这条也能用：反馈照样保存，只是收件箱里只有你自己发的那几条。
- 这条策略只允许**管理员读取** `feedback:` 开头的行，不影响任何现有数据。
- `/app/feedback-inbox` 只有 `isAdmin` 的账号能看到入口，其他账号访问会落到 404。

环境变量（可选，不填就是默认值）：

```ini
DAYMARK_ADMIN_EMAIL=alisayin0601@gmail.com
```

---

## 10. 本次新增的 data_key（全部向后兼容）

| data_key | 内容 |
|---|---|
| `reminder` | 每日提醒偏好（开关 / 时间 / 语气 / 上次提醒日期） |
| `grammar_custom` | 用户自建的语法主题与自测题 |
| `feedback:*` | 每条反馈各占一行，不被同步模块覆盖 |

现有 11 个 data_key 与 payload 内的 `tables` 字段名**均未改动**；
旧数据缺这些新 key 时按空处理，老用户历史数据 100% 可读可写。
