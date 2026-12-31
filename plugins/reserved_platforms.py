"""Reserved plugin slot for future expansion: 中国大学慕课 (MOOC)."""
from __future__ import annotations

from typing import Any, Awaitable, Callable

from core.plugin_base import BasePlatformPlugin, PluginMeta


class ICourse163Plugin(BasePlatformPlugin):
    meta = PluginMeta(
        id="icourse163",
        name="中国大学慕课 (MOOC)",
        subtitle="预留扩展插件位 · 后续接入脚本后立即可用",
        category="扩展平台（预留）",
        status="planned",
        engine_type="reserved",
        login_url="https://www.icourse163.org/",
        badge="预留槽位",
        features=[
            "已预留统一配置节点 settings['icourse163']",
            "已预留 ego-lite 统一登录空间与 AI 答题接口",
            "后续只需实现 run() 并改 status='ready' 即可启用",
        ],
    )

    async def run(
        self,
        settings: dict[str, Any],
        log: Callable[[str], Awaitable[None]],
        set_progress: Callable[[int, int, str], Awaitable[None]],
    ) -> None:
        await log("[INFO] 中国大学慕课插件位已就绪，等待填入业务脚本。")
