# `douyin-mcp-local` Native Browser Publish Reference (ADR-0001)

Reference specification for `douyin-mcp-local` self-hosted Rust CDP browser publishing (`crates/douyin-mcp-browser` + `crates/douyin-mcp-local`).

## 1. MCP Tools Reference

All write tools (`douyin_publish_video`, `douyin_publish_resume`, `douyin_publish_cancel`) are hidden and rejected with `read_only_mode` when `douyin-mcp-local` is started with `--read-only`. `douyin_publish_status` remains available in `--read-only` mode.

### `douyin_publish_video`

Submits an async publish job and returns immediately.

| Parameter | Type | Required | Default | Notes |
| :--- | :--- | :--- | :--- | :--- |
| `video_path` | `string` | Yes | — | Absolute or local path to `.mp4`, `.mov`, or `.webm` |
| `title` | `string` | Yes | — | Video title (single line, max 100 chars; recommended `<= 30` chars) |
| `caption` | `string` | No | `""` | Video caption / description body |
| `hashtags` | `string[]` | No | `[]` | Hashtag topics (with or without leading `#`, max 20) |
| `account_id` | `string` | No | `"default"` | Isolated profile ID matching `[a-zA-Z0-9_-]{1,64}` |
| `visibility` | `"public" \| "friends" \| "private"` | No | `null` | Optional visibility setting |
| `idempotency_key` | `string` | No | auto-derived | Deduplicates identical active/published jobs (max 128 chars) |
| `cdp_endpoint` | `string` | No | `null` | External CDP endpoint (e.g. `http://127.0.0.1:9222`) |

**Response JSON fields**:
- `job_id` (`pub_<uuid>`)
- `idempotency_key`
- `account_id`
- `state` (initial state or existing job state when deduplicated)
- `deduplicated` (`boolean`: `true` if matched an existing active/published job)
- `created_at`, `updated_at`, `message`

### `douyin_publish_status`

Queries the persisted `PublishJobRecord` (`<data-dir>/jobs/<job_id>.json`).

| Parameter | Type | Required | Notes |
| :--- | :--- | :--- | :--- |
| `job_id` | `string` | Yes | Job ID returned by `douyin_publish_video` or `publish start` |

**Key `PublishJobRecord` fields**:
- `job_id`, `idempotency_key`, `account_id`, `state`, `request`, `cdp_endpoint`
- `created_at`, `updated_at`
- `last_stage`: last recorded `PublishStage`
- `state_history`: array of `{ from, to, reason, timestamp }`
- `progress_log`: structured progress events (up to 200 entries)
- `intervention_guidance`: human-readable next steps when `state == "needs_intervention"`
- `error`: sanitized error message when `state == "failed"`
- `manage_url`: Creator Center management URL (`https://creator.douyin.com/creator-micro/content/manage`)
- `verified_via_manage_page`: `boolean` indicating whether post-submit verification confirmed presence on the manage page
- `diagnostics`: sanitized diagnostic bundle paths (when `needs_intervention` or `failed`)
- `readback`: optional non-blocking `douyin-open-cli` verification object:
  - `status`: `matched` | `not_found_yet` | `skipped_unauthenticated` | `skipped_unavailable` | `error`
  - `checked_at`, `aweme_id`, `desc`, `share_url`, `message`

### `douyin_publish_resume`

Resumes a job paused in `needs_intervention` after the user resolves login/risk-control or manual fixes in the visible Chrome window.

| Parameter | Type | Required | Notes |
| :--- | :--- | :--- | :--- |
| `job_id` | `string` | Yes | Job ID currently in `needs_intervention` |

### `douyin_publish_cancel`

Cancels a job in a cancellable state (`pending`, `awaiting_auth`, `uploading`, `editing`, `checking`, `needs_intervention`). Rejects `publishing`, `published`, `failed`, `cancelled`.

| Parameter | Type | Required | Notes |
| :--- | :--- | :--- | :--- |
| `job_id` | `string` | Yes | Job ID to cancel |

---

## 2. CLI Subcommands Reference

Default local binary location: `~/.cargo/bin/douyin-mcp-local` (or `douyin-mcp-local` in `PATH`).

### `douyin-mcp-local publish start`

```bash
douyin-mcp-local publish start \
  --video "/abs/path/to/video.mp4" \
  --title "作品标题" \
  --caption "作品正文文案" \
  --hashtag 话题1 --hashtag 话题2 \
  --account-id default \
  --visibility public \
  --idempotency-key "optional-key" \
  --cdp-endpoint "http://127.0.0.1:9222" \
  --no-wait
```

- `--video <VIDEO>` (required): local `.mp4`, `.mov`, or `.webm` file path.
- `--title <TITLE>` (required): video title.
- `--caption <CAPTION>`: optional description body.
- `--hashtag <HASHTAGS>`: repeatable flag (`--hashtag Rust --hashtag 抖音创作`).
- `--account-id <ACCOUNT_ID>`: isolated profile ID (default: `default`).
- `--visibility <VISIBILITY>`: `public` | `friends` | `private`.
- `--idempotency-key <IDEMPOTENCY_KEY>`: optional caller-supplied deduplication key.
- `--cdp-endpoint <CDP_ENDPOINT>`: attach to an already-running headed Chrome CDP endpoint.
- `--no-wait`: return immediately after submitting pending job instead of waiting for settlement.

### `douyin-mcp-local publish status`

```bash
douyin-mcp-local publish status --job-id <JOB_ID>
```

### `douyin-mcp-local publish resume`

```bash
douyin-mcp-local publish resume --job-id <JOB_ID> [--no-wait]
```

### `douyin-mcp-local publish cancel`

```bash
douyin-mcp-local publish cancel --job-id <JOB_ID>
```

### Common Global Options & Environment Variables

- `--data-dir <DIR>` / `DOUYIN_MCP_DATA_DIR`: override local data directory for `jobs/`, `profiles/`, `diagnostics/`, `snapshots/`.
- `--cli-path <PATH>` / `DOUYIN_OPEN_CLI_BIN`: explicit path to `douyin-open-cli` for optional readback.
- `--profile <NAME>` / `DOUYIN_PROFILE`: optional `douyin-open-cli` profile directory.
- `--cli-timeout-ms <MS>`: timeout for `douyin-open-cli` calls (default `15000`).
- `--read-only`: disables write commands (`publish start|resume|cancel`), allows `publish status`.
- `DOUYIN_CHROME_PATH` / `DOUYIN_CHROME_BIN` / `CHROME_PATH`: explicit Chrome/Chromium binary path if not in standard OS locations or `PATH`.

---

## 3. Attaching to an Existing Headed Chrome (`--cdp-endpoint`)

Useful on custom desktop setups or when reusing a manually launched Chrome profile:

```bash
google-chrome \
  --remote-debugging-port=9222 \
  --user-data-dir="$HOME/.douyin-chrome-profile"

douyin-mcp-local publish start \
  --account-id creator_main \
  --video /abs/path/to/demo.mp4 \
  --title "发布演示" \
  --caption "通过本地 CDP 调试端口完成视频上传与发布" \
  --hashtag 创作 --hashtag 日常 \
  --visibility public \
  --cdp-endpoint http://127.0.0.1:9222
```

---

## 4. Architecture Guarantees & Diagnostics

1. **Deterministic & LLM-Free Bot**: `crates/douyin-mcp-browser` executes a deterministic browser state machine only; content understanding and copywriting stay in the upstream client/LLM.
2. **Human-Like Interaction**: randomized jittered delays, variable-speed character-by-character typing, scroll-into-view + natural pointer movement + hover before click, and reduced automation fingerprints.
3. **Full Creator Center Pipeline**:
   - Navigate to `https://creator.douyin.com/creator-micro/content/upload`.
   - Auto-sniff login (`awaiting_auth` -> `uploading` as soon as QR scan completes).
   - Discard stale unpublished draft prompt if present.
   - Upload video file and wait for readiness.
   - Fill title, caption, and `#话题` pills (selecting/confirming topic pills rather than plain text).
   - Inspect「发文助手」and auto-remediate recoverable issues (such as missing horizontal/vertical dual covers) then click「重新检测」until「作品未见异常」and「封面检测通过」.
   - Auto-click「发布」and verify navigation/receipt on `/creator-micro/content/manage`.
4. **Multi-Account Isolation**:
   - Each `account_id` maps to `<data-dir>/profiles/<account_id>` (`0700` on Unix) with a per-account serial lock.
   - Different `account_id`s can publish concurrently; jobs on the same `account_id` serialize safely.
5. **Sanitized Diagnostic Bundles**:
   - On `needs_intervention` or `failed`, saved under `<data-dir>/diagnostics/<run_id>/` (`0700` dir / `0600` files):
     - `screenshot.png`
     - `accessibility_summary.txt`
     - `step_trace.json`
     - `metadata.json`
   - Automatically scrubs cookies, tokens, URL credentials, phone numbers, and verification codes.
