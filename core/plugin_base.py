"""Plugin architecture and live WebSocket task orchestrator."""
from __future__ import annotations

import asyncio
from abc import ABC, abstractmethod
from dataclasses import dataclass, field
from datetime import datetime
from typing import Any, Awaitable, Callable

EventBroadcast = Callable[[dict[str, Any]], Awaitable[None]]


@dataclass
class PluginMeta:
    id: str
    name: str
    subtitle: str
    category: str
    status: str = "ready"  # "ready" | "planned"
    engine_type: str = "ego-lite"  # "protocol" | "ego-lite" | "reserved"
    login_url: str = ""
    badge: str = ""
    features: list[str] = field(default_factory=list)


class BasePlatformPlugin(ABC):
    meta: PluginMeta

    def __init__(self) -> None:
        self.running: bool = False
        self.progress_done: int = 0
        self.progress_total: int = 0
        self.stage: str = "空闲"
        self.stop_event: asyncio.Event = asyncio.Event()
        self._task: asyncio.Task | None = None

    def snapshot(self) -> dict[str, Any]:
        return {
            "id": self.meta.id,
            "name": self.meta.name,
            "subtitle": self.meta.subtitle,
            "category": self.meta.category,
            "status": self.meta.status,
            "engine_type": self.meta.engine_type,
            "login_url": self.meta.login_url,
            "badge": self.meta.badge,
            "features": self.meta.features,
            "running": self.running,
            "progress_done": self.progress_done,
            "progress_total": self.progress_total,
            "stage": self.stage,
        }

    @abstractmethod
    async def run(
        self,
        settings: dict[str, Any],
        log: Callable[[str], Awaitable[None]],
        set_progress: Callable[[int, int, str], Awaitable[None]],
    ) -> None:
        """Executes the platform automation until completion or `self.stop_event`."""

    async def stop(self) -> None:
        self.stop_event.set()


class PluginManager:
    def __init__(self, broadcaster: EventBroadcast) -> None:
        self._plugins: dict[str, BasePlatformPlugin] = {}
        self._broadcaster = broadcaster
        self.log_history: list[dict[str, Any]] = []

    def register(self, plugin: BasePlatformPlugin) -> None:
        self._plugins[plugin.meta.id] = plugin

    def list_plugins(self) -> list[dict[str, Any]]:
        return [p.snapshot() for p in self._plugins.values()]

    def get(self, plugin_id: str) -> BasePlatformPlugin | None:
        return self._plugins.get(plugin_id)

    async def emit_log(self, plugin_id: str, message: str) -> None:
        entry = {
            "type": "log",
            "plugin_id": plugin_id,
            "ts": datetime.now().strftime("%H:%M:%S"),
            "message": message,
        }
        self.log_history.append(entry)
        if len(self.log_history) > 600:
            self.log_history = self.log_history[-400:]
        await self._broadcaster(entry)

    async def emit_state(self, plugin: BasePlatformPlugin) -> None:
        await self._broadcaster({"type": "state", "plugin": plugin.snapshot()})

    async def start(self, plugin_id: str, settings: dict[str, Any]) -> tuple[bool, str]:
        plugin = self.get(plugin_id)
        if not plugin:
            return False, f"未知插件: {plugin_id}"
        if plugin.meta.status == "planned":
            return False, f"「{plugin.meta.name}」为预留插件位，后续放入对应脚本即可启用"
        if plugin.running:
            return False, f"「{plugin.meta.name}」正在运行中"

        plugin.running = True
        plugin.stop_event = asyncio.Event()
        plugin.progress_done = 0
        plugin.progress_total = 0
        plugin.stage = "正在启动..."
        await self.emit_state(plugin)
        await self.emit_log(plugin_id, f"===== 启动模块：{plugin.meta.name} =====")

        async def _log(msg: str) -> None:
            await self.emit_log(plugin_id, msg)

        async def _progress(done: int, total: int, stage: str) -> None:
            plugin.progress_done = done
            plugin.progress_total = total
            if stage:
                plugin.stage = stage
            await self.emit_state(plugin)

        async def _runner() -> None:
            try:
                await plugin.run(settings, _log, _progress)
                if plugin.stop_event.is_set():
                    plugin.stage = "已手动停止"
                else:
                    plugin.stage = "执行完成"
            except Exception as e:
                plugin.stage = f"异常: {e}"
                await _log(f"[ERROR] 运行异常: {e}")
            finally:
                plugin.running = False
                await self.emit_state(plugin)
                await _log(f"===== 结束模块：{plugin.meta.name} ({plugin.stage}) =====")

        plugin._task = asyncio.create_task(_runner())
        return True, "已启动"

    async def stop(self, plugin_id: str) -> tuple[bool, str]:
        plugin = self.get(plugin_id)
        if not plugin:
            return False, f"未知插件: {plugin_id}"
        if not plugin.running:
            return False, "当前未运行"
        plugin.stage = "正在停止..."
        await self.emit_state(plugin)
        await plugin.stop()
        return True, "已发送停止信号"

    async def stop_all(self) -> None:
        for p in self._plugins.values():
            if p.running:
                await p.stop()
