"""Plugin 5: Zaizhexue (ZJOOC) Automation - Chapters (3-tier), Homework & AI Exam."""
from __future__ import annotations

import os
import re
from typing import Any, Awaitable, Callable

from core.browser import run_ego_worker
from core.plugin_base import BasePlatformPlugin, PluginMeta


class ZaizhexuePlugin(BasePlatformPlugin):
    meta = PluginMeta(
        id="zaizhexue",
        name="在浙学 · 章节/作业/AI考试",
        subtitle="支持选课、章节三级加速标绿、作业探库重做与 AI 单次考试",
        category="在浙学 (ZJOOC)",
        status="ready",
        engine_type="ego-lite",
        login_url="https://www.zjooc.cn/ucenter/student/course/build/list",
        badge="全功能",
        features=[
            "章节内容三级策略：直跳标绿 → 16x免播进度上报 → 16x低画质实播兜底",
            "作业自动识别次数：>=2次快速过掉拿官方答案重做，1次机会直接 AI 作答",
            "考试严格走内置 AI 单次认真作答，支持先保存草稿或自动交卷",
        ],
    )

    async def run(
        self,
        settings: dict[str, Any],
        log: Callable[[str], Awaitable[None]],
        set_progress: Callable[[int, int, str], Awaitable[None]],
    ) -> None:
        cfg = settings.get("zaizhexue", {})
        browser = settings.get("browser", {})
        prog_re = re.compile(r"^PROGRESS:(\d+)/(\d+)\|(.*)$")

        async def _on_line(line: str) -> None:
            m = prog_re.match(line.strip())
            if m:
                await set_progress(int(m.group(1)), int(m.group(2)), m.group(3).strip())
            else:
                await log(line)

        payload = {
            "spaceName": browser.get("task_space", "CourseHub统一空间"),
            "courseUrl": cfg.get("course_url", "https://www.zjooc.cn/ucenter/student/course/build/list"),
            "selectedCourseName": str(cfg.get("selected_course_name", "")).strip(),
            "selectedCourseId": str(cfg.get("selected_course_id", "")).strip(),
            "selectedBatchId": str(cfg.get("selected_batch_id", "")).strip(),
            "doChapters": bool(cfg.get("do_chapters", True)),
            "doHomework": bool(cfg.get("do_homework", True)),
            "doExam": bool(cfg.get("do_exam", False)),
            "autoSubmit": bool(cfg.get("auto_submit", True)),
            "fastProbeRetake": bool(cfg.get("fast_probe_retake", True)),
            "videoSpeed": float(cfg.get("video_speed", 16) or 16),
            "skipCompleted": bool(cfg.get("skip_completed", True)),
            "aiEndpoint": f"http://127.0.0.1:{os.environ.get('COURSEHUB_PORT', '18620')}/api/ai/solve",
        }

        await set_progress(0, 100, "连接在浙学页面...")
        rc = await run_ego_worker(
            "zaizhexue_worker.mjs",
            payload,
            _on_line,
            custom_ego_path=browser.get("ego_path", ""),
            stop_event=self.stop_event,
        )
        await log(f"[INFO] 在浙学 worker 结束 (code={rc})")
        if rc != 0 and not self.stop_event.is_set():
            raise RuntimeError(f"在浙学任务未正常完成 (code={rc})，请查看运行日志")
