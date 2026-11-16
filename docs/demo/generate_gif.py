import os
import re
import sys
import json
import time
import shutil
import tempfile
import threading
import subprocess
from datetime import datetime, timezone
from PIL import Image, ImageDraw, ImageFont

# Canvas parameters (matching rowlite hero demo standards)
WIDTH = 950
HEIGHT = 520
FPS = 15
PADDING = 24
TOP_BAR_HEIGHT = 40

# Catppuccin Mocha Palette
BG_COLOR = (30, 30, 46)          # #1e1e2e Base
BAR_COLOR = (24, 24, 37)         # #181825 Mantle
TEXT_COLOR = (205, 214, 244)     # #cdd6f4 Text
SUBTEXT_COLOR = (166, 173, 200)  # #a6adc8 Subtext0
OVERLAY_COLOR = (108, 112, 134)  # #6c7086 Overlay0 (comments)
PROMPT_COLOR = (137, 180, 250)   # #89b4fa Blue
CMD_COLOR = (203, 166, 247)      # #cba6f7 Mauve
SUB_CMD_COLOR = (137, 220, 235)  # #89dceb Sky
ARG_COLOR = (166, 227, 161)      # #a6e3a1 Green
FLAG_COLOR = (250, 179, 135)     # #fab387 Peach
BORDER_COLOR = (88, 91, 112)     # #585b70 Surface2
HEADER_COLOR = (249, 226, 175)   # #f9e2af Yellow
SUCCESS_COLOR = (166, 227, 161)  # #a6e3a1 Green
WARN_COLOR = (250, 179, 135)     # #fab387 Peach
DANGER_COLOR = (243, 139, 168)   # #f38ba8 Red
CURSOR_COLOR = (245, 224, 220)   # #f5e0dc Rosewater

# Window control dots
RED_DOT = (243, 139, 168)
YELLOW_DOT = (249, 226, 175)
GREEN_DOT = (166, 227, 161)


def find_font(bold=False):
    candidates = (
        [
            r"C:\Windows\Fonts\DejaVuSansMono-Bold.ttf",
            r"C:\Windows\Fonts\LiberationMono-Bold.ttf",
            r"C:\Windows\Fonts\consolab.ttf",
        ]
        if bold
        else [
            r"C:\Windows\Fonts\DejaVuSansMono.ttf",
            r"C:\Windows\Fonts\LiberationMono-Regular.ttf",
            r"C:\Windows\Fonts\consola.ttf",
        ]
    )
    for c in candidates:
        if os.path.exists(c):
            return c
    return None


FONT_PATH = find_font(bold=False)
FONT_BOLD_PATH = find_font(bold=True) or FONT_PATH
FONT_SIZE = 15
FONT = ImageFont.truetype(FONT_PATH, FONT_SIZE) if FONT_PATH else ImageFont.load_default()
FONT_BOLD = ImageFont.truetype(FONT_BOLD_PATH, FONT_SIZE) if FONT_BOLD_PATH else FONT
TITLE_FONT = ImageFont.truetype(FONT_PATH, 13) if FONT_PATH else FONT

LINE_HEIGHT = 22
MAX_CHARS_PER_LINE = 94  # Comfortable right margin inside 950px canvas with 24px padding


def create_base_terminal(subtitle="Terminal (950x520)"):
    img = Image.new("RGBA", (WIDTH, HEIGHT), BG_COLOR)
    draw = ImageDraw.Draw(img)

    # Top bar
    draw.rectangle([0, 0, WIDTH, TOP_BAR_HEIGHT], fill=BAR_COLOR)

    # Window controls (macOS traffic lights)
    dot_radius = 6
    y_center = TOP_BAR_HEIGHT // 2
    draw.ellipse([20, y_center - dot_radius, 20 + dot_radius * 2, y_center + dot_radius], fill=RED_DOT)
    draw.ellipse([38, y_center - dot_radius, 38 + dot_radius * 2, y_center + dot_radius], fill=YELLOW_DOT)
    draw.ellipse([56, y_center - dot_radius, 56 + dot_radius * 2, y_center + dot_radius], fill=GREEN_DOT)

    # Title
    title = f"agent-zzz — {subtitle}"
    bbox = draw.textbbox((0, 0), title, font=TITLE_FONT)
    tw = bbox[2] - bbox[0]
    th = bbox[3] - bbox[1]
    draw.text(((WIDTH - tw) // 2, (TOP_BAR_HEIGHT - th) // 2 - 1), title, font=TITLE_FONT, fill=SUBTEXT_COLOR)

    # Outer border & subtle titlebar divider
    draw.line([0, TOP_BAR_HEIGHT, WIDTH, TOP_BAR_HEIGHT], fill=(49, 50, 68), width=1)
    draw.rectangle([0, 0, WIDTH - 1, HEIGHT - 1], outline=BORDER_COLOR, width=1)
    return img


def render_screen(lines, cursor_pos=None, subtitle="Terminal (950x520)"):
    img = create_base_terminal(subtitle=subtitle)
    draw = ImageDraw.Draw(img)

    start_y = TOP_BAR_HEIGHT + 16
    start_x = PADDING

    # Auto-scroll if lines exceed viewport
    max_rows = (HEIGHT - start_y - 14) // LINE_HEIGHT
    start_idx = max(0, len(lines) - max_rows)
    visible = lines[start_idx:]

    for row_idx, line in enumerate(visible):
        curr_x = start_x
        curr_y = start_y + row_idx * LINE_HEIGHT

        for text, color, is_bold in line:
            f = FONT_BOLD if is_bold else FONT
            draw.text((curr_x, curr_y), text, font=f, fill=color)
            bbox = draw.textbbox((curr_x, curr_y), text, font=f)
            curr_x += bbox[2] - bbox[0]

        if cursor_pos is not None:
            abs_row, cur_x = cursor_pos
            if abs_row - start_idx == row_idx:
                c_w = 9
                draw.rectangle(
                    [cur_x, curr_y + 2, cur_x + c_w, curr_y + LINE_HEIGHT - 4],
                    fill=CURSOR_COLOR,
                )

    return img.convert("RGB")


def highlight_command(prompt_str, cmd_str):
    tokens = [(prompt_str, PROMPT_COLOR, True)]
    if not cmd_str:
        return tokens

    parts = cmd_str.split(" ")
    for idx, p in enumerate(parts):
        if idx > 0:
            tokens.append((" ", TEXT_COLOR, False))
        if idx == 0 and p in ("agent-zzz", "zzz", "npx"):
            tokens.append((p, CMD_COLOR, True))
        elif idx == 1 and parts[0] == "npx" and p == "agent-zzz":
            tokens.append((p, CMD_COLOR, True))
        elif p == "setup":
            tokens.append((p, SUB_CMD_COLOR, True))
        elif p.startswith("-"):
            tokens.append((p, FLAG_COLOR, False))
        elif p.isdigit() or p in ("all", "global", "workspace"):
            tokens.append((p, ARG_COLOR, False))
        else:
            tokens.append((p, TEXT_COLOR, False))
    return tokens


def wrap_plain_text(text, max_chars=MAX_CHARS_PER_LINE, indent="    "):
    if len(text) <= max_chars:
        return [text]
    wrapped = []
    remaining = text
    first = True
    while len(remaining) > max_chars:
        limit = max_chars if first else max_chars - len(indent)
        cut = remaining.rfind(" ", 0, limit)
        if cut <= 10:
            cut = limit
        chunk = remaining[:cut].rstrip()
        wrapped.append(chunk if first else indent + chunk)
        remaining = remaining[cut:].lstrip()
        first = False
    if remaining:
        wrapped.append(remaining if first else indent + remaining)
    return wrapped


def parse_output_line_colors(line_text):
    """Syntax highlights genuine agent-zzz CLI output using Catppuccin Mocha."""
    t = line_text

    if not t.strip():
        return [("", TEXT_COLOR, False)]

    # Leading timestamp [YYYY-MM-DD HH:MM:SS] or [HH:MM:SS]
    ts_match = re.match(r"^(\s*)(\[\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}\]|\[\d{2}:\d{2}:\d{2}\])(.*)$", t)
    if ts_match:
        lead, ts, rest = ts_match.groups()
        tokens = []
        if lead:
            tokens.append((lead, TEXT_COLOR, False))
        tokens.append((ts, SUB_CMD_COLOR, False))

        if "All external agent sessions" in rest and ("idle" in rest or "settled" in rest):
            tokens.append((rest, SUCCESS_COLOR, True))
        elif "Detected " in rest and "active agent session" in rest:
            tokens.append((rest, WARN_COLOR, True))
        elif "Still waiting on:" in rest:
            m2 = re.match(r"^(\s*\[\+\d+s\]\s*)(Still waiting on:)(.*)$", rest)
            if m2:
                tokens.append((m2.group(1), HEADER_COLOR, True))
                tokens.append((m2.group(2), SUBTEXT_COLOR, False))
                tokens.append((m2.group(3), WARN_COLOR, False))
            else:
                tokens.append((rest, WARN_COLOR, False))
        elif "System will enter" in rest:
            tokens.append((rest, HEADER_COLOR, True))
        elif "remaining before" in rest:
            tokens.append((rest, SUBTEXT_COLOR, False))
        elif "Agent-zzz telemetry audit:" in rest:
            tokens.append((rest, HEADER_COLOR, True))
        else:
            tokens.append((rest, TEXT_COLOR, False))
        return tokens

    # Self-exclusion line
    if t.startswith("Self-exclusion active:"):
        k, v = t.split(":", 1)
        m_id = re.search(r"(\[[a-f0-9]+\])", v)
        if m_id:
            before = v[: m_id.start()]
            sid = m_id.group(1)
            after = v[m_id.end() :]
            return [
                (k + ":", SUB_CMD_COLOR, True),
                (before, SUBTEXT_COLOR, False),
                (sid, HEADER_COLOR, True),
                (after, SUBTEXT_COLOR, False),
            ]
        return [(k + ":", SUB_CMD_COLOR, True), (v, SUBTEXT_COLOR, False)]

    # Agent sessions status line
    if t.startswith("Agent sessions:"):
        k, v = t.split(":", 1)
        if "idle" in v:
            return [(k + ":", SUB_CMD_COLOR, True), (v, SUCCESS_COLOR, True)]
        if "active session" in v:
            return [(k + ":", SUB_CMD_COLOR, True), (v, WARN_COLOR, True)]
        return [(k + ":", SUB_CMD_COLOR, True), (v, DANGER_COLOR, True)]

    # Supported states line
    if t.startswith("Supported states:"):
        k, v = t.split(":", 1)
        return [(k + ":", SUB_CMD_COLOR, True), (v, SUCCESS_COLOR, False)]

    # OS wake locks line
    if t.startswith("OS wake locks:"):
        k, v = t.split(":", 1)
        color = SUCCESS_COLOR if "None" in v or "No active" in v else SUBTEXT_COLOR
        return [(k + ":", SUB_CMD_COLOR, True), (v, color, False)]

    # Bullet for an active agent session:  - [antigravity:71f654cf] "Run integration suite" (...)
    sess_match = re.match(r'^(\s*-\s*)(\[[^\]]+\])(\s*"[^"]+")(.*)$', t)
    if sess_match:
        bullet, tag, topic, meta = sess_match.groups()
        return [
            (bullet, OVERLAY_COLOR, False),
            (tag, CMD_COLOR, True),
            (topic, HEADER_COLOR, True),
            (meta, WARN_COLOR, False),
        ]

    # Waiting hint line
    if t.startswith("Waiting for active turns"):
        return [(t, SUBTEXT_COLOR, False)]

    # Dry run headers
    if t.startswith("[Dry Run]"):
        tag = "[Dry Run]"
        rest = t[len(tag) :]
        if "Grace countdown" in rest:
            return [(tag, CMD_COLOR, True), (rest, HEADER_COLOR, True)]
        return [(tag, CMD_COLOR, True), (rest, SUB_CMD_COLOR, True)]

    # PowerShell CLR command preview line (including wrapped continuations)
    if (
        "powershell.exe" in t
        or "SetSuspendState" in t
        or "Add-Type" in t
        or "$true" in t
        or "$false" in t
    ):
        return [(t, ARG_COLOR, False)]

    # Wrapped continuation of session metadata line (e.g. "    0s ago @ 09:36:52)")
    if t.startswith("  ") and t.strip().endswith(")") and ("ago" in t or "@" in t or ":" in t):
        return [(t, WARN_COLOR, False)]

    return [(t, TEXT_COLOR, False)]


def setup_synthetic_brain(temp_root):
    """Creates a clean synthetic Antigravity brain dir for faithful CLI execution."""
    brain_dir = os.path.join(temp_root, "brain")
    now_iso = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.000Z")

    # 1. Calling session (will be excluded via ANTIGRAVITY_CONVERSATION_ID)
    caller_id = "f6154b92-1a8b-4e16-9179-243530109a13"
    caller_logs = os.path.join(brain_dir, caller_id, ".system_generated", "logs")
    os.makedirs(caller_logs, exist_ok=True)
    with open(os.path.join(caller_logs, "transcript.jsonl"), "w", encoding="utf-8") as f:
        f.write(json.dumps({
            "step_index": 1,
            "type": "USER_INPUT",
            "status": "DONE",
            "created_at": now_iso,
            "content": "/zzz"
        }) + "\n")

    # 2. Active sibling session running a background integration test task
    sibling_id = "71f654cf-9b2a-4c31-8e12-9a10bc4d2e88"
    sibling_logs = os.path.join(brain_dir, sibling_id, ".system_generated", "logs")
    sibling_tasks = os.path.join(brain_dir, sibling_id, ".system_generated", "tasks")
    os.makedirs(sibling_logs, exist_ok=True)
    os.makedirs(sibling_tasks, exist_ok=True)

    task_log_path = os.path.join(sibling_tasks, "task-149.log")
    with open(task_log_path, "w", encoding="utf-8") as f:
        f.write("Running integration test suite...\n")

    transcript_path = os.path.join(sibling_logs, "transcript.jsonl")
    entries = [
        {
            "step_index": 0,
            "type": "USER_INPUT",
            "status": "DONE",
            "created_at": now_iso,
            "content": "Run integration suite"
        },
        {
            "step_index": 149,
            "type": "TOOL_RESPONSE",
            "status": "DONE",
            "created_at": now_iso,
            "content": (
                f"Tool is running as a background task with task id: {sibling_id}/task-149\n"
                f"Task logs are available at: {task_log_path}\n"
            )
        }
    ]
    with open(transcript_path, "w", encoding="utf-8") as f:
        for e in entries:
            f.write(json.dumps(e) + "\n")

    return caller_id, sibling_id, transcript_path


def mark_sibling_idle(sibling_id, transcript_path):
    """Appends a realistic task-completion + settled planner response to the sibling transcript."""
    # Use a timestamp 20s in the past so the settle window completes immediately on next poll
    settled_iso = datetime.fromtimestamp(time.time() - 25, tz=timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.000Z")
    done_entries = [
        {
            "step_index": 150,
            "type": "SYSTEM_MESSAGE",
            "status": "DONE",
            "created_at": settled_iso,
            "content": f'Task id "{sibling_id}/task-149" finished with result: Command exited with code 0.'
        },
        {
            "step_index": 151,
            "type": "PLANNER_RESPONSE",
            "status": "DONE",
            "created_at": settled_iso,
            "content": "All 48 integration tests passed."
        }
    ]
    with open(transcript_path, "a", encoding="utf-8") as f:
        for e in done_entries:
            f.write(json.dumps(e) + "\n")


def run_agent_zzz(root_dir, args, env):
    bin_path = os.path.join(root_dir, "bin", "agent-zzz.js")
    res = subprocess.run(
        ["node", bin_path] + args,
        cwd=root_dir,
        env=env,
        capture_output=True,
        text=True,
        encoding="utf-8",
    )
    out = (res.stdout or "") + (res.stderr or "")
    return out.strip()


def generate_frames():
    root_dir = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", ".."))
    temp_root = tempfile.mkdtemp(prefix="agent_zzz_demo_")

    try:
        caller_id, sibling_id, transcript_path = setup_synthetic_brain(temp_root)

        env = os.environ.copy()
        env["ANTIGRAVITY_APP_DATA_DIR"] = temp_root
        env["ANTIGRAVITY_CONVERSATION_ID"] = caller_id

        # 1. Capture REAL `agent-zzz --check` output while sibling is active
        check_output = run_agent_zzz(root_dir, ["--check"], env)

        # 2. Capture REAL `agent-zzz --dry-run -d 30 --poll 1` while sibling finishes mid-wait
        def finish_later():
            time.sleep(2.4)
            mark_sibling_idle(sibling_id, transcript_path)

        worker = threading.Thread(target=finish_later, daemon=True)
        worker.start()
        dry_run_output = run_agent_zzz(root_dir, ["--dry-run", "-d", "30", "--poll", "1"], env)
        worker.join(timeout=5)

        frames = []
        f_temp = ImageDraw.Draw(Image.new("RGBA", (10, 10)))
        prompt = "❯ "
        prompt_w = f_temp.textbbox((0, 0), prompt, font=FONT_BOLD)[2]

        def add_hold(lines, n_frames, cursor_pos=None, subtitle="Terminal (950x520)"):
            frame = render_screen(lines, cursor_pos=cursor_pos, subtitle=subtitle)
            for _ in range(n_frames):
                frames.append(frame)
            return frame

        def animate_command(current_lines, comment, cmd_full, subtitle, chars_per_frame=1, hold_comment=14, hold_after=14):
            current_lines.append([(comment, OVERLAY_COLOR, False)])
            add_hold(current_lines, hold_comment, subtitle=subtitle)

            for i in range(1, len(cmd_full) + 1, chars_per_frame):
                partial = cmd_full[:i]
                hl = highlight_command(prompt, partial)
                drawn_w = prompt_w
                for text_part, _, is_b in hl[1:]:
                    drawn_w += f_temp.textbbox((0, 0), text_part, font=FONT_BOLD if is_b else FONT)[2]
                line_copy = list(current_lines)
                line_copy.append(hl)
                frames.append(
                    render_screen(
                        line_copy,
                        cursor_pos=(len(current_lines), PADDING + drawn_w),
                        subtitle=subtitle,
                    )
                )

            hl_full = highlight_command(prompt, cmd_full)
            current_lines.append(hl_full)
            add_hold(current_lines, hold_after, subtitle=subtitle)

        # =====================================================================
        # SCREEN 1: Non-mutating Pre-Flight Audit (`agent-zzz --check`)
        # =====================================================================
        sub1 = "Step 1/2: Pre-Flight Audit"
        lines_s1 = []

        # Initial blinking cursor pause (1.0s)
        add_hold([[("❯ ", PROMPT_COLOR, True)]], 15, cursor_pos=(0, PADDING + prompt_w), subtitle=sub1)

        animate_command(
            lines_s1,
            "# Step 1: Audit concurrent coding agents & Windows sleep states",
            "agent-zzz --check",
            subtitle=sub1,
            chars_per_frame=1,  # 1 char per frame @ 15 FPS = ~67ms/char (comfortable human typing)
            hold_comment=16,    # ~1.1s to read comment
            hold_after=14,      # ~0.9s before Enter output appears
        )

        # Stream audit output cleanly
        for raw_line in check_output.splitlines():
            for wrapped in wrap_plain_text(raw_line):
                lines_s1.append(parse_output_line_colors(wrapped))
        screen1_final = add_hold(lines_s1, 68, subtitle=sub1)  # ~4.5s comfortable read time!

        # =====================================================================
        # SCREEN 2: Wait for Sibling Agent -> Settle -> Dry-Run CLR Suspend
        # =====================================================================
        sub2 = "Step 2/2: Wait for Idle & Safe Suspend"
        lines_s2 = []

        # Clean screen transition pause (0.6s)
        add_hold([[("❯ ", PROMPT_COLOR, True)]], 9, cursor_pos=(0, PADDING + prompt_w), subtitle=sub2)

        animate_command(
            lines_s2,
            "# Step 2: Wait for sibling agent to finish, then count down safely",
            "agent-zzz --dry-run -d 30",
            subtitle=sub2,
            chars_per_frame=1,
            hold_comment=16,
            hold_after=14,
        )

        # Group real output into logical progressive beats so viewer sees live waiting!
        dry_lines = dry_run_output.splitlines()
        wait_block = []
        poll_lines = []
        settled_block = []
        dryrun_block = []

        stage = "wait"
        for ln in dry_lines:
            if "Still waiting on:" in ln:
                stage = "poll"
                poll_lines.append(ln)
            elif "settled into idle" in ln:
                stage = "settled"
                settled_block.append(ln)
            elif "Agent-zzz telemetry audit:" in ln or "[Dry Run]" in ln or stage == "dryrun":
                stage = "dryrun"
                dryrun_block.append(ln)
            elif stage == "wait":
                wait_block.append(ln)
            else:
                settled_block.append(ln)

        # Beat 1: Active sibling detected + waiting message
        for ln in wait_block:
            if not ln.strip() and not lines_s2[-1][0][0]:
                continue
            for wrapped in wrap_plain_text(ln):
                lines_s2.append(parse_output_line_colors(wrapped))
        add_hold(lines_s2, 32, subtitle=sub2)  # ~2.1s pause to read active task detection

        # Beat 2: Live polling updates (one by one)
        for ln in poll_lines[:2]:
            for wrapped in wrap_plain_text(ln):
                lines_s2.append(parse_output_line_colors(wrapped))
            add_hold(lines_s2, 24, subtitle=sub2)  # ~1.6s per poll tick

        # Beat 3: Sibling settled into idle!
        for ln in settled_block:
            for wrapped in wrap_plain_text(ln):
                lines_s2.append(parse_output_line_colors(wrapped))
        add_hold(lines_s2, 30, subtitle=sub2)  # ~2.0s pause on green idle confirmation

        # Beat 4: Dry run summary + native CLR suspend command (skip redundant second audit header to keep screen crisp)
        lines_s2.append([("", TEXT_COLOR, False)])
        for ln in dryrun_block:
            if ln.startswith("[Dry Run]") or "powershell.exe" in ln or "SetSuspendState" in ln:
                for wrapped in wrap_plain_text(ln):
                    lines_s2.append(parse_output_line_colors(wrapped))

        # Add clean prompt at end and hold generously (5.0s) before loop
        lines_s2.append([("", TEXT_COLOR, False)])
        lines_s2.append([(prompt, PROMPT_COLOR, True)])
        final_frame = add_hold(
            lines_s2,
            75,
            cursor_pos=(len(lines_s2) - 1, PADDING + prompt_w),
            subtitle=sub2,
        )

        return frames, screen1_final, final_frame
    finally:
        shutil.rmtree(temp_root, ignore_errors=True)


def save_gif(frames, screen1_png, final_png, gif_path):
    temp_dir = tempfile.mkdtemp(prefix="agent_zzz_gif_")
    try:
        for idx, f in enumerate(frames):
            f.save(os.path.join(temp_dir, f"frame_{idx:04d}.png"))

        palette_path = os.path.join(temp_dir, "palette.png")
        subprocess.run(
            [
                "ffmpeg", "-y",
                "-framerate", str(FPS),
                "-i", os.path.join(temp_dir, "frame_%04d.png"),
                "-vf", "palettegen=stats_mode=diff",
                palette_path,
            ],
            check=True,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
        )

        os.makedirs(os.path.dirname(gif_path), exist_ok=True)
        subprocess.run(
            [
                "ffmpeg", "-y",
                "-framerate", str(FPS),
                "-i", os.path.join(temp_dir, "frame_%04d.png"),
                "-i", palette_path,
                "-lavfi", "paletteuse=dither=bayer:bayer_scale=3",
                gif_path,
            ],
            check=True,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
        )

        size_kb = os.path.getsize(gif_path) / 1024
        print(f"Generated GIF: {gif_path} ({size_kb:.1f} KB, {len(frames) / FPS:.1f}s @ {FPS} FPS)")

        # Save temporary preview frames for visual inspection if requested
        if "--save-previews" in sys.argv:
            p1 = gif_path.replace(".gif", "-preview1.png")
            p2 = gif_path.replace(".gif", "-preview2.png")
            screen1_png.save(p1)
            final_png.save(p2)
            print(f"Saved preview PNGs: {p1}, {p2}")
    finally:
        shutil.rmtree(temp_dir, ignore_errors=True)


if __name__ == "__main__":
    root_dir = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", ".."))
    out_gif = os.path.join(root_dir, "docs", "assets", "agent-zzz-demo.gif")
    frames, s1_img, s2_img = generate_frames()
    save_gif(frames, s1_img, s2_img, out_gif)
