"""Plugin 3: ICVE Smart Course & AI Exam Solver (standalone, zero Antigravity dependency)."""
from __future__ import annotations

import os
import re
from typing import Any, Awaitable, Callable

from core.browser import run_ego_worker
from core.plugin_base import BasePlatformPlugin, PluginMeta


class IcveSmartPlugin(BasePlatformPlugin):
    meta = PluginMeta(
        id="icve",
        name="智慧职教 · 刷课与AI刷题",
        subtitle="自动刷课与 AI 辅助答题，支持选课与交卷前复查",
        category="智慧职教 (ICVE)",
        status="ready",
        engine_type="ego-lite",
        login_url="https://ai.icve.com.cn/app/my-excellent-home",
        badge="AI 刷题",
        features=[
            "直连内置 AI 答题服务（DeepSeek/硅基流动/OpenAI/Ollama）",
            "保留全部安全护栏：题量核对、混排分桶、交卷前全量复查",
            "自动解码 getImageLatex 公式、自动清弹窗、支持演习模式",
        ],
    )

    async def run(
        self,
        settings: dict[str, Any],
        log: Callable[[str], Awaitable[None]],
        set_progress: Callable[[int, int, str], Awaitable[None]],
    ) -> None:
        cfg = settings.get("icve", {})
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
            "courseUrl": cfg.get("course_url", "https://ai.icve.com.cn/app/my-excellent-home"),
            "selectedCourseName": str(cfg.get("selected_course_name", "")).strip(),
            "selectedCourseId": str(cfg.get("selected_course_id", "")).strip(),
            "selectedCourseInfoId": str(cfg.get("selected_course_info_id", "")).strip(),
            "selectedCourseUrl": str(cfg.get("selected_course_url", "")).strip(),
            "mode": cfg.get("mode", "exam_ai"),
            "autoSubmit": bool(cfg.get("auto_submit", False)),
            "fastProbeRetake": bool(cfg.get("fast_probe_retake", True)),
            "useAiFallback": bool(cfg.get("use_ai_fallback", True)),
            "answersFile": str(cfg.get("answers_file", "")).replace("\\", "/"),
            "skipCompleted": bool(cfg.get("skip_completed", True)),
            "maxItems": int(cfg.get("max_items", 20)),
            "aiEndpoint": f"http://127.0.0.1:{os.environ.get('COURSEHUB_PORT', '18620')}/api/ai/solve",
        }

        await set_progress(0, 100, "连接智慧职教页面...")
        rc = await run_ego_worker(
            "icve_exam_worker.mjs",
            payload,
            _on_line,
            custom_ego_path=browser.get("ego_path", ""),
            stop_event=self.stop_event,
        )
        await log(f"[INFO] 智慧职教 worker 结束 (code={rc})")
        if rc == 2:
            raise RuntimeError("等待手动完成拼图验证")
        if rc != 0 and not self.stop_event.is_set():
            raise RuntimeError(f"智慧职教未正常完成 (code={rc})，请查看运行日志")
