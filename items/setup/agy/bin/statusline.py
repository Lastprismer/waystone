#!/usr/bin/env python3
"""Custom Antigravity CLI (agy) statusline script.

Reads the live session state JSON piped on stdin by `agy` and prints a compact
single-line status bar with:
  - Current context usage vs. target budget (defaults to 500k, or follows
    AGY_STATUSLINE_TARGET / AGY_CLI_AUTO_COMPACT_OVERRIDE)
  - Cumulative session input/output tokens (true cumulative input read
    incrementally from the session's transcript.jsonl, since agy's
    context_window.total_input_tokens reports only the active window size)
  - Active model pool's 5-hour & weekly remaining quota (+ 5h reset countdown)
  - Full conversation/session ID (easy to copy for session-view)

Optional environment variables:
  AGY_STATUSLINE_TARGET         Override budget (e.g. 500000, 500K, 0.5M, 50%)
  AGY_CLI_AUTO_COMPACT_OVERRIDE Used as fallback budget if TARGET is unset
  AGY_STATUSLINE_CACHE_DIR      Override incremental transcript cache directory
  AGY_STATUSLINE_DUMP           If set to a file path, dumps raw stdin JSON for inspection
"""

import json
import os
import re
import sys
from pathlib import Path
from typing import Any, Dict, Optional, Tuple

RESET = "\033[0m"
DIM = "\033[2m"
CYAN = "\033[36m"
GREEN = "\033[32m"
YELLOW = "\033[33m"
RED = "\033[31m"


def fmt_tokens(value: Optional[float]) -> str:
    if value is None:
        return "-"
    n = float(value)
    if n >= 1_000_000:
        s = f"{n / 1_000_000:.2f}".rstrip("0").rstrip(".")
        return f"{s}M"
    if n >= 1_000:
        s = f"{n / 1_000:.1f}"
        if s.endswith(".0"):
            s = s[:-2]
        return f"{s}k"
    return str(int(round(n)))


def fmt_duration(seconds: Optional[float]) -> str:
    if seconds is None or seconds < 0:
        return ""
    total = int(seconds)
    days, rem = divmod(total, 86400)
    hours, rem = divmod(rem, 3600)
    mins = rem // 60
    if days > 0:
        return f"{days}d{hours}h"
    if hours > 0:
        return f"{hours}h{mins:02d}m"
    return f"{mins}m"


def parse_budget(raw: str, window_size: float) -> Optional[float]:
    if not raw:
        return None
    s = raw.strip()
    m = re.fullmatch(r"([0-9]+(?:\.[0-9]+)?)\s*(%|k|K|m|M)?", s)
    if not m:
        return None
    num = float(m.group(1))
    unit = m.group(2)
    if unit == "%":
        return window_size * (num / 100.0) if window_size > 0 else None
    if unit in ("k", "K"):
        return num * 1_000.0
    if unit in ("m", "M"):
        return num * 1_000_000.0
    return num


def to_float(val: Any) -> Optional[float]:
    if isinstance(val, (int, float)) and not isinstance(val, bool):
        return float(val)
    return None


def color_by_remaining(pct: float) -> str:
    if pct >= 50.0:
        return GREEN
    if pct >= 20.0:
        return YELLOW
    return RED


def extract_context_used(cw: Dict[str, Any], window_size: float) -> Optional[float]:
    for key in ("current_tokens", "used_tokens"):
        v = to_float(cw.get(key))
        if v is not None:
            return v

    cu = cw.get("current_usage")
    if isinstance(cu, dict):
        parts = [
            to_float(cu.get("input_tokens")),
            to_float(cu.get("cache_read_input_tokens")),
            to_float(cu.get("cache_creation_input_tokens")),
        ]
        present = [p for p in parts if p is not None]
        if present and sum(present) > 0:
            return sum(present)

    used_pct = to_float(cw.get("used_percentage"))
    if used_pct is not None and window_size > 0:
        return (used_pct / 100.0) * window_size

    return None


def resolve_transcript_path(data: Dict[str, Any], cid: str) -> Optional[Path]:
    raw_tp = data.get("transcript_path")
    if isinstance(raw_tp, str) and raw_tp.strip():
        tp = Path(raw_tp.strip())
        if tp.is_file():
            return tp
        # agy CLI sometimes emits ~/.gemini/antigravity/brain/... instead of antigravity-cli.
        fixed = raw_tp.strip().replace("/.gemini/antigravity/brain/", "/.gemini/antigravity-cli/brain/")
        if fixed != raw_tp.strip():
            tp_cli = Path(fixed)
            if tp_cli.is_file():
                return tp_cli

    if cid and "/" not in cid and "\\" not in cid and ".." not in cid:
        rel = Path("brain") / cid / ".system_generated" / "logs" / "transcript.jsonl"
        candidates = []
        app_dir = os.environ.get("ANTIGRAVITY_APP_DATA_DIR")
        if app_dir:
            candidates.append(Path(app_dir) / rel)
        home = Path.home()
        candidates.append(home / ".gemini" / "antigravity-cli" / rel)
        candidates.append(home / ".gemini" / "antigravity" / rel)
        for cand in candidates:
            if cand.is_file():
                return cand

    return None


def cache_file_path(cid: str) -> Optional[Path]:
    if not cid:
        return None
    safe_id = re.sub(r"[^A-Za-z0-9._-]", "_", cid)
    base_env = os.environ.get("AGY_STATUSLINE_CACHE_DIR")
    if base_env:
        base = Path(base_env)
    else:
        xdg = os.environ.get("XDG_CACHE_HOME")
        base = (Path(xdg) if xdg else Path.home() / ".cache") / "agy-statusline"
    return base / f"{safe_id}.json"


def read_transcript_totals(
    transcript_path: Path, cid: str
) -> Optional[Tuple[int, int, int]]:
    """Return (uncached_in, cache_read_in, out) summed over PLANNER_RESPONSE records."""
    try:
        st = transcript_path.stat()
    except OSError:
        return None

    path_str = str(transcript_path)
    inode = st.st_ino
    size = st.st_size

    offset = 0
    uncached_in = 0
    cache_in = 0
    out_tokens = 0

    cpath = cache_file_path(cid)
    if cpath is not None:
        try:
            cached = json.loads(cpath.read_text(encoding="utf-8"))
            if (
                isinstance(cached, dict)
                and cached.get("path") == path_str
                and cached.get("inode") == inode
                and isinstance(cached.get("offset"), int)
                and 0 <= cached["offset"] <= size
            ):
                offset = cached["offset"]
                uncached_in = int(cached.get("uncached_in", 0))
                cache_in = int(cached.get("cache_in", 0))
                out_tokens = int(cached.get("out", 0))
        except (OSError, ValueError, TypeError):
            offset = 0

    if offset < size:
        new_offset = offset
        try:
            with transcript_path.open("rb") as f:
                f.seek(offset)
                while True:
                    line = f.readline()
                    if not line:
                        break
                    if not line.endswith(b"\n"):
                        # Partial line currently being written; revisit next tick.
                        break
                    new_offset += len(line)
                    if b"PLANNER_RESPONSE" not in line:
                        continue
                    try:
                        rec = json.loads(line.decode("utf-8", errors="replace"))
                    except ValueError:
                        continue
                    if not isinstance(rec, dict) or rec.get("type") != "PLANNER_RESPONSE":
                        continue
                    v_in = rec.get("input_tokens")
                    v_cache = rec.get("cache_read_tokens")
                    v_out = rec.get("output_tokens")
                    if isinstance(v_in, (int, float)) and not isinstance(v_in, bool):
                        uncached_in += int(v_in)
                    if isinstance(v_cache, (int, float)) and not isinstance(v_cache, bool):
                        cache_in += int(v_cache)
                    if isinstance(v_out, (int, float)) and not isinstance(v_out, bool):
                        out_tokens += int(v_out)
        except OSError:
            return None

        if cpath is not None and new_offset != offset:
            try:
                cpath.parent.mkdir(parents=True, exist_ok=True)
                tmp = cpath.with_name(f".{cpath.name}.{os.getpid()}.tmp")
                payload = {
                    "path": path_str,
                    "inode": inode,
                    "offset": new_offset,
                    "uncached_in": uncached_in,
                    "cache_in": cache_in,
                    "out": out_tokens,
                }
                tmp.write_text(json.dumps(payload, separators=(",", ":")), encoding="utf-8")
                os.replace(tmp, cpath)
            except OSError:
                pass

    return uncached_in, cache_in, out_tokens


def format_quota(data: Dict[str, Any]) -> Optional[str]:
    quota = data.get("quota")
    if not isinstance(quota, dict):
        return None

    model = data.get("model")
    model_name = ""
    if isinstance(model, dict):
        model_name = str(model.get("id") or model.get("display_name") or "").lower()

    is_3p = bool(model_name) and ("gemini" not in model_name)
    prefix = "3p" if is_3p else "gemini"
    q5 = quota.get(f"{prefix}-5h")
    qw = quota.get(f"{prefix}-weekly")

    segs = []
    if isinstance(q5, dict):
        rem = to_float(q5.get("remaining_fraction"))
        if rem is not None:
            pct = rem * 100.0
            c = color_by_remaining(pct)
            rst = fmt_duration(to_float(q5.get("reset_in_seconds")))
            rst_str = f" {DIM}({rst}){RESET}" if rst else ""
            label = "3p-5h" if is_3p else "5h"
            segs.append(f"{DIM}{label}{RESET} {c}{pct:.0f}%{RESET}{rst_str}")

    if isinstance(qw, dict):
        rem = to_float(qw.get("remaining_fraction"))
        if rem is not None:
            pct = rem * 100.0
            c = color_by_remaining(pct)
            segs.append(f"{DIM}wk{RESET} {c}{pct:.0f}%{RESET}")

    return " ".join(segs) if segs else None


def main() -> int:
    raw_stdin = sys.stdin.read()
    dump_path = os.environ.get("AGY_STATUSLINE_DUMP")
    if dump_path:
        try:
            with open(dump_path, "w", encoding="utf-8") as f:
                f.write(raw_stdin)
        except OSError:
            pass

    if not raw_stdin.strip():
        return 0

    try:
        data = json.loads(raw_stdin)
    except json.JSONDecodeError:
        return 0

    if not isinstance(data, dict):
        return 0

    cw = data.get("context_window")
    if not isinstance(cw, dict):
        cw = {}

    window_size = to_float(cw.get("context_window_size")) or 1_000_000.0
    ctx_used = extract_context_used(cw, window_size)

    budget_env = (
        os.environ.get("AGY_STATUSLINE_TARGET")
        or os.environ.get("AGY_CLI_AUTO_COMPACT_OVERRIDE")
        or ""
    )
    target_budget = parse_budget(budget_env, window_size) or 500_000.0

    cid_raw = data.get("conversation_id") or data.get("session_id")
    cid = cid_raw.strip() if isinstance(cid_raw, str) else ""

    parts = []

    # 1. Context usage vs target budget (default 500k)
    if ctx_used is not None:
        pct = (ctx_used / target_budget) * 100.0 if target_budget > 0 else 0.0
        color = GREEN if pct < 60.0 else (YELLOW if pct < 85.0 else RED)
        parts.append(
            f"{DIM}ctx{RESET} {color}{fmt_tokens(ctx_used)}/{fmt_tokens(target_budget)} ({pct:.1f}%){RESET}"
        )
    else:
        used_pct = to_float(cw.get("used_percentage"))
        if used_pct is not None:
            parts.append(f"{DIM}ctx{RESET} {GREEN}{used_pct:.1f}%{RESET}")
        else:
            parts.append(f"{DIM}ctx 0/{fmt_tokens(target_budget)} (0.0%){RESET}")

    # 2. Cumulative session input/output tokens
    stdin_out = to_float(cw.get("total_output_tokens"))
    tp = resolve_transcript_path(data, cid)
    totals = read_transcript_totals(tp, cid) if tp is not None else None

    if totals is not None:
        uncached_in, cache_in, tr_out = totals
        total_in = uncached_in + cache_in
        total_out = max(stdin_out or 0.0, float(tr_out))
        if total_in > 0:
            if cache_in > 0:
                in_part = f"in {fmt_tokens(total_in)} {DIM}({fmt_tokens(uncached_in)} new){RESET}"
            else:
                in_part = f"in {fmt_tokens(uncached_in)}"
            parts.append(f"{DIM}Σ{RESET} {in_part} out {fmt_tokens(total_out)}")
        elif total_out > 0 or stdin_out is not None:
            parts.append(f"{DIM}Σ{RESET} out {fmt_tokens(total_out)}")
    elif stdin_out is not None:
        parts.append(f"{DIM}Σ{RESET} out {fmt_tokens(stdin_out)}")

    # 3. 5h / weekly remaining quota for active model pool (gemini vs 3p)
    q_str = format_quota(data)
    if q_str:
        parts.append(q_str)

    # 4. Conversation / session ID (full UUID for easy copy to session-view)
    if cid:
        parts.append(f"{DIM}id{RESET} {CYAN}{cid}{RESET}")

    sep = f" {DIM}│{RESET} "
    sys.stdout.write(sep.join(parts) + "\n")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
