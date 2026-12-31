"""Unified configuration manager with atomic JSON persistence (CourseHub v1.1.0)."""
from __future__ import annotations

import json
import os
import sys
from pathlib import Path
from typing import Any

APP_VERSION = "v1.1.0"
GITHUB_REPO = "li1094/CourseHub"

if getattr(sys, "frozen", False):
    BASE_DIR = Path(sys.executable).resolve().parent
else:
    BASE_DIR = Path(__file__).resolve().parent.parent


def _resolve_data_dir() -> Path:
    local_candidate = BASE_DIR / "data"
    try:
        local_candidate.mkdir(parents=True, exist_ok=True)
        probe = local_candidate / ".write_probe"
        probe.write_text("ok", encoding="utf-8")
        probe.unlink(missing_ok=True)
        return local_candidate
    except OSError:
        fallback = Path(os.environ.get("LOCALAPPDATA") or str(Path.home())) / "CourseHub" / "data"
        fallback.mkdir(parents=True, exist_ok=True)
        return fallback


DATA_DIR = _resolve_data_dir()
SETTINGS_PATH = DATA_DIR / "settings.json"

DEFAULT_SETTINGS: dict[str, Any] = {
    "browser": {
        "engine": "ego-lite",
        "ego_path": "",
        "task_space": "CourseHub统一空间",
    },
    "ai": {
        "enabled": True,
        "mode": "api_key",
        "provider": "deepseek",
        "base_url": "https://api.deepseek.com/v1",
        "api_key": "",
        "model": "deepseek-chat",
        "reasoning_effort": "high",
        "temperature": 0.1,
        "timeout_secs": 90,
        "local_bank_path": "",
    },
    "chaoxing_fast": {
        "exe_path": str(BASE_DIR / "bin" / "chaoxing.exe"),
        "username": "",
        "password": "",
        "use_cookies": False,
        "course_list": "",
        "speed": 1.5,
        "jobs": 4,
        "use_ai_tiku": False,
        "submit_quiz": False,
    },
    "chaoxing_face": {
        "courseid": "",
        "clazzid": "",
        "cpi": "",
        "puid": "",
        "face_img": "",
        "speed": 2.0,
        "poll_interval_ms": 2500,
    },
    "icve": {
        "course_url": "https://ai.icve.com.cn/app/my-excellent-home",
        "selected_course_name": "",
        "selected_course_id": "",
        "selected_course_info_id": "",
        "selected_course_url": "",
        "mode": "exam_ai",
        "auto_submit": False,
        "fast_probe_retake": True,
        "use_ai_fallback": True,
        "answers_file": "",
        "skip_completed": True,
        "max_items": 20,
    },
    "zhihuishu": {
        "course_url": "https://onlineweb.zhihuishu.com/onlinestuh5",
        "selected_course_index": 0,
        "selected_course_name": "",
        "speed": 1.5,
        "habit_limit": False,
        "habit_max_videos": 5,
        "auto_popup_quiz": True,
        "mute": True,
    },
    "zaizhexue": {
        "course_url": "https://www.zjooc.cn/ucenter/student/course/build/list",
        "selected_course_name": "",
        "selected_course_id": "",
        "selected_batch_id": "",
        "do_chapters": True,
        "do_homework": True,
        "do_exam": False,
        "auto_submit": True,
        "fast_probe_retake": True,
        "video_speed": 16,
        "skip_completed": True,
    },
    "icourse163": {
        "enabled": False,
        "notes": "预留插件位：中国大学慕课 MOOC（后续接入脚本）",
    },
    "updater": {
        "auto_check": True,
        "repo": GITHUB_REPO,
        "skipped_version": "",
    },
}


def _deep_merge(base: dict[str, Any], override: dict[str, Any]) -> dict[str, Any]:
    merged = dict(base)
    for k, v in override.items():
        if isinstance(v, dict) and isinstance(merged.get(k), dict):
            merged[k] = _deep_merge(merged[k], v)
        else:
            merged[k] = v
    return merged


def ensure_data_dir() -> Path:
    DATA_DIR.mkdir(parents=True, exist_ok=True)
    return DATA_DIR


def load_settings() -> dict[str, Any]:
    ensure_data_dir()
    if not SETTINGS_PATH.exists():
        save_settings(DEFAULT_SETTINGS)
        return json.loads(json.dumps(DEFAULT_SETTINGS))
    try:
        raw = SETTINGS_PATH.read_text(encoding="utf-8-sig")
        loaded = json.loads(raw)
        merged = _deep_merge(DEFAULT_SETTINGS, loaded)
        exe_cur = str(merged.get("chaoxing_fast", {}).get("exe_path") or "")
        if not exe_cur or not Path(exe_cur).is_file():
            merged["chaoxing_fast"]["exe_path"] = str(BASE_DIR / "bin" / "chaoxing.exe")
        merged["ai"]["mode"] = "api_key"
        return merged
    except Exception:
        return json.loads(json.dumps(DEFAULT_SETTINGS))


def save_settings(settings: dict[str, Any]) -> dict[str, Any]:
    ensure_data_dir()
    merged = _deep_merge(DEFAULT_SETTINGS, settings)
    merged["ai"]["mode"] = "api_key"
    tmp = SETTINGS_PATH.with_suffix(".json.tmp")
    tmp.write_text(json.dumps(merged, ensure_ascii=False, indent=2), encoding="utf-8")
    os.replace(tmp, SETTINGS_PATH)
    return merged


def update_section(section: str, patch: dict[str, Any]) -> dict[str, Any]:
    current = load_settings()
    if section in current and isinstance(current[section], dict):
        current[section].update(patch)
    else:
        current[section] = patch
    return save_settings(current)
