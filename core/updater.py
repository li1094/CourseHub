"""Safe GitHub Releases updater with multi-mirror fallback and SHA256 verification."""
from __future__ import annotations

import asyncio
import hashlib
import os
import re
import subprocess
import sys
from pathlib import Path
from typing import Any
from urllib.parse import unquote, urljoin, urlparse

import httpx

from core.config import APP_VERSION, BASE_DIR, DATA_DIR, GITHUB_REPO

_REPO_RE = re.compile(r"^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$")
_SHA256_RE = re.compile(r"^[0-9a-fA-F]{64}$")
_VERSION_NUMS_RE = re.compile(r"\d+")
_SAFE_FILENAME_RE = re.compile(r"^[A-Za-z0-9._\-\u4e00-\u9fff ()（）+]+\.exe$", re.IGNORECASE)

MAX_DOWNLOAD_BYTES = 150 * 1024 * 1024  # 150 MB hard cap
MIN_DOWNLOAD_BYTES = 100 * 1024         # 100 KB sanity floor
_MAX_REDIRECTS = 5

_VERSION_MIRROR_TEMPLATES = (
    ("ghfast.top", "https://ghfast.top/https://raw.githubusercontent.com/{repo}/main/version.json"),
    ("gh-proxy.com", "https://gh-proxy.com/https://raw.githubusercontent.com/{repo}/main/version.json"),
    ("raw.gitmirror.com", "https://raw.gitmirror.com/{repo}/main/version.json"),
    ("raw.githubusercontent.com", "https://raw.githubusercontent.com/{repo}/main/version.json"),
)

_DOWNLOAD_MIRRORS = (
    ("ghfast.top", "https://ghfast.top/{url}"),
    ("gh-proxy.com", "https://gh-proxy.com/{url}"),
    ("ghproxy.net", "https://ghproxy.net/{url}"),
    ("GitHub 直连", "{url}"),
)

_ACTIVE_STATES = frozenset({"downloading", "verifying", "installing"})


def sanitize_repo(repo: str) -> str:
    """Validates owner/name repository format; falls back to GITHUB_REPO if invalid."""
    cleaned = str(repo or "").strip()
    if _REPO_RE.fullmatch(cleaned) and ".." not in cleaned:
        return cleaned
    return GITHUB_REPO


def parse_version(v: str) -> tuple[int, ...]:
    """Parses version strings like 'v1.1.0', '1.0', '1.0.2-beta' into numeric tuples."""
    text = str(v or "").strip()
    if text.lower().startswith("v"):
        text = text[1:]
    nums = [int(m) for m in _VERSION_NUMS_RE.findall(text)]
    return tuple(nums) if nums else (0,)


def is_newer_version(latest: str, current: str) -> bool:
    """Compares two semantic version tuples, zero-padding the shorter tuple."""
    a = parse_version(latest)
    b = parse_version(current)
    max_len = max(len(a), len(b))
    a_pad = a + (0,) * (max_len - len(a))
    b_pad = b + (0,) * (max_len - len(b))
    return a_pad > b_pad


def validate_release_url(url: str, repo: str) -> bool:
    """Strictly allows only https://github.com/{repo}/releases/download/... without traversal."""
    safe_repo = sanitize_repo(repo)
    raw = str(url or "").strip()
    if not raw or len(raw) > 1024:
        return False
    try:
        parsed = urlparse(raw)
    except Exception:
        return False
    if parsed.scheme != "https":
        return False
    if parsed.netloc.lower() != "github.com":
        return False
    if parsed.username is not None or parsed.password is not None:
        return False
    if parsed.fragment:
        return False
    expected_prefix = f"/{safe_repo}/releases/download/"
    decoded_path = unquote(parsed.path or "")
    if not parsed.path.startswith(expected_prefix):
        return False
    if ".." in parsed.path or ".." in decoded_path:
        return False
    if "\\" in parsed.path or "\\" in decoded_path:
        return False
    return True


def _validate_release_page_url(url: str, repo: str) -> str:
    safe_repo = sanitize_repo(repo)
    default_url = f"https://github.com/{safe_repo}/releases"
    raw = str(url or "").strip()
    if not raw:
        return default_url
    try:
        parsed = urlparse(raw)
    except Exception:
        return default_url
    if (
        parsed.scheme == "https"
        and parsed.netloc.lower() == "github.com"
        and parsed.path.startswith(f"/{safe_repo}/releases")
        and ".." not in unquote(parsed.path)
    ):
        return raw
    return default_url


def sanitize_filename(name: str, fallback_url: str = "") -> str:
    """Allows only a plain .exe filename with no directory separators or traversal."""
    candidates = [str(name or "").strip()]
    if fallback_url:
        try:
            candidates.append(unquote(Path(urlparse(fallback_url).path).name))
        except Exception:
            pass
    for cand in candidates:
        if not cand or len(cand) > 120:
            continue
        if "/" in cand or "\\" in cand or ".." in cand:
            continue
        if Path(cand).name != cand:
            continue
        if _SAFE_FILENAME_RE.fullmatch(cand):
            return cand
    return "CourseHub-update.exe"


async def _get_https_only(
    client: httpx.AsyncClient,
    url: str,
    headers: dict[str, str] | None = None,
    max_redirects: int = _MAX_REDIRECTS,
) -> httpx.Response:
    """Performs GET following only HTTPS redirects to prevent protocol downgrade."""
    current = url
    for _ in range(max_redirects + 1):
        parsed = urlparse(current)
        if parsed.scheme != "https":
            raise ValueError(f"已拦截非 HTTPS 重定向: {parsed.scheme}")
        resp = await client.get(current, headers=headers, follow_redirects=False)
        if resp.status_code in (301, 302, 303, 307, 308):
            location = resp.headers.get("location", "").strip()
            if not location:
                return resp
            next_url = urljoin(current, location)
            if urlparse(next_url).scheme != "https":
                raise ValueError("已拦截重定向至非 HTTPS 地址")
            current = next_url
            continue
        return resp
    raise ValueError("重定向次数超过限制")


def _build_check_result(
    *,
    ok: bool,
    current_version: str,
    latest_version: str = "",
    notes: str = "",
    patch_name: str = "",
    patch_url: str = "",
    patch_sha256: str = "",
    patch_size: int = 0,
    release_url: str = "",
    source: str = "",
    error: str = "",
) -> dict[str, Any]:
    has_update = bool(ok and latest_version and is_newer_version(latest_version, current_version))
    return {
        "ok": ok,
        "current_version": str(current_version),
        "latest_version": str(latest_version),
        "has_update": has_update,
        "notes": str(notes),
        "patch_name": str(patch_name),
        "patch_url": str(patch_url),
        "patch_sha256": str(patch_sha256).lower(),
        "patch_size": max(0, int(patch_size or 0)),
        "release_url": str(release_url),
        "source": str(source),
        "error": str(error),
    }


def _parse_int(val: Any) -> int:
    try:
        return max(0, int(val or 0))
    except (TypeError, ValueError):
        return 0


def _pick_release_asset(assets: list[Any], repo: str) -> tuple[str, str, int]:
    """Selects preferred patch .exe asset, falling back to any .exe installer asset."""
    preferred: tuple[str, str, int] | None = None
    fallback: tuple[str, str, int] | None = None
    for item in assets:
        if not isinstance(item, dict):
            continue
        name = str(item.get("name") or "").strip()
        dl_url = str(item.get("browser_download_url") or "").strip()
        size = _parse_int(item.get("size"))
        if not name.lower().endswith(".exe"):
            continue
        if not validate_release_url(dl_url, repo):
            continue
        safe_name = sanitize_filename(name, dl_url)
        low = name.lower()
        if ("补丁" in name or "patch" in low) and preferred is None:
            preferred = (safe_name, dl_url, size)
        elif fallback is None:
            fallback = (safe_name, dl_url, size)
    return preferred or fallback or ("", "", 0)


async def check_for_updates(repo: str = GITHUB_REPO, current_version: str = APP_VERSION) -> dict[str, Any]:
    """Checks for a newer CourseHub release via domestic mirrors, falling back to GitHub API."""
    safe_repo = sanitize_repo(repo)
    errors: list[str] = []
    headers = {"User-Agent": "CourseHub-Updater", "Accept": "application/json"}

    # Channel 1: version.json across domestic mirrors (6s timeout each)
    async with httpx.AsyncClient(timeout=6.0, follow_redirects=False) as client:
        for mirror_name, tpl in _VERSION_MIRROR_TEMPLATES:
            url = tpl.format(repo=safe_repo)
            try:
                resp = await _get_https_only(client, url, headers=headers)
                if resp.status_code != 200:
                    errors.append(f"{mirror_name}: HTTP {resp.status_code}")
                    continue
                data = resp.json()
                if not isinstance(data, dict):
                    errors.append(f"{mirror_name}: 响应不是 JSON 对象")
                    continue
                latest = str(data.get("version") or "").strip()
                if not latest:
                    errors.append(f"{mirror_name}: 缺少 version 字段")
                    continue
                raw_patch_url = str(data.get("patch_url") or "").strip()
                if raw_patch_url and not validate_release_url(raw_patch_url, safe_repo):
                    errors.append(f"{mirror_name}: patch_url 未通过白名单校验")
                    continue
                raw_sha = str(data.get("patch_sha256") or "").strip().lower()
                patch_sha = raw_sha if _SHA256_RE.fullmatch(raw_sha) else ""
                patch_name = (
                    sanitize_filename(str(data.get("patch_name") or ""), raw_patch_url)
                    if raw_patch_url
                    else ""
                )
                release_url = _validate_release_page_url(str(data.get("release_url") or ""), safe_repo)
                return _build_check_result(
                    ok=True,
                    current_version=current_version,
                    latest_version=latest,
                    notes=str(data.get("notes") or "").strip(),
                    patch_name=patch_name,
                    patch_url=raw_patch_url,
                    patch_sha256=patch_sha,
                    patch_size=_parse_int(data.get("patch_size")),
                    release_url=release_url,
                    source=mirror_name,
                )
            except Exception as exc:
                errors.append(f"{mirror_name}: {exc}")

    # Channel 2: GitHub Releases latest API fallback (8s timeout)
    api_url = f"https://api.github.com/repos/{safe_repo}/releases/latest"
    api_headers = {
        "Accept": "application/vnd.github+json",
        "User-Agent": "CourseHub-Updater",
    }
    try:
        async with httpx.AsyncClient(timeout=8.0, follow_redirects=False) as client:
            resp = await _get_https_only(client, api_url, headers=api_headers)
            if resp.status_code != 200:
                errors.append(f"GitHub API: HTTP {resp.status_code}")
            else:
                data = resp.json()
                if not isinstance(data, dict):
                    errors.append("GitHub API: 响应不是 JSON 对象")
                else:
                    latest = str(data.get("tag_name") or "").strip()
                    if not latest:
                        errors.append("GitHub API: 缺少 tag_name 字段")
                    else:
                        assets = data.get("assets") if isinstance(data.get("assets"), list) else []
                        patch_name, patch_url, patch_size = _pick_release_asset(assets, safe_repo)
                        release_url = _validate_release_page_url(str(data.get("html_url") or ""), safe_repo)
                        return _build_check_result(
                            ok=True,
                            current_version=current_version,
                            latest_version=latest,
                            notes=str(data.get("body") or "").strip(),
                            patch_name=patch_name,
                            patch_url=patch_url,
                            patch_sha256="",
                            patch_size=patch_size,
                            release_url=release_url,
                            source="GitHub API",
                        )
    except Exception as exc:
        errors.append(f"GitHub API: {exc}")

    return _build_check_result(
        ok=False,
        current_version=current_version,
        release_url=f"https://github.com/{safe_repo}/releases",
        error="；".join(errors) if errors else "检查更新失败，请稍后重试",
    )


class UpdateManager:
    """Manages single-flight update downloads, integrity checks, and safe installer launch."""

    def __init__(self) -> None:
        self._lock = asyncio.Lock()
        self._state: dict[str, Any] = {
            "state": "idle",
            "percent": 0,
            "downloaded_bytes": 0,
            "total_bytes": 0,
            "mirror": "",
            "version": "",
            "file_path": "",
            "message": "",
            "error": "",
        }

    def get_status(self) -> dict[str, Any]:
        return dict(self._state)

    def is_busy(self) -> bool:
        return self._state["state"] in _ACTIVE_STATES

    def _set_status(self, **kwargs: Any) -> None:
        self._state.update(kwargs)

    async def _stream_from_mirror(
        self,
        mirror_url: str,
        part_path: Path,
        expected_size: int,
        expected_sha256: str,
    ) -> tuple[int, str]:
        """Streams download over HTTPS only, enforces size/MZ/SHA256 constraints."""
        hasher = hashlib.sha256()
        downloaded = 0
        header = b""
        current = mirror_url

        async with httpx.AsyncClient(
            timeout=httpx.Timeout(connect=10.0, read=60.0, write=15.0, pool=10.0),
            follow_redirects=False,
        ) as client:
            for _ in range(_MAX_REDIRECTS + 1):
                if urlparse(current).scheme != "https":
                    raise ValueError("已拦截非 HTTPS 下载地址")
                async with client.stream(
                    "GET",
                    current,
                    headers={"User-Agent": "CourseHub-Updater"},
                ) as resp:
                    if resp.status_code in (301, 302, 303, 307, 308):
                        location = resp.headers.get("location", "").strip()
                        if not location:
                            raise ValueError(f"重定向响应缺少 Location (HTTP {resp.status_code})")
                        next_url = urljoin(current, location)
                        if urlparse(next_url).scheme != "https":
                            raise ValueError("已拦截重定向至非 HTTPS 下载地址")
                        current = next_url
                        continue

                    if resp.status_code != 200:
                        raise ValueError(f"HTTP {resp.status_code}")

                    content_len = _parse_int(resp.headers.get("content-length"))
                    if content_len > MAX_DOWNLOAD_BYTES:
                        raise ValueError("更新包超过 150 MB 安全限制")
                    total = content_len or expected_size
                    self._set_status(total_bytes=total, downloaded_bytes=0, percent=0)

                    with open(part_path, "wb") as fp:
                        async for chunk in resp.aiter_bytes(chunk_size=65536):
                            if not chunk:
                                continue
                            if len(header) < 2:
                                header += chunk[: 2 - len(header)]
                                if len(header) == 2 and header != b"MZ":
                                    raise ValueError("下载内容不是有效的 Windows 可执行文件")
                            downloaded += len(chunk)
                            if downloaded > MAX_DOWNLOAD_BYTES:
                                raise ValueError("下载文件超过 150 MB 安全上限，已中止")
                            hasher.update(chunk)
                            fp.write(chunk)
                            pct = int(min(99, downloaded * 100 // total)) if total > 0 else 0
                            self._set_status(downloaded_bytes=downloaded, percent=pct)
                    break
            else:
                raise ValueError("下载重定向次数过多")

        self._set_status(state="verifying", message="正在校验更新包完整性...", percent=99)
        if downloaded < MIN_DOWNLOAD_BYTES:
            raise ValueError(f"更新包过小（{downloaded} 字节），疑似不完整或被拦截")
        if header != b"MZ":
            raise ValueError("文件头校验失败（非合法 .exe）")

        digest = hasher.hexdigest().lower()
        if expected_sha256 and digest != expected_sha256:
            raise ValueError("SHA256 完整性校验不一致，已自动丢弃并尝试下一镜像")
        return downloaded, digest

    async def download(
        self,
        *,
        version: str,
        patch_url: str,
        patch_name: str = "",
        patch_sha256: str = "",
        patch_size: int = 0,
        repo: str = GITHUB_REPO,
    ) -> dict[str, Any]:
        safe_repo = sanitize_repo(repo)
        raw_url = str(patch_url or "").strip()
        if not validate_release_url(raw_url, safe_repo):
            self._set_status(
                state="error",
                error="下载链接未通过安全白名单校验",
                message="下载链接无效",
            )
            return self.get_status()

        async with self._lock:
            if self.is_busy():
                return self.get_status()

            safe_name = sanitize_filename(patch_name, raw_url)
            expected_sha = str(patch_sha256 or "").strip().lower()
            if expected_sha and not _SHA256_RE.fullmatch(expected_sha):
                expected_sha = ""
            expected_size = _parse_int(patch_size)

            updates_dir = (DATA_DIR / "updates").resolve()
            updates_dir.mkdir(parents=True, exist_ok=True)
            final_path = (updates_dir / safe_name).resolve()
            if not final_path.is_relative_to(updates_dir):
                self._set_status(
                    state="error",
                    error="目标文件名存在路径风险，已拦截",
                    message="下载被拦截",
                )
                return self.get_status()
            part_path = final_path.with_name(f"{safe_name}.part")

            self._set_status(
                state="downloading",
                percent=0,
                downloaded_bytes=0,
                total_bytes=expected_size,
                mirror="",
                version=str(version or ""),
                file_path="",
                message="正在准备下载更新包...",
                error="",
            )

            errors: list[str] = []
            for mirror_name, tpl in _DOWNLOAD_MIRRORS:
                mirror_url = tpl.format(url=raw_url)
                self._set_status(
                    state="downloading",
                    mirror=mirror_name,
                    downloaded_bytes=0,
                    percent=0,
                    message=f"正在通过 {mirror_name} 下载更新包...",
                    error="",
                )
                try:
                    part_path.unlink(missing_ok=True)
                    downloaded, _digest = await self._stream_from_mirror(
                        mirror_url=mirror_url,
                        part_path=part_path,
                        expected_size=expected_size,
                        expected_sha256=expected_sha,
                    )
                    os.replace(part_path, final_path)
                    self._set_status(
                        state="ready",
                        percent=100,
                        downloaded_bytes=downloaded,
                        total_bytes=downloaded,
                        file_path=str(final_path),
                        message="更新包下载并校验完成，准备安装...",
                        error="",
                    )
                    return self.get_status()
                except Exception as exc:
                    part_path.unlink(missing_ok=True)
                    errors.append(f"{mirror_name}: {exc}")

            self._set_status(
                state="error",
                percent=0,
                file_path="",
                message="所有加速线路下载失败",
                error="；".join(errors) if errors else "下载失败，请稍后重试或前往 Releases 页手动下载",
            )
            return self.get_status()

    def launch_installer(self) -> dict[str, Any]:
        """Verifies the downloaded patch .exe inside DATA_DIR/updates and launches it if frozen."""
        file_str = str(self._state.get("file_path") or "").strip()
        if not file_str:
            return {"ok": False, "will_exit": False, "error": "尚未下载更新包"}

        updates_dir = (DATA_DIR / "updates").resolve()
        final_path = Path(file_str).resolve()
        if not final_path.is_relative_to(updates_dir):
            return {"ok": False, "will_exit": False, "error": "更新包路径超出安全目录，已拦截"}
        if not final_path.is_file():
            return {"ok": False, "will_exit": False, "error": "更新包文件不存在，请重新下载"}
        if final_path.suffix.lower() != ".exe":
            return {"ok": False, "will_exit": False, "error": "更新包扩展名不合法"}
        try:
            with open(final_path, "rb") as fp:
                magic = fp.read(2)
        except Exception as exc:
            return {"ok": False, "will_exit": False, "error": f"读取更新包失败: {exc}"}
        if magic != b"MZ":
            return {"ok": False, "will_exit": False, "error": "更新包不是合法的 Windows 可执行文件"}

        if getattr(sys, "frozen", False):
            try:
                creationflags = (
                    getattr(subprocess, "DETACHED_PROCESS", 0)
                    | getattr(subprocess, "CREATE_NEW_PROCESS_GROUP", 0)
                )
                subprocess.Popen(
                    [str(final_path), "/SILENT", "/NORESTART", f"/DIR={BASE_DIR}"],
                    cwd=str(updates_dir),
                    stdin=subprocess.DEVNULL,
                    stdout=subprocess.DEVNULL,
                    stderr=subprocess.DEVNULL,
                    creationflags=creationflags,
                    close_fds=True,
                )
                self._set_status(
                    state="installing",
                    message="已启动更新程序，软件即将自动关闭并完成原地更新...",
                    error="",
                )
                return {
                    "ok": True,
                    "will_exit": True,
                    "message": "已启动更新程序，软件即将自动关闭并完成原地更新...",
                }
            except Exception as exc:
                self._set_status(state="error", error=f"启动更新程序失败: {exc}", message="启动更新程序失败")
                return {"ok": False, "will_exit": False, "error": f"启动更新程序失败: {exc}"}

        return {
            "ok": True,
            "will_exit": False,
            "file_path": str(final_path),
            "message": f"当前为源码运行模式，更新包已下载并校验完成：{final_path}（请手动运行或 git pull）",
        }


update_manager = UpdateManager()
