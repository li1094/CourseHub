"""CourseHub FastAPI backend, WebSocket event bus, and desktop app launcher."""
from __future__ import annotations

import argparse
import asyncio
import base64
import json
import os
import shutil
import socket
import subprocess
import sys
import threading
import time
import webbrowser
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Any

BASE_DIR = Path(sys.executable).resolve().parent if getattr(sys, "frozen", False) else Path(__file__).resolve().parent
if str(BASE_DIR) not in sys.path:
    sys.path.insert(0, str(BASE_DIR))

from core.config import APP_VERSION, DATA_DIR, GITHUB_REPO, ensure_data_dir, load_settings, update_section

if sys.stdout is None or sys.stderr is None:
    ensure_data_dir()
    _stdio_log = open(DATA_DIR / "server.log", "a", encoding="utf-8", buffering=1)
    if sys.stdout is None:
        sys.stdout = _stdio_log
    if sys.stderr is None:
        sys.stderr = _stdio_log

import uvicorn
from fastapi import FastAPI, HTTPException, Request, WebSocket, WebSocketDisconnect
from fastapi.responses import FileResponse

from core.ai_solver import AIAnswerEngine
from core.browser import bring_ego_gui_to_front, ensure_ego_gui_open, find_ego_browser, run_ego_worker
from core.plugin_base import PluginManager
from core.updater import check_for_updates, sanitize_repo, update_manager, validate_release_url
from plugins import register_all_plugins

WEB_INDEX = BASE_DIR / "web" / "index.html"
WEB_ASSETS_DIR = BASE_DIR / "web" / "assets"
WEB_SHIZUKU_DIR = BASE_DIR / "web" / "shizuku"
DEFAULT_HOST = "127.0.0.1"
DEFAULT_PORT = 18620

_STATIC_MEDIA_TYPES = {
    ".ico": "image/x-icon",
    ".png": "image/png",
    ".webp": "image/webp",
    ".wav": "audio/wav",
    ".json": "application/json; charset=utf-8",
}


class ConnectionHub:
    """Manages active WebSocket clients and broadcasts JSON events safely."""

    def __init__(self) -> None:
        self._clients: set[WebSocket] = set()
        self._lock = asyncio.Lock()

    async def connect(self, ws: WebSocket) -> None:
        await ws.accept()
        async with self._lock:
            self._clients.add(ws)

    async def disconnect(self, ws: WebSocket) -> None:
        async with self._lock:
            self._clients.discard(ws)

    async def broadcast(self, event: dict[str, Any]) -> None:
        async with self._lock:
            targets = list(self._clients)
        if not targets:
            return
        payload = json.dumps(event, ensure_ascii=False)
        dead: list[WebSocket] = []
        for ws in targets:
            try:
                await ws.send_text(payload)
            except Exception:
                dead.append(ws)
        if dead:
            async with self._lock:
                for ws in dead:
                    self._clients.discard(ws)


hub = ConnectionHub()
manager = PluginManager(hub.broadcast)
register_all_plugins(manager)
_bg_tasks: set[asyncio.Task[Any]] = set()


def _track_task(task: asyncio.Task[Any]) -> None:
    _bg_tasks.add(task)
    task.add_done_callback(_bg_tasks.discard)


@asynccontextmanager
async def lifespan(_app: FastAPI):
    ensure_data_dir()
    load_settings()
    yield
    await manager.stop_all()
    for task in list(_bg_tasks):
        task.cancel()


app = FastAPI(title="CourseHub", version="1.0.0", lifespan=lifespan)


def _safe_static_file(root_dir: Path, rel_path: str) -> FileResponse:
    root = root_dir.resolve()
    target = (root / rel_path).resolve()
    if not target.is_relative_to(root) or not target.is_file():
        raise HTTPException(status_code=404, detail="资源未找到")
    media_type = _STATIC_MEDIA_TYPES.get(target.suffix.lower())
    if media_type:
        return FileResponse(target, media_type=media_type)
    return FileResponse(target)


@app.get("/")
async def index() -> FileResponse:
    if not WEB_INDEX.is_file():
        raise HTTPException(status_code=404, detail="web/index.html 未找到")
    return FileResponse(WEB_INDEX, media_type="text/html; charset=utf-8")


@app.get("/favicon.ico")
async def favicon() -> FileResponse:
    return _safe_static_file(WEB_ASSETS_DIR, "app_icon.ico")


@app.get("/assets/{filename}")
async def get_asset(filename: str) -> FileResponse:
    return _safe_static_file(WEB_ASSETS_DIR, filename)


@app.get("/manifest.json")
async def manifest_json() -> dict[str, Any]:
    return {
        "name": "CourseHub",
        "short_name": "CourseHub",
        "start_url": "/",
        "display": "standalone",
        "icons": [
            {
                "src": "/assets/app_icon.png",
                "sizes": "256x256",
                "type": "image/png",
            }
        ],
    }


@app.get("/shizuku/{subpath:path}")
async def get_shizuku_asset(subpath: str) -> FileResponse:
    return _safe_static_file(WEB_SHIZUKU_DIR, subpath)


@app.get("/api/shizuku")
async def api_shizuku() -> dict[str, Any]:
    themes_path = WEB_SHIZUKU_DIR / "themes.json"
    voices_path = WEB_SHIZUKU_DIR / "voices.json"
    themes: list[Any] = []
    voices: list[Any] = []
    if themes_path.is_file():
        try:
            parsed = json.loads(themes_path.read_text(encoding="utf-8-sig"))
            if isinstance(parsed, list):
                themes = parsed
        except Exception:
            pass
    if voices_path.is_file():
        try:
            parsed = json.loads(voices_path.read_text(encoding="utf-8-sig"))
            if isinstance(parsed, list):
                voices = parsed
        except Exception:
            pass
    return {"ok": True, "themes": themes, "voices": voices}


@app.get("/api/bootstrap")
async def api_bootstrap() -> dict[str, Any]:
    settings = load_settings()
    custom_ego = str(settings.get("browser", {}).get("ego_path", ""))
    return {
        "app_version": APP_VERSION,
        "settings": settings,
        "plugins": manager.list_plugins(),
        "ego_path": find_ego_browser(custom_ego) or "",
        "log_history": manager.log_history,
    }


@app.post("/api/settings/{section}")
async def api_update_settings(section: str, body: dict[str, Any]) -> dict[str, Any]:
    updated = update_section(section, body)
    return {"ok": True, "section": section, "settings": updated}


@app.post("/api/plugins/{plugin_id}/start")
async def api_start_plugin(plugin_id: str) -> dict[str, Any]:
    ok, msg = await manager.start(plugin_id, load_settings())
    return {"ok": ok, "message": msg}


@app.post("/api/plugins/{plugin_id}/stop")
async def api_stop_plugin(plugin_id: str) -> dict[str, Any]:
    ok, msg = await manager.stop(plugin_id)
    return {"ok": ok, "message": msg}


@app.post("/api/browser/login")
async def api_browser_login(body: dict[str, Any]) -> dict[str, Any]:
    url = str(body.get("url") or "https://i.chaoxing.com/base").strip()
    settings = load_settings()
    browser_cfg = settings.get("browser", {})
    space_name = str(body.get("spaceName") or browser_cfg.get("task_space") or "CourseHub统一空间")
    custom_ego = str(browser_cfg.get("ego_path") or "")

    async def _log(msg: str) -> None:
        await manager.emit_log("browser", msg)

    async def _run_login() -> None:
        if ensure_ego_gui_open(custom_ego):
            await _log("[BROWSER] 已自动启动 ego lite 窗口...")
            await asyncio.sleep(1.8)
            bring_ego_gui_to_front()
        else:
            if bring_ego_gui_to_front():
                await _log("[BROWSER] 已将后台 ego lite 窗口置顶显示")
        await _log(f"[BROWSER] 正在打开登录页: {url}")
        rc = await run_ego_worker(
            "ego_open_login.mjs",
            {"action": "login", "url": url, "spaceName": space_name},
            _log,
            custom_ego_path=custom_ego,
        )
        bring_ego_gui_to_front()
        await _log(f"[BROWSER] 登录窗口脚本结束 (code={rc})")

    _track_task(asyncio.create_task(_run_login()))
    return {"ok": True, "message": "正在启动 ego-lite 登录窗口...", "url": url}


@app.post("/api/chaoxing/courses")
async def api_chaoxing_courses() -> dict[str, Any]:
    settings = load_settings()
    browser_cfg = settings.get("browser", {})
    space_name = str(browser_cfg.get("task_space") or "CourseHub统一空间")
    custom_ego = str(browser_cfg.get("ego_path") or "")

    async def _log(msg: str) -> None:
        await manager.emit_log("chaoxing_face", msg)

    out_file = DATA_DIR / "runtime" / "chaoxing_courses.json"
    if out_file.exists():
        out_file.unlink(missing_ok=True)

    await _log("[INFO] 正在从 ego-lite 读取学习通课程列表...")
    rc = await run_ego_worker(
        "ego_open_login.mjs",
        {"action": "list_chaoxing_courses", "spaceName": space_name},
        _log,
        custom_ego_path=custom_ego,
    )
    if out_file.is_file():
        try:
            data = json.loads(out_file.read_text(encoding="utf-8-sig"))
            return data
        except Exception as exc:
            return {"ok": False, "courses": [], "error": f"解析课程列表失败: {exc}"}
    return {
        "ok": False,
        "courses": [],
        "error": f"未能读取课程列表 (worker code={rc})，请确认已安装 ego-lite 并登录学习通。",
    }


@app.post("/api/chaoxing-fast/courses")
async def api_chaoxing_fast_courses(request: Request) -> dict[str, Any]:
    settings = load_settings()
    cf_cfg = settings.get("chaoxing_fast", {})
    body: dict[str, Any] = {}
    try:
        raw = await request.body()
        if raw:
            parsed = json.loads(raw.decode("utf-8"))
            if isinstance(parsed, dict):
                body = parsed
    except Exception:
        pass

    username = str(body.get("username") or cf_cfg.get("username") or "").strip()
    password = str(body.get("password") or cf_cfg.get("password") or "").strip()
    if not username or not password:
        return {"ok": False, "courses": [], "error": "请先填写学习通手机号和密码"}

    try:
        import httpx
        from bs4 import BeautifulSoup
        from Crypto.Cipher import AES
        from urllib.parse import parse_qs, urlparse
    except Exception as exc:
        return {"ok": False, "courses": [], "error": f"缺少必要依赖: {exc}"}

    def _encrypt_aes(plain: str) -> str:
        key = b"u2oh6Vu^HWe4_AES"
        raw_bytes = plain.encode("utf-8")
        pad_len = 16 - (len(raw_bytes) % 16)
        padded = raw_bytes + bytes([pad_len] * pad_len)
        cipher = AES.new(key, AES.MODE_CBC, key)
        return base64.b64encode(cipher.encrypt(padded)).decode("utf-8")

    def _parse_query_params(href: str) -> dict[str, str]:
        try:
            qs = parse_qs(urlparse(href).query)
            return {k.lower(): (v[0] if v else "") for k, v in qs.items()}
        except Exception:
            return {}

    def _parse_course_page(html: str) -> tuple[list[dict[str, str]], list[str]]:
        soup = BeautifulSoup(html, "html.parser")
        parsed_courses: list[dict[str, str]] = []
        folder_ids: list[str] = []

        for card in soup.select(".course"):
            link = None
            for a in card.select("a[href]"):
                if "courseid" in str(a.get("href") or "").lower():
                    link = a
                    break
            params = _parse_query_params(str(link.get("href") or "")) if link else {}
            cid_input = card.select_one("input.courseId, input[name='courseId']")
            clz_input = card.select_one("input.clazzId, input[name='clazzId']")
            courseid = str(
                params.get("courseid")
                or card.get("courseid")
                or (cid_input.get("value") if cid_input else "")
                or ""
            ).strip()
            clazzid = str(
                params.get("clazzid")
                or card.get("clazzid")
                or (clz_input.get("value") if clz_input else "")
                or ""
            ).strip()
            if not courseid:
                continue

            name_el = card.select_one(".course-name, h3 a, a.color1")
            name = ""
            if name_el:
                name = str(name_el.get("title") or name_el.get_text(" ", strip=True) or "").strip()
            if not name and link:
                name = str(link.get("title") or link.get_text(" ", strip=True) or "").strip()

            teacher_el = card.select_one(".line2, .color3, .teacher")
            teacher = ""
            if teacher_el:
                teacher = str(teacher_el.get("title") or teacher_el.get_text(" ", strip=True) or "").strip()
            if not teacher:
                info_ps = card.select(".course-info p")
                if len(info_ps) >= 2:
                    teacher = info_ps[1].get_text(" ", strip=True)

            if name:
                parsed_courses.append(
                    {
                        "name": name,
                        "courseid": courseid,
                        "clazzid": clazzid,
                        "teacher": teacher,
                    }
                )

        for a in soup.select("a[href]"):
            href = str(a.get("href") or "")
            href_low = href.lower()
            params = _parse_query_params(href)
            if "coursefolderid" in href_low:
                fid = str(params.get("coursefolderid") or "").strip()
                if fid and fid != "0" and fid not in folder_ids:
                    folder_ids.append(fid)
            if "courseid" in href_low:
                courseid = str(params.get("courseid") or "").strip()
                clazzid = str(params.get("clazzid") or "").strip()
                name = str(a.get("title") or a.get_text(" ", strip=True) or "").strip()
                if courseid and name:
                    teacher = ""
                    parent_card = a.find_parent(class_="course") or a.find_parent("li")
                    if parent_card:
                        t_el = parent_card.select_one(".line2, .color3, .teacher")
                        if t_el:
                            teacher = str(t_el.get("title") or t_el.get_text(" ", strip=True) or "").strip()
                    parsed_courses.append(
                        {
                            "name": name,
                            "courseid": courseid,
                            "clazzid": clazzid,
                            "teacher": teacher,
                        }
                    )

        for el in soup.select("[fileid]"):
            fid = str(el.get("fileid") or "").strip()
            if fid and fid != "0" and fid.isdigit() and fid not in folder_ids:
                folder_ids.append(fid)

        return parsed_courses, folder_ids

    headers = {
        "User-Agent": (
            "Mozilla/5.0 (Windows NT 10.0; Win64; x64) "
            "AppleWebKit/537.36 (KHTML, like Gecko) "
            "Chrome/128.0.0.0 Safari/537.36"
        ),
        "Referer": "https://passport2.chaoxing.com/login",
    }

    try:
        async with httpx.AsyncClient(follow_redirects=True, timeout=25.0, headers=headers) as client:
            login_resp = await client.post(
                "https://passport2.chaoxing.com/fanyalogin",
                data={
                    "fid": "-1",
                    "uname": _encrypt_aes(username),
                    "password": _encrypt_aes(password),
                    "t": "true",
                    "forbidotherlogin": "0",
                    "validate": "",
                    "doubleFactorLogin": "0",
                    "independentId": "0",
                    "refer": "https://i.chaoxing.com",
                },
            )
            try:
                login_data = login_resp.json()
            except Exception:
                return {
                    "ok": False,
                    "courses": [],
                    "error": f"学习通登录响应异常 (HTTP {login_resp.status_code})",
                }
            if not login_data.get("status"):
                err_msg = str(login_data.get("msg2") or login_data.get("mes") or "账号或密码错误")
                return {"ok": False, "courses": [], "error": f"学习通登录失败: {err_msg}"}

            list_url = (
                "https://mooc1-1.chaoxing.com/visit/courselistdata"
                "?courseType=1&courseFolderId=0&baseEducation=0&superstarClass=0"
            )
            page_resp = await client.get(list_url)
            root_courses, folder_ids = _parse_course_page(page_resp.text)

            all_courses = list(root_courses)
            for fid in folder_ids:
                sub_url = (
                    "https://mooc1-1.chaoxing.com/visit/courselistdata"
                    f"?courseType=1&courseFolderId={fid}&baseEducation=0&superstarClass=0"
                )
                sub_resp = await client.get(sub_url)
                sub_courses, _ = _parse_course_page(sub_resp.text)
                all_courses.extend(sub_courses)

        deduped: list[dict[str, str]] = []
        seen_ids: set[str] = set()
        for item in all_courses:
            cid = item["courseid"]
            if cid in seen_ids:
                continue
            seen_ids.add(cid)
            deduped.append(item)

        if not deduped:
            return {"ok": False, "courses": [], "error": "登录成功，但未解析到课程列表"}
        return {"ok": True, "courses": deduped, "error": ""}
    except Exception as exc:
        return {"ok": False, "courses": [], "error": f"拉取学习通课程失败: {exc}"}


@app.post("/api/icve/courses")
async def api_icve_courses() -> dict[str, Any]:
    settings = load_settings()
    browser_cfg = settings.get("browser", {})
    space_name = str(browser_cfg.get("task_space") or "CourseHub统一空间")
    custom_ego = str(browser_cfg.get("ego_path") or "")

    async def _log(msg: str) -> None:
        await manager.emit_log("icve", msg)

    out_file = DATA_DIR / "runtime" / "icve_courses.json"
    if out_file.exists():
        out_file.unlink(missing_ok=True)

    await _log("[INFO] 正在从 ego-lite 读取智慧职教课程列表...")
    rc = await run_ego_worker(
        "ego_open_login.mjs",
        {"action": "list_icve_courses", "spaceName": space_name},
        _log,
        custom_ego_path=custom_ego,
    )
    if out_file.is_file():
        try:
            data = json.loads(out_file.read_text(encoding="utf-8-sig"))
            return data
        except Exception as exc:
            return {"ok": False, "courses": [], "error": f"解析课程列表失败: {exc}"}
    return {
        "ok": False,
        "courses": [],
        "error": f"未能读取智慧职教课程列表 (worker code={rc})，请确认已安装 ego-lite 并登录智慧职教。",
    }


@app.post("/api/zhihuishu/courses")
async def api_zhihuishu_courses() -> dict[str, Any]:
    settings = load_settings()
    browser_cfg = settings.get("browser", {})
    space_name = str(browser_cfg.get("task_space") or "CourseHub统一空间")
    custom_ego = str(browser_cfg.get("ego_path") or "")

    async def _log(msg: str) -> None:
        await manager.emit_log("zhihuishu", msg)

    out_file = DATA_DIR / "runtime" / "zhihuishu_courses.json"
    if out_file.exists():
        out_file.unlink(missing_ok=True)

    await _log("[INFO] 正在从 ego-lite 读取智慧树课程列表...")
    rc = await run_ego_worker(
        "ego_open_login.mjs",
        {"action": "list_zhihuishu_courses", "spaceName": space_name},
        _log,
        custom_ego_path=custom_ego,
    )
    if out_file.is_file():
        try:
            data = json.loads(out_file.read_text(encoding="utf-8-sig"))
            return data
        except Exception as exc:
            return {"ok": False, "courses": [], "error": f"解析课程列表失败: {exc}"}
    return {
        "ok": False,
        "courses": [],
        "error": f"未能读取智慧树课程列表 (worker code={rc})，请确认已安装 ego-lite 并登录智慧树。",
    }


@app.post("/api/zaizhexue/courses")
async def api_zaizhexue_courses() -> dict[str, Any]:
    settings = load_settings()
    browser_cfg = settings.get("browser", {})
    space_name = str(browser_cfg.get("task_space") or "CourseHub统一空间")
    custom_ego = str(browser_cfg.get("ego_path") or "")

    async def _log(msg: str) -> None:
        await manager.emit_log("zaizhexue", msg)

    out_file = DATA_DIR / "runtime" / "zaizhexue_courses.json"
    if out_file.exists():
        out_file.unlink(missing_ok=True)

    await _log("[INFO] 正在从 ego-lite 读取在浙学课程列表...")
    rc = await run_ego_worker(
        "ego_open_login.mjs",
        {"action": "list_zaizhexue_courses", "spaceName": space_name},
        _log,
        custom_ego_path=custom_ego,
    )
    if out_file.is_file():
        try:
            data = json.loads(out_file.read_text(encoding="utf-8-sig"))
            return data
        except Exception as exc:
            return {"ok": False, "courses": [], "error": f"解析课程列表失败: {exc}"}
    return {
        "ok": False,
        "courses": [],
        "error": f"未能读取在浙学课程列表 (worker code={rc})，请确认已安装 ego-lite 并在浏览器中登录在浙学。",
    }


@app.post("/api/ai/models")
async def api_ai_models(request: Request) -> dict[str, Any]:
    settings = load_settings()
    ai_cfg = settings.get("ai", {})
    body: dict[str, Any] = {}
    try:
        raw = await request.body()
        if raw:
            parsed = json.loads(raw.decode("utf-8"))
            if isinstance(parsed, dict):
                body = parsed
    except Exception:
        pass

    base_url = str(body.get("base_url") or ai_cfg.get("base_url") or "").strip().rstrip("/")
    api_key = str(body.get("api_key") or ai_cfg.get("api_key") or "").strip()
    if not base_url:
        return {"ok": False, "models": [], "error": "请先填写 API Base URL"}

    try:
        import httpx
    except Exception as exc:
        return {"ok": False, "models": [], "error": f"缺少 httpx 依赖: {exc}"}

    url = f"{base_url}/models"
    headers: dict[str, str] = {}
    if api_key:
        headers["Authorization"] = f"Bearer {api_key}"

    try:
        timeout_secs = max(5.0, min(60.0, float(ai_cfg.get("timeout_secs") or 20)))
        async with httpx.AsyncClient(follow_redirects=True, timeout=timeout_secs) as client:
            resp = await client.get(url, headers=headers)
        if resp.status_code >= 400:
            return {
                "ok": False,
                "models": [],
                "error": f"拉取模型失败 (HTTP {resp.status_code}): {resp.text[:200]}",
            }
        payload = resp.json()
        raw_items: list[Any] = []
        if isinstance(payload, dict):
            if isinstance(payload.get("data"), list):
                raw_items = payload["data"]
            elif isinstance(payload.get("models"), list):
                raw_items = payload["models"]
        elif isinstance(payload, list):
            raw_items = payload

        models: list[str] = []
        seen: set[str] = set()
        for item in raw_items:
            mid = ""
            if isinstance(item, str):
                mid = item.strip()
            elif isinstance(item, dict):
                mid = str(item.get("id") or item.get("name") or "").strip()
            if mid and mid not in seen:
                seen.add(mid)
                models.append(mid)

        if not models:
            return {"ok": False, "models": [], "error": "接口未返回可用模型列表"}
        return {"ok": True, "models": models, "error": ""}
    except Exception as exc:
        return {"ok": False, "models": [], "error": f"请求模型列表失败: {exc}"}


@app.post("/api/face/upload")
async def api_face_upload(request: Request) -> dict[str, Any]:
    """Accepts zero-dependency JSON {filename, data_b64} or raw binary image body."""
    content_type = (request.headers.get("content-type") or "").lower()
    filename = "face.jpg"
    raw_bytes = b""

    if "application/json" in content_type:
        try:
            body = await request.json()
        except Exception as exc:
            raise HTTPException(status_code=400, detail=f"无效 JSON: {exc}") from exc
        filename = str(body.get("filename") or "face.jpg")
        data_b64 = str(body.get("data_b64") or "").strip()
        if not data_b64:
            raise HTTPException(status_code=400, detail="缺少 data_b64 字段")
        if "," in data_b64 and data_b64.startswith("data:"):
            data_b64 = data_b64.split(",", 1)[1]
        try:
            raw_bytes = base64.b64decode(data_b64)
        except Exception as exc:
            raise HTTPException(status_code=400, detail=f"Base64 解码失败: {exc}") from exc
    else:
        raw_bytes = await request.body()

    if not raw_bytes:
        raise HTTPException(status_code=400, detail="上传内容为空")

    ensure_data_dir()
    target = DATA_DIR / "face.jpg"
    target.write_bytes(raw_bytes)
    face_path = str(target.resolve())
    update_section("chaoxing_face", {"face_img": face_path})
    await manager.emit_log(
        "chaoxing_face",
        f"[INFO] 已更新人脸照片 ({filename}, {len(raw_bytes)} bytes) -> {face_path}",
    )
    return {"ok": True, "path": face_path, "size": len(raw_bytes), "filename": filename}


@app.post("/api/ai/solve")
async def api_ai_solve(body: dict[str, Any]) -> dict[str, Any]:
    question = str(body.get("question") or "").strip()
    if not question:
        return {"ok": False, "source": "none", "answer": "", "reason": "题目内容为空"}
    qtype = str(body.get("qtype") or "单选题")
    options = body.get("options") if isinstance(body.get("options"), list) else None
    latex_hints = body.get("latex_hints") if isinstance(body.get("latex_hints"), list) else None
    force_mode = str(body.get("force_mode") or "").strip().lower() or None
    settings = load_settings()
    engine = AIAnswerEngine(settings.get("ai", {}), settings.get("browser"))
    return await engine.solve(
        question=question,
        qtype=qtype,
        options=options,
        latex_hints=latex_hints,
        force_mode=force_mode,
    )


@app.post("/api/ai/solve_batch")
async def api_ai_solve_batch(body: dict[str, Any]) -> dict[str, Any]:
    items = body.get("items") if isinstance(body.get("items"), list) else []
    if not items:
        return {"ok": False, "source": "none", "answers": {}, "reason": "题目列表为空"}
    force_mode = str(body.get("force_mode") or "").strip().lower() or None
    settings = load_settings()
    engine = AIAnswerEngine(settings.get("ai", {}), settings.get("browser"))
    return await engine.solve_batch(items=items, force_mode=force_mode)


@app.post("/api/ai/test")
async def api_ai_test(request: Request) -> dict[str, Any]:
    settings = load_settings()
    ai_cfg = dict(settings.get("ai", {}))
    try:
        raw = await request.body()
        if raw:
            override = json.loads(raw.decode("utf-8"))
            if isinstance(override, dict):
                ai_cfg.update(override)
    except Exception:
        pass
    started = time.perf_counter()
    engine = AIAnswerEngine(ai_cfg, settings.get("browser"))
    result = await engine.test_connection()
    result["latency_ms"] = int((time.perf_counter() - started) * 1000)
    return result


@app.get("/api/update/check")
async def api_update_check(manual: int = 0) -> dict[str, Any]:
    settings = load_settings()
    upd_cfg = settings.get("updater", {})
    repo = sanitize_repo(str(upd_cfg.get("repo") or GITHUB_REPO))
    skipped = str(upd_cfg.get("skipped_version") or "").strip()
    result = await check_for_updates(repo=repo, current_version=APP_VERSION)
    result["skipped_version"] = skipped
    result["auto_check"] = bool(upd_cfg.get("auto_check", True))
    result["manual"] = bool(manual)
    return result


@app.post("/api/update/download")
async def api_update_download(body: dict[str, Any]) -> dict[str, Any]:
    settings = load_settings()
    upd_cfg = settings.get("updater", {})
    repo = sanitize_repo(str(upd_cfg.get("repo") or GITHUB_REPO))
    patch_url = str(body.get("patch_url") or "").strip()
    if not validate_release_url(patch_url, repo):
        return {
            "ok": False,
            "error": "非法的更新包下载地址，已拦截",
            **update_manager.get_status(),
        }
    if update_manager.is_busy():
        return {
            "ok": True,
            "already_running": True,
            **update_manager.get_status(),
        }
    try:
        patch_size = max(0, int(body.get("patch_size") or 0))
    except (TypeError, ValueError):
        patch_size = 0
    task = asyncio.create_task(
        update_manager.download(
            version=str(body.get("version") or ""),
            patch_url=patch_url,
            patch_name=str(body.get("patch_name") or ""),
            patch_sha256=str(body.get("patch_sha256") or ""),
            patch_size=patch_size,
            repo=repo,
        )
    )
    _track_task(task)
    await asyncio.sleep(0)
    return {"ok": True, **update_manager.get_status()}


@app.get("/api/update/status")
async def api_update_status() -> dict[str, Any]:
    return update_manager.get_status()


@app.post("/api/update/install")
async def api_update_install() -> dict[str, Any]:
    result = update_manager.launch_installer()
    if result.get("ok") and result.get("will_exit"):
        async def _graceful_exit() -> None:
            await asyncio.sleep(0.8)
            try:
                await manager.stop_all()
            except Exception:
                pass
            try:
                (DATA_DIR / "server.pid").unlink(missing_ok=True)
            except Exception:
                pass
            os._exit(0)

        _track_task(asyncio.create_task(_graceful_exit()))
    return result


@app.get("/api/diag")
async def api_diag() -> dict[str, Any]:
    settings = load_settings()
    custom_ego = str(settings.get("browser", {}).get("ego_path") or "")
    ego_path = find_ego_browser(custom_ego)
    chaoxing_exe = str(settings.get("chaoxing_fast", {}).get("exe_path") or "")
    face_img = str(settings.get("chaoxing_face", {}).get("face_img") or "")
    ai_cfg = settings.get("ai", {})

    data_writable = False
    data_error = ""
    try:
        ensure_data_dir()
        probe = DATA_DIR / ".write_probe"
        probe.write_text("ok", encoding="utf-8")
        probe.unlink(missing_ok=True)
        data_writable = True
    except Exception as exc:
        data_error = str(exc)

    return {
        "python": {
            "version": sys.version.split()[0],
            "executable": sys.executable,
            "ok": True,
        },
        "ego_browser": {
            "path": ego_path or "",
            "ok": bool(ego_path and Path(ego_path).is_file()),
        },
        "chaoxing_exe": {
            "path": chaoxing_exe,
            "ok": bool(chaoxing_exe and Path(chaoxing_exe).is_file()),
        },
        "data_dir": {
            "path": str(DATA_DIR),
            "writable": data_writable,
            "error": data_error,
            "ok": data_writable,
        },
        "face_img": {
            "path": face_img,
            "ok": bool(face_img and Path(face_img).is_file()),
        },
        "ai": {
            "enabled": bool(ai_cfg.get("enabled", True)),
            "mode": str(ai_cfg.get("mode", "api_key")),
            "provider": str(ai_cfg.get("provider", "")),
            "model": str(ai_cfg.get("model", "")),
            "base_url": str(ai_cfg.get("base_url", "")),
            "has_key": bool(
                False
                or (ai_cfg.get("api_key") or "").strip()
                or "127.0.0.1" in str(ai_cfg.get("base_url", ""))
                or "localhost" in str(ai_cfg.get("base_url", ""))
            ),
        },
    }


@app.websocket("/ws")
async def websocket_endpoint(ws: WebSocket) -> None:
    await hub.connect(ws)
    try:
        while True:
            text = await ws.receive_text()
            if text == "ping":
                await ws.send_text('{"type":"pong"}')
    except (WebSocketDisconnect, Exception):
        await hub.disconnect(ws)


def _find_app_browser() -> str | None:
    pf = os.environ.get("ProgramFiles", r"C:\Program Files")
    pf86 = os.environ.get("ProgramFiles(x86)", r"C:\Program Files (x86)")
    local_app = os.environ.get("LOCALAPPDATA", "")
    candidates = [
        shutil.which("msedge.exe"),
        shutil.which("msedge"),
        os.path.join(pf86, r"Microsoft\Edge\Application\msedge.exe"),
        os.path.join(pf, r"Microsoft\Edge\Application\msedge.exe"),
        shutil.which("chrome.exe"),
        shutil.which("chrome"),
        os.path.join(pf, r"Google\Chrome\Application\chrome.exe"),
        os.path.join(pf86, r"Google\Chrome\Application\chrome.exe"),
        os.path.join(local_app, r"Google\Chrome\Application\chrome.exe"),
    ]
    for path in candidates:
        if path and Path(path).is_file():
            return path
    return None


def _apply_windows_app_icon() -> None:
    if os.name != "nt":
        return
    try:
        import ctypes

        ico_path = (WEB_ASSETS_DIR / "app_icon.ico").resolve()
        if not ico_path.is_file():
            return

        user32 = ctypes.windll.user32
        IMAGE_ICON = 1
        LR_LOADFROMFILE = 0x00000010
        WM_SETICON = 0x0080
        ICON_SMALL = 0
        ICON_BIG = 1

        user32.LoadImageW.argtypes = [
            ctypes.c_void_p,
            ctypes.c_wchar_p,
            ctypes.c_uint,
            ctypes.c_int,
            ctypes.c_int,
            ctypes.c_uint,
        ]
        user32.LoadImageW.restype = ctypes.c_void_p
        user32.SendMessageW.argtypes = [
            ctypes.c_void_p,
            ctypes.c_uint,
            ctypes.c_size_t,
            ctypes.c_void_p,
        ]
        user32.SendMessageW.restype = ctypes.c_ssize_t
        user32.IsWindowVisible.argtypes = [ctypes.c_void_p]
        user32.IsWindowVisible.restype = ctypes.c_bool
        user32.GetWindowTextLengthW.argtypes = [ctypes.c_void_p]
        user32.GetWindowTextLengthW.restype = ctypes.c_int
        user32.GetWindowTextW.argtypes = [ctypes.c_void_p, ctypes.c_wchar_p, ctypes.c_int]
        user32.GetWindowTextW.restype = ctypes.c_int

        hicon_small = (
            user32.LoadImageW(None, str(ico_path), IMAGE_ICON, 16, 16, LR_LOADFROMFILE)
            or user32.LoadImageW(None, str(ico_path), IMAGE_ICON, 32, 32, LR_LOADFROMFILE)
        )
        hicon_big = (
            user32.LoadImageW(None, str(ico_path), IMAGE_ICON, 256, 256, LR_LOADFROMFILE)
            or user32.LoadImageW(None, str(ico_path), IMAGE_ICON, 48, 48, LR_LOADFROMFILE)
        )
        if not hicon_small and not hicon_big:
            return

        WNDENUMPROC = ctypes.WINFUNCTYPE(ctypes.c_bool, ctypes.c_void_p, ctypes.c_void_p)
        user32.EnumWindows.argtypes = [WNDENUMPROC, ctypes.c_void_p]
        user32.EnumWindows.restype = ctypes.c_bool

        deadline = time.time() + 12.0
        applied_rounds = 0
        while time.time() < deadline:
            matched_hwnds: list[int] = []

            def _enum_cb(hwnd: int, _lparam: int) -> bool:
                try:
                    if not user32.IsWindowVisible(hwnd):
                        return True
                    length = user32.GetWindowTextLengthW(hwnd)
                    if length <= 0:
                        return True
                    buf = ctypes.create_unicode_buffer(length + 1)
                    user32.GetWindowTextW(hwnd, buf, length + 1)
                    if "CourseHub" in buf.value:
                        matched_hwnds.append(hwnd)
                except Exception:
                    pass
                return True

            cb = WNDENUMPROC(_enum_cb)
            user32.EnumWindows(cb, None)
            if matched_hwnds:
                for hwnd in matched_hwnds:
                    if hicon_small:
                        user32.SendMessageW(hwnd, WM_SETICON, ICON_SMALL, hicon_small)
                    if hicon_big:
                        user32.SendMessageW(hwnd, WM_SETICON, ICON_BIG, hicon_big)
                applied_rounds += 1
                if applied_rounds >= 3:
                    break
                time.sleep(0.8)
            else:
                time.sleep(0.25)
    except Exception:
        pass


def _wait_port_ready(host: str, port: int, timeout: float = 12.0) -> bool:
    deadline = time.time() + timeout
    while time.time() < deadline:
        try:
            with socket.create_connection((host, port), timeout=0.4):
                return True
        except OSError:
            time.sleep(0.12)
    return False


def _launch_desktop_window(host: str, port: int) -> None:
    """Fallback browser --app launcher used only if native WebView2 window is unavailable."""
    url = f"http://{host}:{port}"
    _wait_port_ready(host, port)

    browser = _find_app_browser()
    if browser:
        try:
            profile_dir = DATA_DIR / "app_window_profile"
            profile_dir.mkdir(parents=True, exist_ok=True)
            subprocess.Popen(
                [
                    browser,
                    f"--app={url}",
                    f"--user-data-dir={profile_dir}",
                    "--disable-extensions",
                    "--window-size=1320,860",
                ],
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
            )
            if os.name == "nt":
                threading.Thread(target=_apply_windows_app_icon, daemon=True).start()
            return
        except Exception:
            pass
    try:
        webbrowser.open(url)
    except Exception:
        pass


def _run_native_desktop_app(host: str, port: int) -> bool:
    """Launches CourseHub as a native Windows WebView2 desktop window (zero browser extensions)."""
    try:
        import webview  # type: ignore
    except Exception:
        return False

    if os.name == "nt":
        try:
            import ctypes

            ctypes.windll.shell32.SetCurrentProcessExplicitAppUserModelID("CourseHub.Desktop.App")
        except Exception:
            pass

    if not _wait_port_ready(host, port, timeout=12.0):
        return False

    storage_dir = (DATA_DIR / "webview_storage").resolve()
    storage_dir.mkdir(parents=True, exist_ok=True)
    ico_path = (WEB_ASSETS_DIR / "app_icon.ico").resolve()
    url = f"http://{host}:{port}"

    try:
        webview.settings["ALLOW_DOWNLOADS"] = True
        webview.create_window(
            "CourseHub v1.1.1",
            url=url,
            width=1320,
            height=860,
            min_size=(940, 640),
            background_color="#070b14",
            text_select=True,
        )
        if os.name == "nt":
            threading.Thread(target=_apply_windows_app_icon, daemon=True).start()
        webview.start(
            gui="edgechromium" if os.name == "nt" else None,
            private_mode=False,
            storage_path=str(storage_dir),
            icon=str(ico_path) if ico_path.is_file() else None,
        )
        return True
    except Exception:
        return False


def _ensure_single_instance(host: str, port: int) -> None:
    """Terminates any stale CourseHub backend holding the port so relaunch always runs fresh code."""
    pid_file = DATA_DIR / "server.pid"
    if pid_file.is_file():
        try:
            old_pid = int(pid_file.read_text(encoding="utf-8").strip())
            if old_pid > 0 and old_pid != os.getpid() and os.name == "nt":
                subprocess.run(
                    ["taskkill", "/F", "/PID", str(old_pid)],
                    stdout=subprocess.DEVNULL,
                    stderr=subprocess.DEVNULL,
                    creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
                    timeout=3,
                )
        except Exception:
            pass
    # Wait briefly for port to be released
    for _ in range(15):
        try:
            with socket.create_connection((host, port), timeout=0.2):
                time.sleep(0.15)
        except OSError:
            break
    try:
        DATA_DIR.mkdir(parents=True, exist_ok=True)
        pid_file.write_text(str(os.getpid()), encoding="utf-8")
    except Exception:
        pass


def main() -> None:
    parser = argparse.ArgumentParser(description="CourseHub 统一多平台刷课工具")
    parser.add_argument("--host", default=DEFAULT_HOST)
    parser.add_argument("--port", type=int, default=DEFAULT_PORT)
    parser.add_argument("--no-browser", action="store_true", help="仅启动后端服务，不自动弹出独立窗口")
    args = parser.parse_args()

    os.environ["COURSEHUB_PORT"] = str(args.port)
    _ensure_single_instance(args.host, args.port)

    if args.no_browser:
        uvicorn.run(app, host=args.host, port=args.port, log_level="warning", log_config=None)
        return

    config = uvicorn.Config(app, host=args.host, port=args.port, log_level="warning", log_config=None)
    server = uvicorn.Server(config)
    server.install_signal_handlers = lambda: None  # type: ignore[method-assign]
    server_thread = threading.Thread(target=server.run, daemon=True)
    server_thread.start()

    used_native = _run_native_desktop_app(args.host, args.port)
    if used_native:
        # Native window was closed by user -> shut down backend cleanly
        server.should_exit = True
        server_thread.join(timeout=3.0)
        try:
            (DATA_DIR / "server.pid").unlink(missing_ok=True)
        except Exception:
            pass
        return

    # Fallback: launch browser --app window and keep server running
    _launch_desktop_window(args.host, args.port)
    server_thread.join()


if __name__ == "__main__":
    main()
