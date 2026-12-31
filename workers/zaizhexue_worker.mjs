// CourseHub Zaizhexue (ZJOOC) Worker:
// 1. Course selection via selectedCourseId / selectedCourseName
// 2. Chapter content 3-tier strategy:
//    Tier 1: direct finish / videoPlaying(duration, 100) -> verify learnStatus === 2
//    Tier 2: 16x no-video heartbeat progress reporting -> verify learnStatus === 2
//    Tier 3: 16x muted low-quality real playback fallback
// 3. Homework:
//    - Harvest rightAnswer from completed papers via scoreDetail into local bank
//    - If allowCount >= 2 && autoSubmit: fast placeholder pass -> harvest official answers -> redo for 100%
//    - If allowCount === 1 (or bank probe failed): local bank + AI solver (/api/ai/solve)
// 4. Exam: strictly AI-only single attempt (never blind submit)

const crypto = await import("node:crypto");
const fs = await import("node:fs/promises");
const path = await import("node:path");
const { fileURLToPath } = await import("node:url");

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "..");
const RUNTIME_DIR = path.join(ROOT, "data", "runtime");
const JOB_FILE = path.join(RUNTIME_DIR, "zaizhexue_worker.job.json");
const BANK_FILE = path.join(RUNTIME_DIR, "zaizhexue_tiku.json");

const job = JSON.parse(await fs.readFile(JOB_FILE, "utf8"));
const SPACE = job.spaceName || "CourseHub统一空间";
const STOP_FLAG = job._stop_flag || path.join(RUNTIME_DIR, "zaizhexue_worker.stop.flag");
const LOG_FILE = job._log_file || "";
const AI_ENDPOINT = job.aiEndpoint || "http://127.0.0.1:18620/api/ai/solve";
const AI_BATCH_ENDPOINT = AI_ENDPOINT.replace(/\/solve$/, "/solve_batch");

const DO_CHAPTERS = job.doChapters !== false;
const DO_HOMEWORK = job.doHomework !== false;
const DO_EXAM = Boolean(job.doExam);
const AUTO_SUBMIT = job.autoSubmit !== false;
const FAST_PROBE_RETAKE = job.fastProbeRetake !== false;
const VIDEO_SPEED = Math.min(16, Math.max(1, Number(job.videoSpeed || 16)));
const SKIP_COMPLETED = job.skipCompleted !== false;

const APPID = "D1R0m75G";

async function emitLine(line) {
  const txt = String(line);
  if (LOG_FILE) {
    try {
      await fs.appendFile(LOG_FILE, txt + "\n", "utf8");
      return;
    } catch {}
  }
  console.log(txt);
}

async function report(done, total, stage) {
  await emitLine(`PROGRESS:${done}/${total}|${stage}`);
}

async function shouldStop() {
  try {
    await fs.stat(STOP_FLAG);
    return true;
  } catch {
    return false;
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const md5 = (s) => crypto.createHash("md5").update(String(s)).digest("hex");
const rand32 = () => {
  const chars = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
  let s = "";
  for (let i = 0; i < 32; i++) s += chars[Math.floor(Math.random() * chars.length)];
  return s;
};

function stripHtml(s) {
  return String(s || "")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/\s+/g, " ")
    .trim();
}

function normText(s) {
  return stripHtml(s)
    .toLowerCase()
    .replace(/[\s\p{P}\p{S}]+/gu, "");
}

function makeSignHeaders(includeOpenId = false) {
  const ts = Date.parse(new Date());
  const sign = md5(ts + "gxpt_lanao");
  const nonce = rand32();
  const clientsign = md5(`appid=${APPID}&timestamp=${ts}&nonce=${nonce}`);
  const timeParam = rand32() + ts;
  const headers = {
    SignCheck: sign,
    TimeDate: String(ts),
    appid: APPID,
    timestamp: String(ts),
    nonce,
    clientsign,
  };
  if (includeOpenId) headers.openid = sign;
  return { headers, timeParam };
}

async function getSpace() {
  const found = (await listTaskSpaces()).find((s) => s.name === SPACE);
  if (!found) return await taskSpace(SPACE);
  if (found.ownership === "user") return await claimTaskSpace(found.id);
  if (found.ownership === "agentDelegatedToUser") return await takeOverTaskSpace(found.id);
  return await taskSpace(found.id);
}

async function zjoocGet(page, service, params = {}) {
  const { headers, timeParam } = makeSignHeaders(false);
  const qs = new URLSearchParams();
  qs.set("time", timeParam);
  qs.set("service", service);
  for (const [k, v] of Object.entries(params)) {
    qs.set(`params[${k}]`, v == null ? "" : String(v));
  }
  qs.set("checkTimeout", "true");
  return await page.evaluate(
    async ({ url, headers }) => {
      const token = window.localStorage.getItem("token") || "";
      const r = await fetch(url, {
        method: "GET",
        credentials: "include",
        headers: { Authorization: token, ...headers },
      });
      const text = await r.text();
      try {
        return JSON.parse(text);
      } catch {
        return { success: false, resultCode: r.status, message: text.slice(0, 300) };
      }
    },
    { url: `/ajax?${qs.toString()}`, headers }
  );
}

async function zjoocPostBody(page, service, payload) {
  const { headers, timeParam } = makeSignHeaders(true);
  return await page.evaluate(
    async ({ service, payload, headers, timeParam }) => {
      const token = window.localStorage.getItem("token") || "";
      const fullHeaders = { Authorization: token, ...headers };
      if (window.$ && typeof window.$.ajax === "function") {
        return await new Promise((resolve) => {
          window.$.ajax({
            url: `/ajax?time=${timeParam}&checkTimeout=true`,
            type: "POST",
            cache: false,
            headers: fullHeaders,
            dataType: "json",
            data: { service, body: true, params: payload },
            success: (res) => resolve(res),
            error: (xhr, status, err) =>
              resolve({
                success: false,
                resultCode: xhr?.status || -1,
                message: xhr?.responseText?.slice(0, 300) || String(err || status),
              }),
          });
        });
      }
      // Fallback form encoder if jQuery is absent
      const encode = (obj, prefix = "") => {
        const parts = [];
        for (const [k, v] of Object.entries(obj)) {
          const key = prefix ? `${prefix}[${k}]` : k;
          if (v !== null && typeof v === "object") {
            parts.push(...encode(v, key));
          } else {
            parts.push(`${encodeURIComponent(key)}=${encodeURIComponent(v == null ? "" : String(v))}`);
          }
        }
        return parts;
      };
      const bodyStr = encode({ service, body: true, params: payload }).join("&");
      const r = await fetch(`/ajax?time=${timeParam}&checkTimeout=true`, {
        method: "POST",
        credentials: "include",
        headers: { ...fullHeaders, "Content-Type": "application/x-www-form-urlencoded; charset=UTF-8" },
        body: bodyStr,
      });
      return await r.json().catch(() => ({ success: false, resultCode: r.status }));
    },
    { service, payload, headers, timeParam }
  );
}

// Local bank persistence
async function loadBank() {
  try {
    const raw = await fs.readFile(BANK_FILE, "utf8");
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === "object") {
      return { byId: parsed.byId || {}, byStem: parsed.byStem || {} };
    }
  } catch {}
  return { byId: {}, byStem: {} };
}

async function saveBank(bank) {
  try {
    await fs.writeFile(BANK_FILE, JSON.stringify(bank, null, 2), "utf8");
  } catch {}
}

function recordBankQuestion(bank, q) {
  if (!q) return 0;
  let added = 0;
  const ans = Array.isArray(q.rightAnswer)
    ? q.rightAnswer.filter(Boolean).join(",")
    : String(q.rightAnswer ?? "").trim();
  const stem = stripHtml(q.subjectName || "");
  const opts = (q.subjectOptions || []).map((o) => ({
    head: String(o.optionHead || "").trim().toUpperCase(),
    text: stripHtml(o.optionContent || ""),
  }));

  if (ans) {
    const answerTexts = ans
      .split(",")
      .map((h) => h.trim().toUpperCase())
      .map((h) => opts.find((o) => o.head === h)?.text || "")
      .filter(Boolean);
    const entry = {
      id: String(q.id || ""),
      subjectType: Number(q.subjectType || 1),
      stem,
      rightAnswer: ans,
      answerTexts,
      updatedAt: new Date().toISOString(),
    };
    if (q.id) {
      if (!bank.byId[q.id]) added++;
      bank.byId[q.id] = entry;
    }
    const nk = normText(stem);
    if (nk && nk.length >= 6) {
      bank.byStem[nk] = entry;
    }
  }
  if (Array.isArray(q.childrenList)) {
    for (const ch of q.childrenList) {
      added += recordBankQuestion(bank, ch);
    }
  }
  return added;
}

function lookupBankAnswer(bank, q) {
  const opts = (q.subjectOptions || []).map((o) => ({
    head: String(o.optionHead || "").trim().toUpperCase(),
    text: stripHtml(o.optionContent || ""),
  }));
  const mapEntryToCurrentOptions = (entry) => {
    if (!entry || !entry.rightAnswer) return null;
    const st = Number(q.subjectType || 1);
    if ((st === 1 || st === 2 || st === 3 || st === 10) && opts.length && entry.answerTexts?.length) {
      // Map by option text first (handles option shuffling!)
      const matchedHeads = [];
      for (const targetTxt of entry.answerTexts) {
        const nt = normText(targetTxt);
        const hit = opts.find((o) => normText(o.text) === nt);
        if (hit && !matchedHeads.includes(hit.head)) matchedHeads.push(hit.head);
      }
      if (matchedHeads.length === entry.answerTexts.length) {
        return matchedHeads.sort().join(",");
      }
    }
    return entry.rightAnswer;
  };

  if (q.id && bank.byId[q.id]) {
    const mapped = mapEntryToCurrentOptions(bank.byId[q.id]);
    if (mapped) return mapped;
  }
  const nk = normText(q.subjectName || "");
  if (nk && bank.byStem[nk]) {
    const mapped = mapEntryToCurrentOptions(bank.byStem[nk]);
    if (mapped) return mapped;
  }
  return null;
}

function subjectTypeLabel(st) {
  const map = {
    1: "单选题",
    2: "多选题",
    3: "判断题",
    7: "填空题",
    8: "简答题",
    10: "不定项选择题",
  };
  return map[Number(st)] || "单选题";
}

function normalizeAnswerForType(rawAns, q, optsCfg = {}) {
  const { allowPlaceholder = false } = optsCfg;
  const st = Number(q.subjectType || 1);
  const opts = (q.subjectOptions || []).map((o) => ({
    head: String(o.optionHead || "").trim().toUpperCase(),
    text: stripHtml(o.optionContent || ""),
  }));
  const text = String(rawAns || "").trim();

  if (st === 1 || st === 3) {
    // Check explicit option head
    const validHeads = opts.map((o) => o.head).filter(Boolean);
    if (st === 3 && opts.length >= 2) {
      const lower = text.toLowerCase();
      if (/^(正确|对|是|true|t|√|yes|1)$/i.test(lower)) {
        const hit = opts.find((o) => /正确|对|true|是/i.test(o.text)) || opts[0];
        return hit.head;
      }
      if (/^(错误|错|否|false|f|×|no|0)$/i.test(lower)) {
        const hit = opts.find((o) => /错误|错|false|否/i.test(o.text)) || opts[1];
        return hit.head;
      }
    }
    const upper = text.toUpperCase();
    if (validHeads.includes(upper)) return upper;
    const m = upper.match(/\b([A-H])\b/) || upper.match(/^([A-H])[\.\s、:：]/);
    if (m && (!validHeads.length || validHeads.includes(m[1]))) return m[1];
    // Try matching option content
    const nt = normText(text);
    const byContent = opts.find((o) => nt && normText(o.text) === nt);
    if (byContent) return byContent.head;
    return allowPlaceholder ? (validHeads[0] || "A") : "";
  }

  if (st === 2 || st === 10) {
    const validHeads = new Set(opts.map((o) => o.head).filter(Boolean));
    const letters = [...new Set((text.toUpperCase().match(/[A-H]/g) || []).filter((c) => !validHeads.size || validHeads.has(c)))];
    if (letters.length) return letters.sort().join(",");
    return allowPlaceholder ? (opts[0]?.head || "A") : "";
  }

  return text || (allowPlaceholder ? "1" : "");
}

async function askLocalAIBatch(questions, forceMode = "", timeoutMs = 190000) {
  const items = questions.map((q, i) => ({
    key: String(i + 1),
    question: stripHtml(q.subjectName || ""),
    qtype: subjectTypeLabel(Number(q.subjectType || 1)),
    options: (q.subjectOptions || []).map(
      (o) => `${String(o.optionHead || "").trim()}. ${stripHtml(o.optionContent || "")}`
    ),
  }));
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeoutMs);
  try {
    const resp = await fetch(AI_BATCH_ENDPOINT, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      signal: ac.signal,
      body: JSON.stringify({ items, force_mode: forceMode }),
    });
    const data = await resp.json();
    if (data && data.ok && data.answers && typeof data.answers === "object") {
      return { ok: true, answers: data.answers, source: data.source || "ai" };
    }
    return { ok: false, answers: {}, reason: data?.reason || "批量 AI 未返回有效答案" };
  } catch (err) {
    const msg = err && err.name === "AbortError" ? `批量 AI 请求超时(${Math.round(timeoutMs / 1000)}s)` : String(err);
    return { ok: false, answers: {}, reason: msg };
  } finally {
    clearTimeout(timer);
  }
}

async function askLocalAI(q, forceMode = "", timeoutMs = 40000) {
  const st = Number(q.subjectType || 1);
  const options = (q.subjectOptions || []).map(
    (o) => `${String(o.optionHead || "").trim()}. ${stripHtml(o.optionContent || "")}`
  );
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeoutMs);
  try {
    const resp = await fetch(AI_ENDPOINT, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      signal: ac.signal,
      body: JSON.stringify({
        question: stripHtml(q.subjectName || ""),
        qtype: subjectTypeLabel(st),
        options,
        latex_hints: "",
        force_mode: forceMode,
      }),
    });
    const data = await resp.json();
    if (data && data.ok && data.answer) {
      return { ok: true, answer: String(data.answer).trim(), source: data.source || "ai" };
    }
    return { ok: false, answer: "", reason: data?.reason || "AI 未返回有效答案" };
  } catch (err) {
    const msg = err && err.name === "AbortError" ? `AI 请求超时(${Math.round(timeoutMs / 1000)}s)` : String(err);
    return { ok: false, answer: "", reason: msg };
  } finally {
    clearTimeout(timer);
  }
}

function collectChapterLeaves(nodes, list = []) {
  for (const n of nodes || []) {
    if (Array.isArray(n.children) && n.children.length > 0) {
      collectChapterLeaves(n.children, list);
    } else if (n && n.id) {
      list.push(n);
    }
  }
  return list;
}

function findChapterNode(nodes, id) {
  for (const n of nodes || []) {
    if (n.id === id) return n;
    if (Array.isArray(n.children) && n.children.length) {
      const f = findChapterNode(n.children, id);
      if (f) return f;
    }
  }
  return null;
}

async function verifyChapterComplete(page, courseId, chapterId, isVideo) {
  if (isVideo) {
    const prog = await zjoocGet(page, "/jxxt/api/course/courseStudent/videoProgress", {
      chapterId,
      courseId,
    });
    if (Number(prog?.data?.percent || 0) >= 99) return true;
  }
  const tree = await zjoocGet(page, "/jxxt/api/course/courseStudent/v2/getStudentCourseChapters", {
    pageNo: 1,
    courseId,
    urlNeed: 0,
  });
  const node = findChapterNode(tree?.data || [], chapterId);
  return Number(node?.learnStatus) === 2;
}

async function completeChapter3Tier(page, courseId, leaf) {
  const chapterId = leaf.id;
  const rType = Number(leaf.resourceType || 1);
  const name = leaf.name || chapterId;

  // Non-video (audio / PDF / text / file)
  if (rType !== 1) {
    await zjoocGet(page, "/jxxt/api/course/courseStudentScore/toLearnVideo", {
      courseId,
      chapterId,
      resourceType: rType,
    });
    const fin = await zjoocGet(page, "/learningmonitor/api/learning/monitor/finishTextChapter", {
      courseId,
      chapterId,
    });
    if (fin?.success || (await verifyChapterComplete(page, courseId, chapterId, false))) {
      await emitLine(`[OK] [非视频直标绿] ${name}`);
      return true;
    }
    await emitLine(`[WARN] 非视频章节未能直接标绿: ${name}`);
    return false;
  }

  // Video Tier 1: Direct skip -> 标绿
  const toLearn = await zjoocGet(page, "/jxxt/api/course/courseStudentScore/toLearnVideo", {
    courseId,
    chapterId,
    resourceType: 1,
  });
  const duration = Math.max(
    10,
    Math.ceil(Number(leaf.vedioTimeLength) || Number(toLearn?.data?.vedioTimeLength) || 300)
  );
  const vpDirect = await zjoocGet(page, "/learningmonitor/api/learning/monitor/videoPlaying", {
    chapterId,
    courseId,
    playTime: duration,
    percent: 100,
  });
  if (vpDirect?.success && (await verifyChapterComplete(page, courseId, chapterId, true))) {
    await emitLine(`[OK] [1级-直接跳过标绿] ${name} (${duration}s -> 100%)`);
    return true;
  }

  // Video Tier 2: No-video 16x progress bar heartbeat simulation (like chaoxing protocol)
  await emitLine(`[INFO] [2级-免播放${VIDEO_SPEED}x进度心跳] ${name} (直跳未生效，切换模拟心跳)...`);
  const progBefore = await zjoocGet(page, "/jxxt/api/course/courseStudent/videoProgress", {
    chapterId,
    courseId,
  });
  let curTime = Math.max(0, Math.floor(Number(progBefore?.data?.playTime || 0)));
  const stepSec = 20;
  const tickMs = Math.max(700, Math.round((stepSec / VIDEO_SPEED) * 1000));
  while (curTime < duration) {
    if (await shouldStop()) return false;
    curTime = Math.min(duration, curTime + stepSec);
    const pct = curTime >= duration ? 100 : Math.min(99, Math.round((curTime / duration) * 100));
    await zjoocGet(page, "/learningmonitor/api/learning/monitor/videoPlaying", {
      chapterId,
      courseId,
      playTime: curTime,
      percent: pct,
    });
    if (curTime < duration) await sleep(tickMs);
  }
  if (await verifyChapterComplete(page, courseId, chapterId, true)) {
    await emitLine(`[OK] [2级-免播${VIDEO_SPEED}x心跳完成] ${name}`);
    return true;
  }

  // Video Tier 3: Real 16x muted low-quality playback fallback
  await emitLine(`[INFO] [3级-${VIDEO_SPEED}x低画质实播兜底] ${name}...`);
  await page.goto(
    `https://www.zjooc.cn/ucenter/student/course/study/${courseId}/plan/detail/${chapterId}`,
    { timeout: 35000 }
  );
  await sleep(2500);

  const deadline = Date.now() + Math.max(45000, Math.ceil((duration / VIDEO_SPEED) * 1000) + 25000);
  while (Date.now() < deadline) {
    if (await shouldStop()) return false;
    const state = await page.evaluate((spd) => {
      // Try switching to lowest quality if quality menu exists
      const qBtns = [...document.querySelectorAll("button, li, span, a")];
      const lowQ = qBtns.find((el) => /^(流畅|标清|360P|240P|低画质)$/i.test((el.innerText || "").trim()));
      if (lowQ && !lowQ.dataset._zjoocLowQClicked) {
        lowQ.dataset._zjoocLowQClicked = "1";
        try { lowQ.click(); } catch {}
      }
      const v = document.querySelector("video");
      if (!v) return { hasVideo: false };
      v.muted = true;
      try { v.playbackRate = spd; } catch { try { v.playbackRate = 4; } catch {} }
      if (v.paused && !v.ended) {
        v.play().catch(() => {});
      }
      return {
        hasVideo: true,
        ended: v.ended,
        currentTime: v.currentTime,
        duration: v.duration || 0,
        playbackRate: v.playbackRate,
      };
    }, VIDEO_SPEED);

    if (state.hasVideo && state.duration > 0) {
      const pct = state.ended ? 100 : Math.min(100, Math.round((state.currentTime / state.duration) * 100));
      if (pct >= 98 || state.ended) {
        await zjoocGet(page, "/learningmonitor/api/learning/monitor/videoPlaying", {
          chapterId,
          courseId,
          playTime: Math.ceil(state.duration),
          percent: 100,
        });
        break;
      }
    }
    await sleep(2000);
  }
  const done3 = await verifyChapterComplete(page, courseId, chapterId, true);
  await emitLine(done3 ? `[OK] [3级-实播兜底完成] ${name}` : `[WARN] [3级-未确认完成] ${name}`);
  return done3;
}

function buildPaperPayload(paperInfo, batchKey, answerMap, opts = {}) {
  const { allowPlaceholder = true } = opts;
  const list = [];
  for (const q of paperInfo.paperSubjectList || []) {
    const st = Number(q.subjectType || 1);
    if (st === 5 || st === 6 || st === 9 || st === 11) {
      for (const ch of q.childrenList || []) {
        const cst = Number(ch.subjectType || 1);
        if (!allowPlaceholder && !answerMap.has(ch.id)) continue;
        const ans = answerMap.get(ch.id);
        if (cst === 7) {
          list.push({ id: ch.id, subjectType: cst, blankList: Array.isArray(ans) ? ans : [String(ans || "1")] });
        } else {
          list.push({ id: ch.id, subjectType: cst, answer: String(ans || "A") });
        }
      }
    } else if (st === 7) {
      if (!allowPlaceholder && !answerMap.has(q.id)) continue;
      const ans = answerMap.get(q.id);
      const blankCount = Math.max(1, (q.blankList || []).length);
      const arr = Array.isArray(ans) ? ans : String(ans || "1").split(/[;；|\n]+/).map((s) => s.trim());
      while (arr.length < blankCount) arr.push(arr[0] || "1");
      list.push({ id: q.id, subjectType: st, blankList: arr.slice(0, blankCount) });
    } else if (st === 8) {
      if (!allowPlaceholder && !answerMap.has(q.id)) continue;
      list.push({
        id: q.id,
        subjectType: st,
        answer: String(answerMap.get(q.id) || "略"),
        stuFileKind: q.stuFileKind || null,
        stuFileName: q.stuFileName || null,
        stuFileUrl: q.stuFileUrl || null,
      });
    } else {
      if (!allowPlaceholder && !answerMap.has(q.id)) continue;
      list.push({
        id: q.id,
        subjectType: st,
        answer: String(answerMap.get(q.id) || "A"),
      });
    }
  }
  return {
    batchKey,
    id: paperInfo.id,
    stuId: paperInfo.stuId,
    clazzId: paperInfo.classId,
    scoreId: paperInfo.scoreId,
    paperSubjectList: list,
  };
}

function flattenPaperQuestions(paperInfo) {
  const flat = [];
  for (const q of paperInfo.paperSubjectList || []) {
    const st = Number(q.subjectType || 1);
    if ((st === 5 || st === 6 || st === 9 || st === 11) && Array.isArray(q.childrenList) && q.childrenList.length) {
      for (const ch of q.childrenList) {
        flat.push({
          ...ch,
          subjectName: `${stripHtml(q.subjectName || "")}\n[子题] ${stripHtml(ch.subjectName || "")}`,
        });
      }
    } else {
      flat.push(q);
    }
  }
  return flat;
}

async function solveQuestionsWithBankAndAI(questions, bank, opts = {}) {
  const { allowBank = true, forceAiMode = "", timeoutMs = 105000, label = "作业" } = opts;
  const answerMap = new Map();
  let bankHits = 0;
  let aiHits = 0;
  let aiFailedCount = 0;
  const failedQuestionIds = [];
  const needAi = [];

  for (let i = 0; i < questions.length; i++) {
    if (await shouldStop()) return null;
    const q = questions[i];
    const st = Number(q.subjectType || 1);
    if (allowBank) {
      const bankAns = lookupBankAnswer(bank, q);
      if (bankAns) {
        const norm =
          st === 7
            ? String(bankAns).split(",").map((s) => s.trim()).filter(Boolean)
            : normalizeAnswerForType(bankAns, q);
        if ((st === 7 && norm.length > 0) || (st !== 7 && String(norm || "").trim())) {
          answerMap.set(q.id, norm);
          bankHits++;
          continue;
        }
      }
    }
    needAi.push({ idx: i, q });
  }

  // Batch solve up to 20 questions per single AI/Web-Gemini request (much faster & higher accuracy!)
  const CHUNK_SIZE = 20;
  const missingAfterBatch = [];
  for (let start = 0; start < needAi.length; start += CHUNK_SIZE) {
    if (await shouldStop()) return null;
    const slice = needAi.slice(start, start + CHUNK_SIZE);
    await report(
      bankHits + start,
      questions.length,
      `${label} 整批AI作答 (${slice.length}题)...`
    );
    await emitLine(
      `[AI] [${label}] 正在整批发送 ${slice.length} 题给 AI (${forceAiMode || "按配置模式"})...`
    );
    const batchRes = await askLocalAIBatch(
      slice.map((x) => x.q),
      forceAiMode,
      Math.max(190000, timeoutMs + 70000)
    );
    if (batchRes.ok && batchRes.answers) {
      let got = 0;
      for (let j = 0; j < slice.length; j++) {
        const raw = batchRes.answers[String(j + 1)];
        const q = slice[j].q;
        const st = Number(q.subjectType || 1);
        if (raw && String(raw).trim()) {
          const norm =
            st === 7
              ? String(raw).split(/\|\||[;；|\n]+/).map((s) => s.trim()).filter(Boolean)
              : normalizeAnswerForType(raw, q);
          if ((st === 7 && norm.length > 0) || (st !== 7 && String(norm || "").trim())) {
            answerMap.set(q.id, norm);
            aiHits++;
            got++;
          } else {
            missingAfterBatch.push(slice[j]);
          }
        } else {
          missingAfterBatch.push(slice[j]);
        }
      }
      await emitLine(`[AI] [${label}] 批量作答完成 (${batchRes.source})：命中 ${got}/${slice.length} 题`);
    } else {
      await emitLine(`[WARN] [${label}] 批量作答失败(${batchRes.reason})，回退逐题作答...`);
      missingAfterBatch.push(...slice);
    }
  }

  // Single-question fallback only for any questions missed by batch
  for (let k = 0; k < missingAfterBatch.length; k++) {
    if (await shouldStop()) return null;
    const { idx, q } = missingAfterBatch[k];
    const st = Number(q.subjectType || 1);
    await report(bankHits + aiHits, questions.length, `${label} 补答第 ${idx + 1}/${questions.length} 题`);
    await emitLine(`[AI] [${label} ${idx + 1}/${questions.length}] 正在补答...`);
    const aiRes = await askLocalAI(q, forceAiMode, timeoutMs);
    if (aiRes.ok && aiRes.answer) {
      const norm =
        st === 7
          ? String(aiRes.answer).split(/\|\||[;；|\n]+/).map((s) => s.trim()).filter(Boolean)
          : normalizeAnswerForType(aiRes.answer, q);
      if ((st === 7 && norm.length > 0) || (st !== 7 && String(norm || "").trim())) {
        answerMap.set(q.id, norm);
        aiHits++;
        await emitLine(`[AI] [${label} ${idx + 1}/${questions.length}] (${aiRes.source}) -> ${Array.isArray(norm) ? norm.join(",") : norm}`);
      } else {
        aiFailedCount++;
        failedQuestionIds.push(q.id);
        await emitLine(`[WARN] [${label} ${idx + 1}/${questions.length}] AI 返回空答案，已标记为未作答（不填入占位答案）`);
      }
    } else {
      aiFailedCount++;
      failedQuestionIds.push(q.id);
      await emitLine(`[WARN] [${label} ${idx + 1}/${questions.length}] AI 作答失败(${aiRes.reason || "未知原因"})，已标记为未作答（不填入占位答案）`);
    }
  }

  await emitLine(
    `[INFO] ${label}作答统计：题库命中 ${bankHits} 题，AI 解答 ${aiHits} 题${aiFailedCount > 0 ? `，未作答/AI失败 ${aiFailedCount} 题` : ""}（共 ${questions.length} 题）`
  );
  return { answerMap, bankHits, aiHits, aiFailedCount, failedQuestionIds };
}

async function runPaperPhase(page, courseId, batchKey, paperType, bank, phaseName) {
  const isExam = paperType === 0;
  const res = await zjoocGet(page, "/tkksxt/api/admin/paper/v2/student/page", {
    pageNo: 1,
    courseId,
    paperType,
    pageSize: 80,
    keyword: "",
    processStatus: "",
    batchKey,
  });
  if (!res?.success || !Array.isArray(res.data)) {
    await emitLine(`[WARN] 获取${phaseName}列表失败: ${res?.message || "未知错误"}`);
    return;
  }
  const allPapers = res.data;
  await emitLine(`[INFO] 读取到 ${allPapers.length} 份${phaseName}`);

  // Harvest answers from already-submitted/graded homeworks into local bank
  if (!isExam) {
    let harvested = 0;
    for (const p of allPapers) {
      if (p.processStatus === 1 || p.processStatus === 2) {
        const sd = await zjoocPostBody(page, "/tkksxt/api/student/score/v2/scoreDetail", {
          batchKey,
          paperId: p.paperId,
          courseId,
        });
        if (sd?.success && Array.isArray(sd.data?.paperSubjectList)) {
          for (const q of sd.data.paperSubjectList) harvested += recordBankQuestion(bank, q);
        }
      }
    }
    if (harvested > 0) {
      await saveBank(bank);
      await emitLine(`[INFO] 从已完成作业中归档 ${harvested} 道官方标准答案到本地题库`);
    }
  }

  const now = Date.now();
  const pending = allPapers.filter((p) => {
    const canDo = p.processStatus === 0 || p.processStatus === 3;
    const expired = p.endTime ? now > Date.parse(p.endTime) : false;
    return canDo && !expired;
  });
  await emitLine(`[INFO] 待完成${phaseName}：${pending.length} 份`);
  if (!pending.length) return;

  let bankProbeFailed = false;

  for (let idx = 0; idx < pending.length; idx++) {
    if (await shouldStop()) return;
    const p = pending[idx];
    await report(idx, pending.length, `${phaseName} (${idx + 1}/${pending.length}): ${p.paperName}`);
    await emitLine(`[INFO] 开始处理${phaseName} [${idx + 1}/${pending.length}]：${p.paperName}`);

    const infoRes = await zjoocGet(page, "/tkksxt/api/admin/paper/v2/getPaperInfo", {
      paperId: p.paperId,
      courseId,
      classId: p.classId,
      batchKey,
    });
    if (!infoRes?.success || !infoRes.data?.paperSubjectList?.length) {
      await emitLine(`[WARN] 跳过 ${p.paperName}：无法读取试卷详情 (${infoRes?.message || ""})`);
      continue;
    }

    const paperInfo = infoRes.data;
    const allowCount = Number(paperInfo.allowCount || 1);
    const questions = flattenPaperQuestions(paperInfo);
    await emitLine(`[INFO] 试卷「${paperInfo.paperName}」共 ${questions.length} 题，允许作答次数 allowCount=${allowCount}`);

    // Strategy 1: Homework with allowCount >= 2 (like ICVE fast blind pass -> harvest official answers -> redo for 100%)
    if (FAST_PROBE_RETAKE && !isExam && allowCount >= 2 && AUTO_SUBMIT && !bankProbeFailed) {
      await emitLine(`[INFO] 检测到作业允许多次作答 (allowCount=${allowCount})，启动“极速首交拿题库 -> 重做满分”流程...`);
      const blindMap = new Map();
      for (const q of questions) {
        blindMap.set(q.id, Number(q.subjectType) === 7 ? ["1"] : normalizeAnswerForType("A", q, { allowPlaceholder: true }));
      }
      const blindPayload = buildPaperPayload(paperInfo, batchKey, blindMap);
      const blindSub = await zjoocPostBody(page, "/tkksxt/api/student/score/v2/sendSubmitAnswer", blindPayload);
      if (!blindSub?.success) {
        await emitLine(`[WARN] 首交探库失败: ${blindSub?.message || "未知错误"}，回退 AI 作答`);
        bankProbeFailed = true;
      } else {
        await sleep(2200);
        const sd = await zjoocPostBody(page, "/tkksxt/api/student/score/v2/scoreDetail", {
          batchKey,
          paperId: p.paperId,
          courseId,
        });
        let gotRight = 0;
        if (sd?.success && Array.isArray(sd.data?.paperSubjectList)) {
          for (const q of sd.data.paperSubjectList) {
            if (q.rightAnswer) gotRight++;
            recordBankQuestion(bank, q);
          }
          await saveBank(bank);
        }
        if (gotRight > 0) {
          await emitLine(`[OK] 探库成功！已拿到 ${gotRight}/${questions.length} 道官方标准答案，准备重做冲满分...`);
          // Re-open paper for redo pass
          const redoInfo = await zjoocGet(page, "/tkksxt/api/admin/paper/v2/getPaperInfo", {
            paperId: p.paperId,
            courseId,
            classId: p.classId,
            batchKey,
          });
          if (redoInfo?.success && redoInfo.data?.paperSubjectList?.length) {
            const redoQuestions = flattenPaperQuestions(redoInfo.data);
            const redoResult = await solveQuestionsWithBankAndAI(redoQuestions, bank, {
              allowBank: true,
              forceAiMode: "",
              timeoutMs: 105000,
              label: `${p.paperName}(重做)`,
            });
            if (!redoResult) return;
            const { answerMap: redoMap, aiFailedCount: redoFailedCount } = redoResult;
            if (redoFailedCount > 0) {
              await emitLine(
                `[安全拦截] 重做「${p.paperName}」仍有 ${redoFailedCount}/${redoQuestions.length} 题未能获取答案（未命中题库且 AI 作答失败），已阻止自动交卷以避免消耗作答次数！请检查/配置 AI 后重试。`
              );
              if (redoMap.size > 0) {
                const draftPayload = buildPaperPayload(redoInfo.data, batchKey, redoMap, { allowPlaceholder: false });
                if (draftPayload.paperSubjectList.length > 0) {
                  const saveRes = await zjoocPostBody(page, "/tkksxt/api/student/score/v2/saveStudentAnswer", draftPayload);
                  await emitLine(
                    saveRes?.success
                      ? `[安全拦截] 已保存 ${draftPayload.paperSubjectList.length} 道已答题目为草稿（未交卷）：${p.paperName}`
                      : `[WARN] 草稿保存失败：${p.paperName} (${saveRes?.message || ""})`
                  );
                }
              }
              continue;
            }
            const redoPayload = buildPaperPayload(redoInfo.data, batchKey, redoMap);
            const redoSub = await zjoocPostBody(page, "/tkksxt/api/student/score/v2/sendSubmitAnswer", redoPayload);
            await sleep(2000);
            const finalSd = await zjoocPostBody(page, "/tkksxt/api/student/score/v2/scoreDetail", {
              batchKey,
              paperId: p.paperId,
              courseId,
            });
            await emitLine(
              `[OK] 重做交卷完成：${p.paperName} -> ${redoSub?.success ? "成功" : "异常"}，最终得分: ${finalSd?.data?.stuScore ?? "?"}/${paperInfo.totalScore}`
            );
            continue;
          } else {
            await emitLine(`[WARN] 重做打开失败(${redoInfo?.message || ""})，答案已保存至本地题库`);
            continue;
          }
        } else {
          await emitLine(`[WARN] 首交后未在 scoreDetail 中找到 rightAnswer，触发探库熔断，后续转 AI 作答`);
          bankProbeFailed = true;
          continue;
        }
      }
    } else if (!FAST_PROBE_RETAKE && !isExam && allowCount >= 2 && AUTO_SUBMIT) {
      await emitLine(`[INFO] 已关闭「快速盲交探库」，直接走本地题库 + AI 常规作答...`);
    }

    // Strategy 2: Solve via local cache + configured AI API
    const solveResult = await solveQuestionsWithBankAndAI(questions, bank, {
      allowBank: !isExam,
      forceAiMode: "",
      timeoutMs: 105000,
      label: isExam ? `考试:${p.paperName}` : `作业:${p.paperName}`,
    });
    if (!solveResult) return;
    const { answerMap, aiFailedCount } = solveResult;

    if (aiFailedCount > 0) {
      await emitLine(
        `[安全拦截] ${phaseName}「${p.paperName}」有 ${aiFailedCount}/${questions.length} 题 AI 作答失败，已阻止自动交卷（严禁无 AI 时盲交消耗作答次数）！请检查/配置 AI 后重试。`
      );
      if (answerMap.size > 0) {
        const draftPayload = buildPaperPayload(paperInfo, batchKey, answerMap, { allowPlaceholder: false });
        if (draftPayload.paperSubjectList.length > 0) {
          const saveRes = await zjoocPostBody(page, "/tkksxt/api/student/score/v2/saveStudentAnswer", draftPayload);
          await emitLine(
            saveRes?.success
              ? `[安全拦截] 已保存 ${draftPayload.paperSubjectList.length} 道已答题目为草稿（未交卷）：${p.paperName}`
              : `[WARN] 草稿保存失败：${p.paperName} (${saveRes?.message || ""})`
          );
        }
      } else {
        await emitLine(`[安全拦截] 本卷无有效作答，已跳过草稿保存与交卷：${p.paperName}`);
      }
      continue;
    }

    const payload = buildPaperPayload(paperInfo, batchKey, answerMap);
    if (AUTO_SUBMIT) {
      const subRes = await zjoocPostBody(page, "/tkksxt/api/student/score/v2/sendSubmitAnswer", payload);
      if (subRes?.success) {
        await sleep(2200);
        const sd = await zjoocPostBody(page, "/tkksxt/api/student/score/v2/scoreDetail", {
          batchKey,
          paperId: p.paperId,
          courseId,
        });
        if (!isExam && sd?.success && Array.isArray(sd.data?.paperSubjectList)) {
          for (const q of sd.data.paperSubjectList) recordBankQuestion(bank, q);
          await saveBank(bank);
        }
        await emitLine(
          `[OK] ${phaseName}已提交：${p.paperName}，得分：${sd?.data?.stuScore ?? "待批阅"}/${paperInfo.totalScore}`
        );
      } else {
        await emitLine(`[ERROR] ${phaseName}提交失败：${p.paperName} (${subRes?.message || ""})`);
      }
    } else {
      const saveRes = await zjoocPostBody(page, "/tkksxt/api/student/score/v2/saveStudentAnswer", payload);
      await emitLine(
        saveRes?.success
          ? `[OK] [草稿模式] 已保存答案未交卷：${p.paperName}`
          : `[WARN] 草稿保存失败：${p.paperName} (${saveRes?.message || ""})`
      );
    }
  }
  await report(pending.length, pending.length, `${phaseName}阶段完成`);
}

try {
  const task = await getSpace();
  const pages = await task.pages();
  let page = null;
  for (const pg of pages) {
    const u = await pg.url().catch(() => "");
    if (/zjooc\.cn/i.test(u)) {
      page = pg;
      break;
    }
  }
  if (!page) {
    page = pages.find((x) => x.label === "p1") ?? (await task.newPage());
  }
  const curUrl = await page.url().catch(() => "");
  if (!/zjooc\.cn\/ucenter/i.test(curUrl)) {
    await page.goto(job.courseUrl || "https://www.zjooc.cn/ucenter/student/course/build/list", {
      timeout: 35000,
    });
    await sleep(2200);
  }

  // 1. Resolve target course
  await report(2, 100, "读取在浙学课程列表...");
  const coursesRes = await zjoocGet(page, "/jxxt/api/course/courseStudent/student/course", {
    pageNo: 1,
    pageSize: 50,
    coursePublished: "",
    courseName: "",
    publishStatus: "",
    batchKey: "",
  });
  if (!coursesRes?.success || !Array.isArray(coursesRes.data) || !coursesRes.data.length) {
    await emitLine("[ERROR] 未检测到在浙学登录态或课程列表为空，请先在统一浏览器登录在浙学");
    process.exit(1);
  }

  let target = null;
  if (job.selectedCourseId) {
    target = coursesRes.data.find((c) => String(c.id) === String(job.selectedCourseId));
  }
  if (!target && job.selectedCourseName) {
    target = coursesRes.data.find((c) => String(c.name || "").includes(job.selectedCourseName));
  }
  if (!target && coursesRes.data.length === 1) {
    target = coursesRes.data[0];
  }
  if (!target) {
    await emitLine("[ERROR] 请先在界面中读取并选择要运行的在浙学课程");
    process.exit(1);
  }

  const courseId = String(target.id);
  const batchKey = String(job.selectedBatchId || target.batchId || "20261");
  await emitLine(`[INFO] 目标课程：${target.name} (courseId=${courseId}, batchKey=${batchKey})`);

  // Ensure we are inside course study page so jQuery / route context are present
  const studyUrl = `https://www.zjooc.cn/ucenter/student/course/study/${courseId}/plan`;
  if (!(await page.url().catch(() => "")).includes(courseId)) {
    await page.goto(studyUrl, { timeout: 35000 });
    await sleep(2200);
  }

  // 2. Chapter Content Phase (3-tier)
  if (DO_CHAPTERS && !(await shouldStop())) {
    await report(5, 100, "拉取章节内容目录...");
    const chRes = await zjoocGet(page, "/jxxt/api/course/courseStudent/v2/getStudentCourseChapters", {
      pageNo: 1,
      courseId,
      urlNeed: 0,
    });
    if (!chRes?.success || !Array.isArray(chRes.data)) {
      await emitLine(`[WARN] 获取章节目录失败: ${chRes?.message || ""}`);
    } else {
      const leaves = collectChapterLeaves(chRes.data);
      const todo = SKIP_COMPLETED ? leaves.filter((x) => Number(x.learnStatus) !== 2) : leaves;
      await emitLine(`[INFO] 章节内容共 ${leaves.length} 节，未标绿 ${todo.length} 节`);
      let okCount = 0;
      for (let i = 0; i < todo.length; i++) {
        if (await shouldStop()) break;
        await report(i, Math.max(1, todo.length), `章节刷课 (${i + 1}/${todo.length}): ${todo[i].name}`);
        const ok = await completeChapter3Tier(page, courseId, todo[i]);
        if (ok) okCount++;
        await sleep(350);
      }
      await emitLine(`[OK] 章节内容处理完成：本次成功标绿 ${okCount}/${todo.length} 节`);
      await report(todo.length || 1, todo.length || 1, "章节内容完成");
    }
  }

  const bank = await loadBank();

  // 3. Homework Phase
  if (DO_HOMEWORK && !(await shouldStop())) {
    await runPaperPhase(page, courseId, batchKey, 2, bank, "作业");
  }

  // 4. Exam Phase (strictly AI-only)
  if (DO_EXAM && !(await shouldStop())) {
    await emitLine("[INFO] 进入考试阶段（严格由 AI 单次认真作答，绝不盲交）...");
    await runPaperPhase(page, courseId, batchKey, 0, bank, "考试");
  }

  if (await shouldStop()) {
    await emitLine("[INFO] 收到停止信号，在浙学任务已安全退出");
  } else {
    await report(100, 100, "在浙学全部勾选任务完成");
    await emitLine("[OK] 在浙学全部完成！100%");
  }
} catch (err) {
  await emitLine("[ERROR] 在浙学运行异常: " + String(err && err.stack ? err.stack : err));
  process.exit(1);
}
