# Orca Browser & Douyin Creator Center Checklist

## Key URLs
- Upload page: `https://creator.douyin.com/creator-micro/content/upload`
- Content management (verify submitted/reviewing works): `https://creator.douyin.com/creator-micro/content/manage`

## Resolving the Orca CLI Binary
1. Use `$ORCA_CLI_COMMAND` if set.
2. Otherwise use `orca-ide` on Linux outside Orca terminals (never bare `orca`, which may launch GNOME Orca screen reader).
3. Reuse the same `browserPageId` with `--page <id>` across every command.
4. Omit `--profile` unless a custom Orca browser profile is verified to exist; default profile persists cookies automatically across runs.

## Auto-Sniffing Login Completion

### 1. Creator Center Browser Login Sniffer (Primary)
After opening `https://creator.douyin.com/creator-micro/content/upload`, if `"扫码登录"` is present, screenshot the QR code for the user and run a background serial sniffer (2.5s interval, 180s timeout):

```bash
python3 -c "
import subprocess, time, sys
ORCA = '/home/luwei/.config/orca/linux-orca-cli-shim/orca'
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

When `CREATOR_CENTER_LOGGED_IN` fires, proceed immediately to Step 4 without waiting for another user reply.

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

# Click publish button (only after explicit user confirmation)
$ORCA click --page <id> --element @e30 --json
```

## Credential & Recovery Rules
- **No secret persistence in memory**: never store raw CLI OAuth tokens, private keys, or browser cookies in `MEMORY.md` or logs; rely on CLI native storage + Orca browser persistent profile.
- `browser_stale_ref`: run `$ORCA snapshot --page <id> --interactive` and retry with fresh refs.
- `browser_element_not_interactable`: verify upload finished and the element is visible/enabled; if a custom editor ignores `fill`, use `focus` + `type` (or `inserttext` on server-hosted pages).
- `browser_dialog_open`: resolve with `$ORCA dialog accept --page <id>` or `$ORCA dialog dismiss --page <id>` before continuing.
- **CAPTCHA / SMS / Slider Verification**: stop automation immediately, screenshot the challenge, and ask the user to complete verification directly in the browser tab. Never attempt to solve or bypass anti-bot gates.
- **Uncertain publish outcome**: navigate to `https://creator.douyin.com/creator-micro/content/manage` and snapshot to check whether the video is already in「审核中」or「已发布」before considering any retry.
