"""Unified AI & local question-bank solver (OpenAI-compatible API Key + Local Bank)."""
from __future__ import annotations

import json
import re
from pathlib import Path
from typing import Any

import httpx


def _normalize(text: str) -> str:
    return re.sub(r"[\s\W_]+", "", text or "", flags=re.UNICODE).lower()


_REFUSAL_RE = re.compile(
    r"无法回答|不能帮|抱歉.*(?:无法|不能)|很抱歉|I\s+cannot|I\s+can't|I\s+am\s+unable|"
    r"sorry.*(?:cannot|can't|unable|assist)|unable\s+to|cannot\s+(?:assist|help|answer|fulfill)|"
    r"can't\s+(?:assist|help|answer|fulfill)|学术诚信|作弊|违规",
    re.IGNORECASE | re.DOTALL,
)


class AIAnswerEngine:
    def __init__(self, ai_cfg: dict[str, Any], browser_cfg: dict[str, Any] | None = None) -> None:
        self.cfg = ai_cfg
        self.browser_cfg = browser_cfg or {}
        self._local_bank: list[dict[str, Any]] = []
        self._load_local_bank()

    def _load_local_bank(self) -> None:
        path_str = (self.cfg.get("local_bank_path") or "").strip()
        if not path_str:
            return
        p = Path(path_str)
        if not p.is_file():
            return
        try:
            raw = p.read_text(encoding="utf-8-sig")
            if p.suffix.lower() == ".json":
                data = json.loads(raw)
                if isinstance(data, list):
                    self._local_bank = [x for x in data if isinstance(x, dict)]
                elif isinstance(data, dict):
                    self._local_bank = [{"q": k, "a": v} for k, v in data.items()]
        except Exception:
            self._local_bank = []

    def lookup_local(self, question: str) -> str | None:
        if not self._local_bank:
            return None
        nq = _normalize(question)
        if not nq:
            return None
        for item in self._local_bank:
            q = _normalize(str(item.get("q") or item.get("question") or ""))
            if q and (nq in q or q in nq):
                ans = item.get("a") or item.get("answer")
                if ans is not None:
                    return str(ans).strip()
        return None

    @staticmethod
    def _build_prompts(
        question: str,
        qtype: str = "单选题",
        options: list[str] | None = None,
        latex_hints: list[str] | None = None,
    ) -> tuple[str, str]:
        opt_lines = "\n".join(f"{chr(65 + i)}. {o}" for i, o in enumerate(options or []))
        latex_block = "\n".join(latex_hints or [])

        system_prompt = (
            "请准确解答以下问题，并只返回合法 JSON，不要包含 Markdown 代码块或多余解释。\n"
            "JSON 格式: {\"answer\": \"...\", \"reason\": \"简短依据\"}\n"
            "规则:\n"
            "- 单选题: answer 只填单个大写字母 A/B/C/D\n"
            "- 判断题: answer 只填 A(正确) 或 B(错误)\n"
            "- 多选题: answer 填连续大写字母如 ACD\n"
            "- 填空题: answer 填准确结果，多空用 || 分隔"
        )
        user_prompt = f"题型: {qtype}\n题目:\n{question}\n"
        if opt_lines:
            user_prompt += f"\n选项:\n{opt_lines}\n"
        if latex_block:
            user_prompt += f"\n公式(LaTeX):\n{latex_block}\n"
        return system_prompt, user_prompt

    async def _solve_via_api(
        self,
        question: str,
        qtype: str = "单选题",
        options: list[str] | None = None,
        latex_hints: list[str] | None = None,
    ) -> dict[str, Any]:
        api_key = (self.cfg.get("api_key") or "").strip()
        base_url = (self.cfg.get("base_url") or "https://api.deepseek.com/v1").rstrip("/")
        model = (self.cfg.get("model") or "deepseek-chat").strip()
        if not api_key and "127.0.0.1" not in base_url and "localhost" not in base_url:
            return {"ok": False, "source": "none", "answer": "", "reason": "未填写 AI API Key"}

        system_prompt, user_prompt = self._build_prompts(question, qtype, options, latex_hints)
        headers = {"Content-Type": "application/json"}
        if api_key:
            headers["Authorization"] = f"Bearer {api_key}"

        reasoning_effort = str(self.cfg.get("reasoning_effort") or "high").strip().lower()
        payload: dict[str, Any] = {
            "model": model,
            "temperature": float(self.cfg.get("temperature", 0.1)),
            "messages": [
                {"role": "system", "content": system_prompt},
                {"role": "user", "content": user_prompt},
            ],
        }
        if reasoning_effort in ("low", "medium", "high"):
            payload["reasoning_effort"] = reasoning_effort

        timeout = max(60.0, float(self.cfg.get("timeout_secs", 90)))
        try:
            async with httpx.AsyncClient(timeout=timeout) as client:
                resp = await client.post(f"{base_url}/chat/completions", headers=headers, json=payload)
                if resp.status_code in (400, 422) and "reasoning_effort" in payload:
                    payload.pop("reasoning_effort", None)
                    resp = await client.post(f"{base_url}/chat/completions", headers=headers, json=payload)
                resp.raise_for_status()
                data = resp.json()
            content = data["choices"][0]["message"]["content"].strip()
            parsed = _extract_json(content)
            ans = str(parsed.get("answer", "")).strip()
            reason = str(parsed.get("reason", "")).strip()
            return {"ok": bool(ans), "source": "ai", "answer": ans, "reason": reason or content[:120]}
        except Exception as e:
            return {"ok": False, "source": "ai", "answer": "", "reason": f"AI 接口调用失败: {e}"}

    async def solve(
        self,
        question: str,
        qtype: str = "单选题",
        options: list[str] | None = None,
        latex_hints: list[str] | None = None,
        force_mode: str | None = None,
    ) -> dict[str, Any]:
        local_hit = self.lookup_local(question)
        if local_hit:
            return {"ok": True, "source": "local", "answer": local_hit, "reason": "本地题库命中"}
        if not self.cfg.get("enabled", True):
            return {"ok": False, "source": "none", "answer": "", "reason": "AI 答题未启用"}
        return await self._solve_via_api(question=question, qtype=qtype, options=options, latex_hints=latex_hints)

    async def solve_batch(
        self,
        items: list[dict[str, Any]],
        force_mode: str | None = None,
    ) -> dict[str, Any]:
        if not items:
            return {"ok": True, "source": "none", "answers": {}, "reason": "空题目列表"}
        if not self.cfg.get("enabled", True):
            return {"ok": False, "source": "none", "answers": {}, "reason": "AI 答题未启用"}

        api_key = (self.cfg.get("api_key") or "").strip()
        base_url = (self.cfg.get("base_url") or "https://api.deepseek.com/v1").rstrip("/")
        if not api_key and "127.0.0.1" not in base_url and "localhost" not in base_url:
            return {"ok": False, "source": "none", "answers": {}, "reason": "未填写 AI API Key"}

        system_prompt = (
            "请准确解答以下问题，并仅返回合法 JSON，不要包含 Markdown 代码块或多余文字。\n"
            "JSON 格式: {\"answers\": {\"1\": \"A\", \"2\": \"AC\"}}\n"
            "格式要求:\n"
            "- 键名与题号完全一致（如 \"1\", \"2\"）\n"
            "- 单选题只填单个大写字母 A/B/C/D\n"
            "- 判断题只填 A(正确) 或 B(错误)\n"
            "- 多选题/不定项填连续大写字母如 ACD\n"
            "- 填空题多空用 || 分隔；简答题给出简洁要点"
        )
        blocks: list[str] = []
        for it in items:
            key = str(it.get("key") or "")
            qt = str(it.get("qtype") or "单选题")
            qtxt = str(it.get("question") or "").strip()
            opts = it.get("options") or []
            opt_block = "\n".join(f"  {o}" for o in opts) if opts else ""
            blocks.append(f"[{key}] ({qt}) {qtxt}" + (f"\n{opt_block}" if opt_block else ""))
        user_prompt = "\n\n".join(blocks)

        headers = {"Content-Type": "application/json"}
        if api_key:
            headers["Authorization"] = f"Bearer {api_key}"
        reasoning_effort = str(self.cfg.get("reasoning_effort") or "high").strip().lower()
        payload: dict[str, Any] = {
            "model": (self.cfg.get("model") or "deepseek-chat").strip(),
            "temperature": float(self.cfg.get("temperature", 0.1)),
            "messages": [
                {"role": "system", "content": system_prompt},
                {"role": "user", "content": user_prompt},
            ],
        }
        if reasoning_effort in ("low", "medium", "high"):
            payload["reasoning_effort"] = reasoning_effort

        timeout = max(90.0, float(self.cfg.get("timeout_secs", 90)) * 2.0)
        try:
            async with httpx.AsyncClient(timeout=timeout) as client:
                resp = await client.post(f"{base_url}/chat/completions", headers=headers, json=payload)
                if resp.status_code in (400, 422) and "reasoning_effort" in payload:
                    payload.pop("reasoning_effort", None)
                    resp = await client.post(f"{base_url}/chat/completions", headers=headers, json=payload)
                resp.raise_for_status()
                data = resp.json()
            content = data["choices"][0]["message"]["content"].strip()
            parsed = _extract_json(content)
            cand = parsed.get("answers") if isinstance(parsed.get("answers"), dict) else parsed
            ans_map: dict[str, str] = {}
            if isinstance(cand, dict):
                for k, v in cand.items():
                    if k in ("answer", "reason"):
                        continue
                    ks = str(k).strip()
                    vs = str(v).strip() if v is not None else ""
                    if ks and vs:
                        ans_map[ks] = vs
            return {
                "ok": bool(ans_map),
                "source": "ai",
                "answers": ans_map,
                "reason": "" if ans_map else f"批量响应未解析出答案: {content[:120]}",
            }
        except Exception as e:
            return {"ok": False, "source": "ai", "answers": {}, "reason": f"批量 AI 接口失败: {e}"}

    async def test_connection(self) -> dict[str, Any]:
        return await self.solve(
            question="1 + 1 等于多少？",
            qtype="单选题",
            options=["1", "2", "3", "4"],
        )


def _extract_json(text: str) -> dict[str, Any]:
    cleaned = re.sub(r"^```(?:json)?\s*|\s*```$", "", text.strip(), flags=re.IGNORECASE)
    try:
        obj = json.loads(cleaned)
        if isinstance(obj, dict):
            return obj
    except Exception:
        pass
    m = re.search(r"\{.*\}", cleaned, flags=re.DOTALL)
    if m:
        try:
            obj = json.loads(m.group(0))
            if isinstance(obj, dict):
                return obj
        except Exception:
            pass
    if cleaned and _REFUSAL_RE.search(cleaned):
        return {"answer": "", "reason": f"模型拒答或非预期回复: {cleaned[:120]}"}
    return {"answer": cleaned.splitlines()[0].strip() if cleaned else "", "reason": "非 JSON 回退解析"}
