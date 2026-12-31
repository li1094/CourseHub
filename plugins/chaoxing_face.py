"""Plugin 2: Chaoxing Face-Bypass Optimized Edition (fixes DeepSeek core.mjs bottlenecks)."""
from __future__ import annotations

import re
from pathlib import Path
from typing import Any, Awaitable, Callable

from core.browser import run_ego_worker
from core.plugin_base import BasePlatformPlugin, PluginMeta


class ChaoxingFacePlugin(BasePlatformPlugin):
    meta = PluginMeta(
        id="chaoxing_face",
        name="学习通 · 刷脸跳过版",
        subtitle="自动处理视频途中人脸核验，支持倍速与断点续刷",
        category="超星学习通",
        status="ready",
        engine_type="ego-lite",
        login_url="https://i.chaoxing.com/base",
        badge="人脸核验",
        features=[
            "Android App UA (schild MD5) + 云盘自动人脸采集通过",
            "轮询改动态等待 + 指数退避，1 秒即时响应停止",
            "倍速守护 + 卡顿自动 seek 唤醒 + 原子断点续跑",
        ],
    )

    async def run(
        self,
        settings: dict[str, Any],
        log: Callable[[str], Awaitable[None]],
        set_progress: Callable[[int, int, str], Awaitable[None]],
    ) -> None:
        cfg = settings.get("chaoxing_face", {})
        browser = settings.get("browser", {})
        courseid = str(cfg.get("courseid", "")).strip()
        clazzid = str(cfg.get("clazzid", "")).strip()
        face_img = str(cfg.get("face_img", "")).strip()

        if not courseid or not clazzid:
            await log("[ERROR] 请先点击「读取课程列表」或填写 courseid 与 clazzid。")
            return
        if not face_img or not Path(face_img).is_file():
            await log(f"[ERROR] 找不到人脸照片文件: {face_img or '(未选择)'}，请先在界面上传或选择照片。")
            return

        prog_re = re.compile(r"^PROGRESS:(\d+)/(\d+)\|(.*)$")

        async def _on_line(line: str) -> None:
            m = prog_re.match(line.strip())
            if m:
                await set_progress(int(m.group(1)), int(m.group(2)), m.group(3).strip())
            else:
                await log(line)

        payload = {
            "spaceName": browser.get("task_space", "CourseHub统一空间"),
            "courseid": courseid,
            "clazzid": clazzid,
            "cpi": str(cfg.get("cpi", "")).strip(),
            "puid": str(cfg.get("puid", "")).strip(),
            "faceImg": str(Path(face_img).resolve()).replace("\\", "/"),
            "speed": float(cfg.get("speed", 2.0)),
            "pollIntervalMs": int(cfg.get("poll_interval_ms", 2500)),
        }

        await set_progress(0, 100, "连接 ego-lite 浏览器...")
        rc = await run_ego_worker(
            "chaoxing_face_opt.mjs",
            payload,
            _on_line,
            custom_ego_path=browser.get("ego_path", ""),
            stop_event=self.stop_event,
        )
        await log(f"[INFO] 刷脸跳过版 worker 结束 (code={rc})")
