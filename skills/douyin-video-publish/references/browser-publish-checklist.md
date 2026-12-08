# Fallback: Orca Built-in Browser CLI & Douyin Creator Center Checklist

> **Fallback Notice**: Use this Orca built-in browser CLI workflow **only** when `douyin-mcp-local` is not installed, unavailable, or running strictly in `--read-only` mode without local CLI write access. Whenever `douyin-mcp-local` is available, prefer the primary self-hosted Rust CDP publisher documented in [../SKILL.md](../SKILL.md).

## Key URLs
- Upload page: `https://creator.douyin.com/creator-micro/content/upload`
- Content management (verify submitted/reviewing works): `https://creator.douyin.com/creator-micro/content/manage`

## Resolving the Orca CLI Binary
1. Use `$ORCA_CLI_COMMAND` if set.
2. Otherwise use `orca-ide` on Linux outside Orca terminals (never bare `orca`, which may launch GNOME Orca screen reader).
3. Reuse the same `browserPageId` with `--page <id>` across every command.
4. Omit `--profile` unless a custom Orca browser profile is verified to exist; default profile persists cookies automatically across runs.

## Fallback End-to-End Steps

1. **Silent CLI Baseline (Optional)**: run `douyin-open-cli auth status`; if `logged_in: true`, run `douyin-open-cli video list --count 5` for baseline. Do **not** force CLI QR login before publishing.
2. **Open Creator Center Upload Page**:
   ```bash
   $ORCA tab create --url "https://creator.douyin.com/creator-micro/content/upload" --focus --json
   ```
   Capture `browserPageId` and inspect with `tab show` + `snapshot --interactive`. If an old unpublished draft prompt (`继续编辑` / `放弃`) appears, click `放弃`.
3. **Auto-Sniff Browser Login (if `"扫码登录"` is visible)**:
   Capture `$ORCA screenshot --page <browserPageId>`, show it to the user, and run the serial login sniffer below (2.5s interval, 180s timeout).
4. **Upload Video & Fill Copy**:
   - Upload the local video file via `$ORCA upload --page <id> --element <upload_ref> --files "/abs/path/video.mp4" --json`.
   - Fill title (`fill`), then `focus` + `type` caption and `#话题` tags into the contenteditable description box; close/select hashtag suggestions cleanly so pills register and do not obscure cover buttons.
5. **Fix「发文助手」Checks**:
   - If「横/竖双封面缺失」appears, click「选择封面」-> set horizontal cover (`设置横封面`) -> click「设置竖封面」-> click「完成」-> click「重新检测」until both「作品未见异常」and「封面检测通过」appear.
6. **Mandatory Pre-Publish Preview & HITL Confirmation**:
   - Take a preview screenshot (`$ORCA screenshot --page <id>`), show the user the video path, title, caption, hashtags, Publish Assistant check status, visibility, and screenshot.
   - **Do NOT click「发布」in this manual browser fallback until the user explicitly confirms.**
7. **Click Publish & Verify**:
   - Re-snapshot if needed, click「发布」once, and verify redirect to `/creator-micro/content/manage` or success confirmation.
   - Never auto-retry clicking「发布」if status is uncertain; inspect `/creator-micro/content/manage` first.

## Auto-Sniffing Login Completion

### 1. Creator Center Browser Login Sniffer (Fallback)
After opening `https://creator.douyin.com/creator-micro/content/upload`, if `"扫码登录"` is present, screenshot the QR code for the user and run a background serial sniffer (2.5s interval, 180s timeout):

```bash
python3 -c "
import os, subprocess, time, sys
ORCA = os.environ.get('ORCA_CLI_COMMAND') or 'orca-ide'
PAGE = '<browserPageId>'
deadline = time.time() + 180
while time.time() < deadline:
    res = subprocess.run([ORCA, 'snapshot', '--page', PAGE, '--interactive'], capture_output=True, text=True)
    out = res.stdout or ''
    if res.returncode == 0 and '扫码登录' not in out and ('上传' in out or '发布' in out or '作品' in out):
        print('CREATOR_CENTER_LOGGED_IN')
        print(out[:2500])
        sys.exit(0)
    time.sleep(2.5)
print('TIMEOUT_WAITING_FOR_LOGIN')
sys.exit(1)
"
```

When `CREATOR_CENTER_LOGGED_IN` fires, proceed immediately to video upload without waiting for another user reply.

### 2. Optional CLI Login Serial Polling (`douyin-open-cli`)
Only when the user explicitly requests CLI login/readback and `auth login --begin` returns `status: "pending"`:

```bash
for i in $(seq 1 45); do
  OUT="$(douyin-open-cli auth login --complete 2>&1 || true)"
  if echo "$OUT" | grep -q '"logged_in":true'; then
    echo "CLI_LOGIN_SUCCESS"
    break
  fi
  sleep 2
done
```

## Reliable Browser Commands

```bash
# Open upload page in default persistent profile
$ORCA tab create --url "https://creator.douyin.com/creator-micro/content/upload" --focus --json

# Inspect URL/title & interactive controls
$ORCA tab show --page <id> --json
$ORCA snapshot --page <id> --interactive

# Incremental re-check after waiting
$ORCA snapshot --page <id> --interactive --delta

# Screenshot for QR login or pre-publish confirmation
$ORCA screenshot --page <id>

# Upload local video file
$ORCA upload --page <id> --element @e5 --files "/abs/path/video.mp4" --json

# Fill standard text input
$ORCA fill --page <id> --element @e12 --value "作品标题" --json

# Type into contenteditable caption editor (triggers keystroke listeners & hashtag suggestions)
$ORCA focus --page <id> --element @e14 --json
$ORCA type --page <id> --input "正文文案 #AI视频 #创作" --json
$ORCA keypress --page <id> --key Escape --json

# Click publish button (only after explicit user confirmation in fallback mode)
$ORCA click --page <id> --element @e30 --json
```

## Credential & Recovery Rules
- **No secret persistence in memory**: never store raw CLI OAuth tokens, private keys, or browser cookies in `MEMORY.md` or logs; rely on CLI native storage + Orca browser persistent profile.
- `browser_stale_ref`: run `$ORCA snapshot --page <id> --interactive` and retry with fresh refs.
- `browser_element_not_interactable`: verify upload finished and the element is visible/enabled; if a custom editor ignores `fill`, use `focus` + `type` (or `inserttext` on server-hosted pages).
- `browser_dialog_open`: resolve with `$ORCA dialog accept --page <id>` or `$ORCA dialog dismiss --page <id>` before continuing.
- **CAPTCHA / SMS / Slider Verification**: stop automation immediately, screenshot the challenge, and ask the user to complete verification directly in the browser tab. Never attempt to solve or bypass anti-bot gates.
- **Uncertain publish outcome**: navigate to `https://creator.douyin.com/creator-micro/content/manage` and snapshot to check whether the video is already in「审核中」or「已发布」before considering any retry.
