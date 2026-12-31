"""Plugin 1: Chaoxing Protocol Fast Mode (wraps chaoxing.exe with unified config & AI sync)."""
from __future__ import annotations

import asyncio
import os
import re
import subprocess
from pathlib import Path
from typing import Any, Awaitable, Callable

from core.config import BASE_DIR, DATA_DIR
from core.plugin_base import BasePlatformPlugin, PluginMeta


class ChaoxingFastPlugin(BasePlatformPlugin):
    meta = PluginMeta(
        id="chaoxing_fast",
        name="学习通 · 极速协议版",
        subtitle="无浏览器纯 HTTP 并发刷课（大部分无需扫脸的课程首选）",
        category="超星学习通",
        status="ready",
        engine_type="protocol",
        badge="推荐 · 并发",
        features=[
            "无需开浏览器，内存极低，锁屏可跑",
            "默认 4 章节并发，自动联动统一 AI 题库配置",
            "自动生成 config.ini，无需每次黑窗手敲密码",
        ],
    )

    async def run(
        self,
        settings: dict[str, Any],
        log: Callable[[str], Awaitable[None]],
        set_progress: Callable[[int, int, str], Awaitable[None]],
    ) -> None:
        cfg = settings.get("chaoxing_fast", {})
        ai = settings.get("ai", {})
        default_exe = BASE_DIR / "bin" / "chaoxing.exe"
        exe = Path(str(cfg.get("exe_path") or "").strip() or default_exe)
        if not exe.is_file():
            await log(f"[ERROR] 找不到 chaoxing.exe: {exe}")
            await log("请在界面中检查「chaoxing.exe 路径」配置。")
            return

        use_cookies = bool(cfg.get("use_cookies", False))
        username = str(cfg.get("username", "")).strip()
        password = str(cfg.get("password", "")).strip()
        if not use_cookies and (not username or not password):
            await log("[ERROR] 请先填写学习通手机号/密码，或开启 Cookie 登录。")
            return

        runtime_dir = DATA_DIR / "runtime"
        runtime_dir.mkdir(parents=True, exist_ok=True)
        ini_path = runtime_dir / "chaoxing_fast.ini"

        speed = max(1.0, min(2.0, float(cfg.get("speed") or 1.5)))
        jobs = max(1, min(8, int(cfg.get("jobs") or 4)))
        raw_courses = cfg.get("course_list", "")
        if isinstance(raw_courses, list):
            course_list = ",".join(str(x).strip() for x in raw_courses if str(x).strip())
        else:
            course_list = str(raw_courses or "").strip()

        lines = [
            "[common]",
            f"use_cookies={'true' if use_cookies else 'false'}",
            f"username={username}",
            f"password={password}",
            f"course_list={course_list}",
            f"speed={speed}",
            f"jobs={jobs}",
            "notopen_action=retry",
        ]

        if cfg.get("use_ai_tiku") and ai.get("api_key"):
            lines.extend([
                "",
                "[tiku]",
                "provider=AI",
                f"submit={'true' if cfg.get('submit_quiz') else 'false'}",
                "cover_rate=0.9",
                "delay=1.0",
                f"endpoint={str(ai.get('base_url', '')).rstrip('/')}",
                f"key={ai.get('api_key', '')}",
                f"model={ai.get('model', 'deepseek-chat')}",
                "min_interval_seconds=2",
                "true_list=正确,对,√,是",
                "false_list=错误,错,×,否,不对,不正确",
            ])

        ini_path.write_text("\n".join(lines) + "\n", encoding="utf-8")
        await log(f"[INFO] 已生成配置: {ini_path} (speed={speed}x, jobs={jobs})")
        await set_progress(0, 100, "正在启动协议引擎...")

        creationflags = getattr(subprocess, "CREATE_NO_WINDOW", 0) if os.name == "nt" else 0
        extra_kwargs: dict[str, Any] = {"creationflags": creationflags} if creationflags else {}

        proc = await asyncio.create_subprocess_exec(
            str(exe),
            "-c",
            str(ini_path),
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.STDOUT,
            cwd=str(exe.parent),
            **extra_kwargs,
        )

        prog_re = re.compile(r"unfinished task:\s*(\d+)")
        initial_total: int | None = None

        async def _kill_process_tree(pid: int) -> None:
            if os.name == "nt":
                for cmd in (
                    ["taskkill", "/F", "/T", "/PID", str(pid)],
                    ["taskkill", "/F", "/IM", exe.name],
                ):
                    try:
                        killer = await asyncio.create_subprocess_exec(
                            *cmd,
                            stdout=asyncio.subprocess.DEVNULL,
                            stderr=asyncio.subprocess.DEVNULL,
                            creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
                        )
                        await asyncio.wait_for(killer.wait(), timeout=5.0)
                    except Exception:
                        pass
            try:
                proc.kill()
            except (ProcessLookupError, Exception):
                pass

        stop_wait_task = asyncio.create_task(self.stop_event.wait())
        stopped = False
        try:
            assert proc.stdout is not None
            while True:
                if self.stop_event.is_set():
                    stopped = True
                    await log("[INFO] 正在终止 chaoxing.exe 进程树...")
                    await _kill_process_tree(proc.pid)
                    break

                read_task = asyncio.create_task(proc.stdout.readline())
                done_tasks, _ = await asyncio.wait(
                    {read_task, stop_wait_task},
                    return_when=asyncio.FIRST_COMPLETED,
                )
                if stop_wait_task in done_tasks:
                    stopped = True
                    read_task.cancel()
                    try:
                        await read_task
                    except (asyncio.CancelledError, Exception):
                        pass
                    await log("[INFO] 正在终止 chaoxing.exe 进程树...")
                    await _kill_process_tree(proc.pid)
                    break

                raw = read_task.result()
                if not raw:
                    break
                line = raw.decode("utf-8", errors="replace").rstrip()
                if not line:
                    continue
                await log(line)
                m = prog_re.search(line)
                if m:
                    rem = int(m.group(1))
                    if initial_total is None or rem > initial_total:
                        initial_total = max(rem, 1)
                    done = max(0, initial_total - rem)
                    await set_progress(done, initial_total, f"剩余任务点 {rem}")
                elif "当前章节:" in line:
                    title = line.split("当前章节:", 1)[-1].strip()
                    await set_progress(self.progress_done, self.progress_total or 100, f"学习中: {title[:36]}")

            if stopped:
                try:
                    await asyncio.wait_for(proc.wait(), timeout=2.0)
                except asyncio.TimeoutError:
                    pass
                await log("[INFO] chaoxing.exe 已停止")
            else:
                rc = await proc.wait()
                await log(f"[INFO] chaoxing.exe 退出，代码 {rc}")
        finally:
            if not stop_wait_task.done():
                stop_wait_task.cancel()
                try:
                    await stop_wait_task
                except (asyncio.CancelledError, Exception):
                    pass
            if proc.returncode is None:
                await _kill_process_tree(proc.pid)
