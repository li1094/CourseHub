"""Platform plugin registry."""
from core.plugin_base import PluginManager
from plugins.chaoxing_face import ChaoxingFacePlugin
from plugins.chaoxing_fast import ChaoxingFastPlugin
from plugins.icve_smart import IcveSmartPlugin
from plugins.reserved_platforms import ICourse163Plugin
from plugins.zaizhexue import ZaizhexuePlugin
from plugins.zhihuishu_opt import ZhihuishuOptPlugin


def register_all_plugins(manager: PluginManager) -> None:
    manager.register(ChaoxingFastPlugin())
    manager.register(ChaoxingFacePlugin())
    manager.register(IcveSmartPlugin())
    manager.register(ZhihuishuOptPlugin())
    manager.register(ZaizhexuePlugin())
    manager.register(ICourse163Plugin())
