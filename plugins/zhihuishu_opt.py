"""Plugin 4: Zhihuishu Optimized Runner (migrated from buggy Selenium to unified ego-lite)."""
from __future__ import annotations

import re
from typing import Any, Awaitable, Callable

from core.browser import run_ego_worker
from core.plugin_base import BasePlatformPlugin, PluginMeta


class ZhihuishuOptPlugin(BasePlatformPlugin):
    meta = PluginMeta(
        id="zhihuishu",
        name="智慧树 · 优化刷课版",
        subtitle="自动播放视频与处理弹题，支持习惯分节数上限",
        category="智慧树 (ZHS)",
        status="ready",
        engine_type="ego-lite",
        login_url="https://onlineweb.zhihuishu.com/onlinestuh5",
        badge="已优化",
        features=[
            "快速扫描未完成视频目录，静音 1.5 倍速连续学习",
            "合并弹题自动作答 + 验证码/暂停监控进单事件循环（0 空转）",
            "支持静音、1.5 倍速、习惯分节数上限开关",
        ],
    )

    async def run(
        self,
        settings: dict[str, Any],
        log: Callable[[str], Awaitable[None]],
        set_progress: Callable[[int, int, str], Awaitable[None]],
    ) -> None:
        cfg = settings.get("zhihuishu", {})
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
            "courseUrl": cfg.get("course_url", "https://onlineweb.zhihuishu.com/onlinestuh5"),
            "selectedCourseIndex": int(cfg.get("selected_course_index", 0) or 0),
            "selectedCourseName": str(cfg.get("selected_course_name", "")).strip(),
            "speed": float(cfg.get("speed", 1.5)),
            "habitLimit": bool(cfg.get("habit_limit", False)),
            "habitMaxVideos": int(cfg.get("habit_max_videos", 5)),
            "autoPopupQuiz": bool(cfg.get("auto_popup_quiz", True)),
            "mute": bool(cfg.get("mute", True)),
        }

        await set_progress(0, 100, "连接智慧树播放页...")
        rc = await run_ego_worker(
            "zhihuishu_opt.mjs",
            payload,
            _on_line,
            custom_ego_path=browser.get("ego_path", ""),
            stop_event=self.stop_event,
        )
        await log(f"[INFO] 智慧树 worker 结束 (code={rc})")
