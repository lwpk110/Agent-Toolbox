---
name: douyin-video-publish
version: 2.0.0
description: >-
  Publish local videos to Douyin using the self-hosted douyin-mcp-local native
  CDP browser publish bot (MCP tools douyin_publish_video/status/resume/cancel
  or CLI `douyin-mcp-local publish`) after inspecting the actual video content
  to draft authentic title, caption, and #话题 tags. Features headed-only Chrome
  with 0700 per-account isolated profiles, automatic QR login sniffing,
  human-like upload/copy/dual-cover remediation and auto-publish, idempotency
  deduplication, optional non-blocking douyin-open-cli readback, and an Orca
  built-in browser CLI fallback. Use when the user asks to publish a video to
  Douyin, upload a work to Douyin Creator Center, or run the Douyin video
  publishing workflow.
---

# Douyin Video Publish (`douyin-mcp-local` Native Bot + Fallback)

Publish local videos to Douyin Creator Center (`creator.douyin.com`) with minimal friction — the user only handles first-time QR login or occasional risk-control verification in a visible Chrome window:

1. **Video Inspection & Content-Driven Copy (Upstream LLM)**: watch/inspect the actual local video (scenes, mood, dialogue) to craft authentic title, caption, and `#话题` tags. The Rust publish bot is **strictly deterministic and embeds no LLM** — creative copy MUST be drafted upstream and passed as structured parameters.
2. **`douyin-mcp-local` Self-Hosted Browser Publisher (Primary)**:
   - **MCP Tools path** (when connected to `douyin-mcp-local` without `--read-only`): `douyin_publish_video`, `douyin_publish_status`, `douyin_publish_resume`, `douyin_publish_cancel`.
   - **CLI subcommand path** (when MCP tools are not directly attached): `douyin-mcp-local publish start|status|resume|cancel`.
   - Runs **always-headed** local Chrome/Chromium with `0700` per-`account_id` isolated profiles, per-account serial locking, automatic login sniffing, human-like pacing (jittered delays, natural typing, scroll-hover-click), automatic draft cleanup, video upload, `#话题` pill registration,「发文助手」dual horizontal/vertical cover remediation + re-check, automatic publish upon passing checks, and deterministic `idempotency_key` deduplication.
3. **Optional Non-Blocking Readback**: `douyin-open-cli` automatically runs non-blocking post-publish readback when already authenticated (exposed in `readback`), without forcing a second QR scan.
4. **Orca Built-in Browser CLI (Fallback)**: retained in [references/browser-publish-checklist.md](references/browser-publish-checklist.md) for environments where `douyin-mcp-local` is unavailable or locked in `--read-only` mode.

> **Security, Credential Hygiene & Compliance Boundaries**
> - **Headed-only Chrome**: `--headless` is strictly forbidden. Chrome runs in a visible desktop session (or attaches via `--cdp-endpoint` / `cdp_endpoint`) so the user can scan QR codes or complete risk challenges directly.
> - **Isolated `0700` profiles & zero credential leakage**: browser cookies and session storage stay strictly inside `<data-dir>/profiles/<account_id>` (`0700` on Unix) or native CLI stores. **Never** print, export, or write raw cookies, tokens, private keys, phone numbers, or verification codes into logs, `MEMORY.md`, diagnostics, or chat.
> - **Zero anti-bot bypass**: **Never** attempt to solve, automate, or bypass CAPTCHA, slider puzzles, or SMS verification. When a challenge occurs, the job pauses in `needs_intervention`; wait for the user to complete it in the visible Chrome window and then call `resume`.
> - **`--read-only` gating**: when `douyin-mcp-local` is started with `--read-only`, write tools (`douyin_publish_video`, `douyin_publish_resume`, `douyin_publish_cancel`) and write CLI subcommands (`publish start|resume|cancel`) are hidden/rejected; only `douyin_publish_status` / `publish status` remains available.

## Workflow Checklist

```
Task Progress:
- [ ] Step 1: Verify local video file, inspect actual video content & draft copy (title, caption, #话题)
- [ ] Step 2: Select publish path (MCP Tools -> CLI `douyin-mcp-local publish` -> Orca Browser Fallback)
- [ ] Step 3: Submit async publish job (`douyin_publish_video` / `publish start`)
- [ ] Step 4: Poll 10-state machine (`douyin_publish_status` / `publish status`), handle `awaiting_auth` or `needs_intervention` (`resume` / `cancel`)
- [ ] Step 5: Verify publish outcome (`manage_url` + optional non-blocking `douyin-open-cli` readback)
```

## Step 1: Verify Local Video File, Inspect Content & Draft Copy

1. Verify the target video file exists on disk (supported extensions: `.mp4`, `.mov`, `.webm`), recording its absolute path and file size.
2. **If sourcing from `ai-web-free` Video Studio**: do not assume a database row in `data/ai-web-free.db` (`video_task_records`) has a local `.mp4`. Verify the file exists under `data/videos/` or `data/storage/videos/`; if missing, show thumbnails of candidate items and let the user choose.
3. **Inspect the actual video content before drafting copy**:
   - Watch/read the video directly (e.g., via `read_file` on the video file) to observe real visual scenes, characters, atmosphere, and spoken dialogue.
   - Because `douyin-mcp-local`'s Rust publish engine is **deterministic and contains no LLM**, the upstream client/LLM MUST produce the final structured metadata before calling the publisher:
     - **`title`**: single-line title (recommended `<= 30` chars for Douyin UI; schema max `100` chars), grounded in an authentic visual/emotional hook.
     - **`caption`**: description body grounded in the actual visuals & dialogue (note `内容由 AI 生成` when applicable).
     - **`hashtags`**: `3–5` relevant topics (array of strings, with or without leading `#`, max `20`), e.g. `["AI视频", "效率工具", "创作分享"]`. Never rely solely on internal task notes like「剪辑补救版」.

## Step 2: Select Execution Path

Choose the highest-priority path available in the current environment:

1. **Primary A — MCP Tools (`douyin-mcp-local`)**: use when the client has `douyin-mcp-local` connected and `douyin_publish_video` is available (i.e., server is **not** running with `--read-only`).
2. **Primary B — Local CLI (`douyin-mcp-local publish`)**: use when MCP publish tools are not attached to the current session, but `douyin-mcp-local` is installed locally (e.g., `~/.cargo/bin/douyin-mcp-local` or in `PATH`).
   - Quick check: `which douyin-mcp-local || ls -l "$HOME/.cargo/bin/douyin-mcp-local"`
3. **Fallback — Orca Built-in Browser CLI**: use **only** when `douyin-mcp-local` is not installed/available or cannot be invoked in write mode. Follow [references/browser-publish-checklist.md](references/browser-publish-checklist.md).

## Step 3: Submit Async Publish Job

### Path A: MCP Tool (`douyin_publish_video`)

Call `douyin_publish_video` with the structured parameters:

```json
{
  "account_id": "default",
  "video_path": "/absolute/path/to/video.mp4",
  "title": "标题文案",
  "caption": "基于真实视频内容撰写的正文描述",
  "hashtags": ["话题一", "话题二", "话题三"],
  "visibility": "public",
  "idempotency_key": "optional-caller-key",
  "cdp_endpoint": "http://127.0.0.1:9222"
}
```

- **Required**: `video_path`, `title`.
- **Optional**:
  - `caption` (default `""`), `hashtags` (default `[]`, with or without leading `#`, max 20).
  - `account_id` (default `"default"`, allowed pattern `[a-zA-Z0-9_-]{1,64}`): isolates Chrome `user-data-dir` at `<data-dir>/profiles/<account_id>` (`0700`) and enforces a per-account serial execution lock.
  - `visibility`: `"public"` | `"friends"` | `"private"`.
  - `idempotency_key`: optional caller-supplied key; when omitted, `douyin-mcp-local` deterministically derives one from `account_id + video SHA-256 + normalized title/caption/hashtags/visibility`. Re-submitting an active or already-published job returns the existing `job_id` with `deduplicated: true` instead of double-posting.
  - `cdp_endpoint`: optional external Chrome DevTools Protocol URL (e.g. `http://127.0.0.1:9222`) to attach to an already-running headed Chrome instance.
- **Returns immediately**: `job_id`, `idempotency_key`, `account_id`, `state`, `deduplicated`, `created_at`, `updated_at`, `message`.

### Path B: Local CLI (`douyin-mcp-local publish start`)

```bash
douyin-mcp-local publish start \
  --account-id default \
  --video "/absolute/path/to/video.mp4" \
  --title "标题文案" \
  --caption "基于真实视频内容撰写的正文描述" \
  --hashtag 话题一 --hashtag 话题二 --hashtag 话题三 \
  --visibility public \
  --no-wait
```

- Omit `--no-wait` to wait synchronously until the job settles (`published`, `needs_intervention`, `failed`, or `cancelled`), or pass `--no-wait` to return `job_id` immediately and poll via `publish status`.
- Optional flags: `--idempotency-key <KEY>`, `--cdp-endpoint <URL>`, `--data-dir <DIR>`, `--cli-path <PATH>`, `--profile <NAME>`.
- Custom Chrome binary path (if not auto-detected): set `DOUYIN_CHROME_PATH` (or `DOUYIN_CHROME_BIN` / `CHROME_PATH`).

## Step 4: Monitor 10-State Machine, Handle Intervention & Resume/Cancel

Poll job progress with `douyin_publish_status` (`{ "job_id": "<job_id>" }`) or `douyin-mcp-local publish status --job-id <job_id>` until a terminal or intervention state is reached.

### 10-State Lifecycle

| State | Meaning & Expected Action |
| :--- | :--- |
| `pending` | Queued (waiting for per-account serial lock or startup). Keep polling. |
| `awaiting_auth` | Not logged into `creator.douyin.com`. A visible Chrome window is open on the login page. Ask the user to scan the QR code in that Chrome window — the bot **automatically sniffs login completion** and advances to `uploading` with no extra confirmation needed. |
| `uploading` | Uploading video file to Creator Center. Keep polling. |
| `editing` | Filling title, caption, `#话题` pills, and visibility with human-like pacing. Keep polling. |
| `checking` | Running「发文助手」checks; automatically fixes recoverable issues (e.g., setting missing horizontal/vertical dual covers) and clicks「重新检测」until「作品未见异常」and「封面检测通过」. Keep polling. |
| `publishing` | Automatically clicking「发布」and verifying redirect/receipt on `/creator-micro/content/manage`. **Not cancellable.** |
| `published` | **Terminal (Success).** Report `manage_url`, `verified_via_manage_page`, and `readback`. |
| `needs_intervention` | **Paused for human action** (CAPTCHA/slider/SMS risk control, unrecoverable Publish Assistant issue, or interrupted process). Read `intervention_guidance` and `diagnostics` paths, guide the user to complete the action in the visible Chrome window, then call **resume**. |
| `failed` | **Terminal (Error).** Inspect `error` and `diagnostics` bundle (`<data-dir>/diagnostics/<run_id>/`) before deciding next steps. |
| `cancelled` | **Terminal (Cancelled).** Job safely aborted before irreversible publish. |

### Resuming After Human Intervention

Once the user confirms they completed verification or manual fixes in the visible Chrome window:

- **MCP**: `douyin_publish_resume` with `{ "job_id": "<job_id>" }`
- **CLI**: `douyin-mcp-local publish resume --job-id <job_id>` (optional `--no-wait`)

> **Anti-Duplicate Safety on Resume**: If a job paused or crashed during `publishing` / verification, `resume` checks `/creator-micro/content/manage` **first** to see whether the video is already submitted/published and **never blindly clicks「发布」a second time**.

### Cancelling a Job

Only cancellable states (`pending`, `awaiting_auth`, `uploading`, `editing`, `checking`, `needs_intervention`) can be cancelled; `publishing` and terminal states are rejected to prevent inconsistent or duplicate posts:

- **MCP**: `douyin_publish_cancel` with `{ "job_id": "<job_id>" }`
- **CLI**: `douyin-mcp-local publish cancel --job-id <job_id>`

## Step 5: Post-Publish Verification (Optional Non-Blocking Readback)

1. Check the `readback` field returned by `douyin_publish_status` / `publish status`:
   - `status`: `matched` | `not_found_yet` | `skipped_unauthenticated` | `skipped_unavailable` | `error`
   - When `matched`, report `aweme_id`, `desc`, and `share_url`.
   - Douyin may take 10–60 seconds to finish review/indexing before a newly published work appears in OpenAPI `video list`; `not_found_yet` does **not** mean publish failed when `state == "published"` and `verified_via_manage_page == true`.
2. If you want a manual check later (only when `douyin-open-cli` is already logged in — do not force an extra QR scan):
   ```bash
   douyin-open-cli video list --count 5
   ```

## Fallback: Orca Built-in Browser CLI

Use the Orca built-in browser CLI fallback **only** when `douyin-mcp-local` is not installed, unavailable, or running strictly in `--read-only` mode without local CLI write access. See [references/browser-publish-checklist.md](references/browser-publish-checklist.md) for the complete Orca browser workflow, auto-login sniffer snippet, HITL pre-publish confirmation gate, and error recovery rules.

## Additional Resources

- Full `douyin-mcp-local` MCP tool schemas, CLI flag reference, diagnostics layout, and troubleshooting: [references/douyin-mcp-publish-reference.md](references/douyin-mcp-publish-reference.md)
- Fallback Orca built-in browser CLI workflow & recovery checklist: [references/browser-publish-checklist.md](references/browser-publish-checklist.md)
