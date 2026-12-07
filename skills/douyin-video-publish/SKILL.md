---
name: douyin-video-publish
version: 1.3.0
description: >-
  Publish local videos to Douyin using a browser-first Orca automation workflow
  (watching the actual video to write authentic copy, Creator Center persistent
  profile with automatic login sniffing, video upload, dual horizontal/vertical
  cover setup, Publish Assistant check remediation, and HITL confirmation)
  paired with optional douyin-open-cli baseline/readback verification. Use when
  the user asks to publish a video to Douyin, upload a work to Douyin Creator
  Center, or run the Douyin video publishing workflow.
---

# Douyin Video Publish (Browser-First + Optional CLI Readback)

Publish local videos to Douyin with minimal friction (at most one web QR scan on first use, persisted across runs):
1. **Video Inspection & Content-Driven Copy**: watch/inspect the actual `.mp4` video (scenes, mood, dialogue) to craft authentic title, caption, and `#话题` tags rather than generic task-note copy.
2. **Orca Bot Browser (`orca` CLI — Primary)** opens Douyin Creator Center (`creator.douyin.com`) in Orca's default persistent browser profile, automatically sniffs login completion, uploads the local video, fills copy/tags, fixes Publish Assistant checks (including dual horizontal/vertical covers), and publishes after explicit user confirmation.
3. **`douyin-open-cli` / `douyin-mcp` (Optional Readback)** checks existing login silently; if already logged in, fetches `video list` before/after publishing for style reference and post-publish verification without forcing a second QR scan.

> **Auth Boundary & Credential Hygiene**
> - `douyin-open-cli 1.0.12` only exposes read-only OpenAPI scopes (`user_info`, `user.video.list.info`, `user.video.engagement.records`) and has no `publish` subcommand.
> - OpenAPI OAuth tokens **cannot** be reused as `creator.douyin.com` browser cookies.
> - Real credentials (CLI OAuth tokens/keys and browser cookies) remain strictly in their native persistent stores (CLI local store + Orca browser profile). **Never** print, export, or write raw tokens, private keys, or cookies into `MEMORY.md`, logs, or chat. Only non-sensitive metadata (account nickname, `open_id`, workflow config) may be saved to memory.

## Workflow Checklist

```
Task Progress:
- [ ] Step 1: Verify local video file, inspect actual video content & draft copy
- [ ] Step 2: Silent CLI check (optional baseline if already logged in)
- [ ] Step 3: Bot opens Creator Center & auto-sniffs browser login
- [ ] Step 4: Upload video, fill copy/tags, fix Publish Assistant checks (dual covers), preview & publish after confirmation
- [ ] Step 5: Optional CLI readback verification
```

## Step 1: Verify Local Video File & Draft Content-Driven Copy

1. Verify the target video file actually exists on disk (`.mp4`, `.mov`, or `.webm`), noting its absolute path and file size.
2. **If sourcing from `ai-web-free` Video Studio**: do not assume a database row in `data/ai-web-free.db` (`video_task_records`) has a local `.mp4`. Always verify the file exists under `data/videos/` or `data/storage/videos/`; if missing, extract/show thumbnails of the top studio items and let the user choose.
3. **Inspect the actual video content before writing copy**:
   - Read/watch the `.mp4` directly (e.g. via `read_file` on the video file) to observe real visual scenes, characters, atmosphere, and spoken dialogue.
   - Draft the **Title** (<=30 chars, emotional/visual hook), **Caption** (grounded in the actual visuals & dialogue, noting `内容由 AI 生成` when applicable), and **3–5 `#话题` hashtags** matching the video content—never rely solely on internal task notes like「剪辑补救版」.

## Step 2: Silent CLI Check (Non-Blocking)

Run a quick non-blocking status check using the installed `douyin-open-cli` (`which douyin-open-cli` or `~/.local/bin/douyin-open-cli`):

```bash
douyin-open-cli auth status
```

- **If `logged_in: true`**: run `douyin-open-cli video list --count 5` to record the latest `item_id` baseline and copywriting style.
- **If `logged_in: false`**: do **not** force CLI QR login before publishing (avoids making the user scan two separate QR codes). Only trigger `douyin-open-cli auth login --begin` + serial `--complete` sniffing if the user explicitly asks for CLI login/readback.

## Step 3: Bot Opens Creator Center & Auto-Sniffs Login

Resolve the Orca CLI binary (`$ORCA_CLI_COMMAND`, else `orca-ide` on Linux outside Orca terminals, else `orca`).

1. Open the upload page in Orca's **default persistent browser profile** (omit `--profile` unless a custom profile is verified to exist; unknown profile names fail with `invalid_argument`):
   ```bash
   $ORCA tab create --url "https://creator.douyin.com/creator-micro/content/upload" --focus --json
   ```
   Capture `browserPageId` from JSON output and pass `--page <browserPageId>` on every subsequent browser command.
2. Inspect the page (`tab show` + `snapshot --interactive`). If an old unpublished draft prompt (`继续编辑` / `放弃`) appears when starting a new upload, click `放弃` before uploading.
3. **If already logged in** (no `"扫码登录"` UI and upload controls are visible): proceed immediately to Step 4.
4. **If redirected to Creator Center login** (`"扫码登录"` / QR image visible):
   - Capture a screenshot (`$ORCA screenshot --page <browserPageId>`) and embed it in the message for the user to scan.
   - **Auto-sniff login completion**: start a background serial polling loop (every 2.5s, up to 180s) checking `$ORCA snapshot --page <browserPageId> --interactive` until `"扫码登录"` disappears and upload controls appear. Advance immediately to Step 4 as soon as login is detected without requiring the user to reply「已确认」.
   - Never attempt to solve or bypass CAPTCHA / slider / SMS verification; pause and hand off to the user if one appears.

## Step 4: Upload, Fill Copy, Fix Publish Assistant Checks & Publish (HITL Gate)

1. **Upload the local video**:
   Locate the file input (`选择文件`) ref from `$ORCA snapshot --page <browserPageId> --interactive` and upload:
   ```bash
   $ORCA upload --page <browserPageId> --element <upload_ref> --files "/absolute/path/to/video.mp4" --json
   ```
2. **Wait for editor form & fill title, caption, and hashtags**:
   - Fill standard title input (`fill`).
   - Click/focus the contenteditable description box, clear if replacing (`Control+a` + `Backspace`), and `type` the caption + `#话题` tags; close or select from the hashtag dropdown so topic pills register cleanly and do not cover cover buttons.
3. **Inspect & fix「发文助手」checks before previewing**:
   - Check the「发文助手」panel in the snapshot.
   - If it flags **「横/竖双封面缺失」** (missing horizontal/vertical covers):
     1. Click「选择封面」to open the cover modal.
     2. Set the horizontal cover (`设置横封面`), click「设置竖封面」to set the vertical cover as well, then click「完成」.
     3. Click「重新检测」in「发文助手」and verify both **「作品未见异常」** and **「封面检测通过」**.
4. **Mandatory Pre-Publish Preview & Confirmation (HITL)**:
   - Take a preview screenshot: `$ORCA screenshot --page <browserPageId>`.
   - Show the user the exact local video path, title, caption, hashtags, dual-cover/Publish Assistant check status, visibility setting, and preview screenshot.
   - **Do NOT click「发布」until the user explicitly confirms.**
5. **Click Publish**:
   - Re-snapshot if needed to confirm the「发布」button ref is enabled, then click it once:
     ```bash
     $ORCA click --page <browserPageId> --element <publish_btn_ref> --json
     ```
   - Verify submission via `tab show` / `snapshot --interactive` (redirect to `/creator-micro/content/manage` or success confirmation).
   - Never auto-retry clicking「发布」if submission status is uncertain; inspect `/creator-micro/content/manage` first to avoid duplicate posts.

## Step 5: Optional CLI Readback Verification

If `douyin-open-cli` was logged in at Step 2, verify after publishing:

```bash
douyin-open-cli video list --count 5
```

Compare against the Step 2 baseline. Douyin may take 10–60 seconds to finish review/indexing before a newly published work appears in OpenAPI `video list`; if not yet listed, report the Creator Center submission status and advise re-checking shortly.

## Additional Resources

- For Orca browser command templates, auto-login sniffing snippets, and error recovery rules, see [references/browser-publish-checklist.md](references/browser-publish-checklist.md).
