"""Unified ego-lite browser detector and async worker runner."""
from __future__ import annotations

import asyncio
import glob
import os
import shutil
import subprocess
from pathlib import Path
from typing import Awaitable, Callable

from core.config import BASE_DIR, DATA_DIR

LogCallback = Callable[[str], Awaitable[None]]


def find_ego_browser(custom_path: str = "") -> str | None:
    if custom_path and Path(custom_path).is_file():
        return str(Path(custom_path))
    which = shutil.which("ego-browser.exe") or shutil.which("ego-browser")
    if which:
        return which
    userprofile = os.environ.get("USERPROFILE", "")
    pf = os.environ.get("ProgramFiles", r"C:\Program Files")
    pf86 = os.environ.get("ProgramFiles(x86)", r"C:\Program Files (x86)")
    local_app = os.environ.get("LOCALAPPDATA", "")
    candidates = [
        os.path.join(userprofile, r".local\share\ego\active_version_dir\ego-browser.exe"),
        os.path.join(pf, r"Citro Labs\ego lite\Application\*\ego-browser.exe"),
        os.path.join(pf86, r"Citro Labs\ego lite\Application\*\ego-browser.exe"),
        os.path.join(local_app, r"Programs\ego lite\Application\*\ego-browser.exe"),
    ]
    for pattern in candidates:
        hits = glob.glob(pattern)
        if hits:
            return hits[0]
    return None


def find_ego_gui(custom_path: str = "") -> str | None:
    """Finds the visible ego lite GUI binary (`ego.exe`) so closed windows can be reopened."""
    candidates: list[str] = []
    if custom_path:
        p = Path(custom_path)
        if p.name.lower() == "ego.exe" and p.is_file():
            return str(p)
        candidates.extend([str(p.parent / "ego.exe"), str(p.parent.parent / "ego.exe")])
    pf = os.environ.get("ProgramFiles", r"C:\Program Files")
    pf86 = os.environ.get("ProgramFiles(x86)", r"C:\Program Files (x86)")
    local_app = os.environ.get("LOCALAPPDATA", "")
    candidates.extend(
        [
            os.path.join(pf, r"Citro Labs\ego lite\Application\ego.exe"),
            os.path.join(pf86, r"Citro Labs\ego lite\Application\ego.exe"),
            os.path.join(local_app, r"Programs\ego lite\Application\ego.exe"),
        ]
    )
    for c in candidates:
        if c and Path(c).is_file():
            return str(Path(c))
    return None


def is_ego_gui_running() -> bool:
    if os.name != "nt":
        return False
    try:
        out = subprocess.check_output(
            ["tasklist", "/FI", "IMAGENAME eq ego.exe", "/NH"],
            stderr=subprocess.DEVNULL,
            creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
            timeout=3,
        ).decode("gbk", errors="ignore")
        return "ego.exe" in out.lower()
    except Exception:
        return False


def bring_ego_gui_to_front() -> bool:
    """Restores and brings any visible or minimized ego.exe window to the foreground on Windows."""
    if os.name != "nt":
        return False
    try:
        import ctypes
        from ctypes import wintypes

        # Collect PIDs of ego.exe processes
        out = subprocess.check_output(
            ["tasklist", "/FI", "IMAGENAME eq ego.exe", "/FO", "CSV", "/NH"],
            stderr=subprocess.DEVNULL,
            creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
            timeout=3,
        ).decode("gbk", errors="ignore")
        ego_pids: set[int] = set()
        for line in out.splitlines():
            parts = [p.strip().strip('"') for p in line.split(",")]
            if len(parts) >= 2 and parts[0].lower() == "ego.exe":
                try:
                    ego_pids.add(int(parts[1]))
                except ValueError:
                    pass
        if not ego_pids:
            return False

        user32 = ctypes.windll.user32
        kernel32 = ctypes.windll.kernel32
        user32.GetForegroundWindow.restype = wintypes.HWND
        user32.GetWindow.argtypes = [wintypes.HWND, wintypes.UINT]
        user32.GetWindow.restype = wintypes.HWND
        user32.GetWindowTextLengthW.argtypes = [wintypes.HWND]
        user32.IsWindowVisible.argtypes = [wintypes.HWND]
        user32.IsIconic.argtypes = [wintypes.HWND]
        user32.ShowWindow.argtypes = [wintypes.HWND, ctypes.c_int]
        user32.BringWindowToTop.argtypes = [wintypes.HWND]
        user32.SetForegroundWindow.argtypes = [wintypes.HWND]
        user32.SetWindowPos.argtypes = [
            wintypes.HWND,
            wintypes.HWND,
            ctypes.c_int,
            ctypes.c_int,
            ctypes.c_int,
            ctypes.c_int,
            wintypes.UINT,
        ]
        user32.GetWindowThreadProcessId.argtypes = [wintypes.HWND, ctypes.POINTER(wintypes.DWORD)]
        user32.AttachThreadInput.argtypes = [wintypes.DWORD, wintypes.DWORD, wintypes.BOOL]
        candidates: list[tuple[int, int]] = []

        WNDENUMPROC = ctypes.WINFUNCTYPE(wintypes.BOOL, wintypes.HWND, wintypes.LPARAM)

        def _enum_cb(hwnd: int, _lparam: int) -> bool:
            pid = wintypes.DWORD(0)
            user32.GetWindowThreadProcessId(hwnd, ctypes.byref(pid))
            if pid.value not in ego_pids:
                return True
            if user32.GetWindow(hwnd, 4):  # GW_OWNER -> skip owned popup/tool windows
                return True
            title_len = user32.GetWindowTextLengthW(hwnd)
            is_vis = bool(user32.IsWindowVisible(hwnd))
            is_min = bool(user32.IsIconic(hwnd))
            if (is_vis or is_min) and title_len > 0:
                candidates.append((hwnd, title_len))
            return True

        user32.EnumWindows(WNDENUMPROC(_enum_cb), 0)
        if not candidates:
            return False

        target_hwnd = candidates[0][0]
        SW_RESTORE = 9
        SW_SHOW = 5
        HWND_TOPMOST = wintypes.HWND(-1)
        HWND_NOTOPMOST = wintypes.HWND(-2)
        SWP_NOMOVE = 0x0002
        SWP_NOSIZE = 0x0001
        SWP_SHOWWINDOW = 0x0040

        if user32.IsIconic(target_hwnd):
            user32.ShowWindow(target_hwnd, SW_RESTORE)
        else:
            user32.ShowWindow(target_hwnd, SW_SHOW)

        fg_hwnd = user32.GetForegroundWindow()
        fg_tid = user32.GetWindowThreadProcessId(fg_hwnd, None) if fg_hwnd else 0
        cur_tid = kernel32.GetCurrentThreadId()
        tgt_tid = user32.GetWindowThreadProcessId(target_hwnd, None)

        attached_fg = False
        attached_tgt = False
        try:
            if fg_tid and fg_tid != cur_tid:
                attached_fg = bool(user32.AttachThreadInput(cur_tid, fg_tid, True))
            if tgt_tid and tgt_tid != cur_tid:
                attached_tgt = bool(user32.AttachThreadInput(cur_tid, tgt_tid, True))
            user32.SetWindowPos(target_hwnd, HWND_TOPMOST, 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE | SWP_SHOWWINDOW)
            user32.SetWindowPos(target_hwnd, HWND_NOTOPMOST, 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE | SWP_SHOWWINDOW)
            user32.BringWindowToTop(target_hwnd)
            user32.SetForegroundWindow(target_hwnd)
        finally:
            if attached_tgt:
                user32.AttachThreadInput(cur_tid, tgt_tid, False)
            if attached_fg:
                user32.AttachThreadInput(cur_tid, fg_tid, False)
        return True
    except Exception:
        return False


def ensure_ego_gui_open(custom_path: str = "") -> bool:
    """Starts ego.exe ONLY when ego lite is completely closed (never spawns duplicate blank spaces)."""
    if is_ego_gui_running():
        bring_ego_gui_to_front()
        return False
    gui = find_ego_gui(custom_path)
    if not gui:
        return False
    try:
        subprocess.Popen(
            [gui],
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
        )
        return True
    except Exception:
        return False


def file_url(path: Path) -> str:
    return path.resolve().as_uri()


async def run_ego_worker(
    worker_name: str,
    payload: dict,
    log_cb: LogCallback,
    custom_ego_path: str = "",
    stop_event: asyncio.Event | None = None,
) -> int:
    """Executes a `.mjs` worker inside ego-browser's built-in Node.js runtime.

    Passes configuration through a dedicated JSON file under `data/runtime/`
    so there are no CLI escaping issues and supports fast stop via `stop.flag`.
    """
    ego = find_ego_browser(custom_ego_path)
    if not ego:
        await log_cb("[ERROR] 未检测到 ego-browser.exe，请先安装 ego lite (https://lite.ego.app/) 或在设置中指定路径")
        return 127

    worker_path = BASE_DIR / "workers" / worker_name
    if not worker_path.is_file():
        await log_cb(f"[ERROR] 缺少 worker 脚本: {worker_path}")
        return 2

    runtime_dir = DATA_DIR / "runtime"
    runtime_dir.mkdir(parents=True, exist_ok=True)
    job_file = runtime_dir / f"{worker_path.stem}.job.json"
    stop_flag = runtime_dir / f"{worker_path.stem}.stop.flag"
    stream_log = runtime_dir / f"{worker_path.stem}.stream.log"
    if stop_flag.exists():
        stop_flag.unlink(missing_ok=True)
    if stream_log.exists():
        stream_log.unlink(missing_ok=True)

    import json

    job_payload = dict(payload)
    job_payload["_runtime_dir"] = str(runtime_dir).replace("\\", "/")
    job_payload["_stop_flag"] = str(stop_flag).replace("\\", "/")
    job_payload["_log_file"] = str(stream_log).replace("\\", "/")
    job_file.write_text(json.dumps(job_payload, ensure_ascii=False, indent=2), encoding="utf-8")

    # Avoid spaces inside `-e` argument so Windows argument splitting never breaks.
    import_expr = f"import('{file_url(worker_path)}')"
    await log_cb(f"[BROWSER] 启动 ego-lite worker: {worker_name}")

    creationflags = getattr(subprocess, "CREATE_NO_WINDOW", 0) if os.name == "nt" else 0
    extra_kwargs = {"creationflags": creationflags} if creationflags else {}

    proc = await asyncio.create_subprocess_exec(
        ego,
        "nodejs",
        "-e",
        import_expr,
        stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.PIPE,
        cwd=str(BASE_DIR),
        **extra_kwargs,
    )

    used_stream_log = False
    tail_offset = 0
    tail_done = asyncio.Event()

    async def _drain_stream_log() -> None:
        nonlocal used_stream_log, tail_offset
        if not stream_log.exists():
            return
        try:
            data = stream_log.read_bytes()
        except OSError:
            return
        if len(data) <= tail_offset:
            return
        chunk = data[tail_offset:]
        last_nl = chunk.rfind(b"\n")
        if last_nl == -1:
            if not tail_done.is_set():
                return
            to_decode = chunk
            tail_offset = len(data)
        else:
            to_decode = chunk[: last_nl + 1]
            tail_offset += last_nl + 1
        used_stream_log = True
        for ln in to_decode.decode("utf-8", errors="replace").splitlines():
            line = ln.rstrip()
            if line:
                await log_cb(line)

    async def _tail_loop() -> None:
        while not tail_done.is_set():
            await _drain_stream_log()
            await asyncio.sleep(0.25)
        await _drain_stream_log()

    async def _pump(stream: asyncio.StreamReader | None, prefix: str) -> None:
        if stream is None:
            return
        while True:
            line = await stream.readline()
            if not line:
                break
            text = line.decode("utf-8", errors="replace").rstrip()
            if not text:
                continue
            if used_stream_log and not any(k in text for k in ("ERROR", "Error", "Exception")):
                continue
            await log_cb(f"{prefix}{text}")

    async def _watch_stop() -> None:
        if stop_event is None:
            return
        await stop_event.wait()
        stop_flag.write_text("stop", encoding="utf-8")
        await log_cb("[BROWSER] 已写入即时停止信号，等待 worker 安全收尾...")
        try:
            await asyncio.wait_for(proc.wait(), timeout=8.0)
        except asyncio.TimeoutError:
            try:
                proc.terminate()
            except ProcessLookupError:
                pass

    stop_task = asyncio.create_task(_watch_stop())
    tail_task = asyncio.create_task(_tail_loop())
    try:
        await asyncio.gather(
            _pump(proc.stdout, ""),
            _pump(proc.stderr, "[ego] "),
        )
        rc = await proc.wait()
    finally:
        tail_done.set()
        try:
            await asyncio.wait_for(tail_task, timeout=2.0)
        except Exception:
            tail_task.cancel()
        stop_task.cancel()
        stop_flag.unlink(missing_ok=True)
    return rc
