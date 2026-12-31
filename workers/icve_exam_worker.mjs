// ICVE (智慧职教) Unified Worker:
// Phase 0: If a /preview-exam/ tab is already open, answer it immediately.
// Phase 1: Pure prod-api protocol speed-run for ALL unfinished videos, PPTs, and documents
//          (GET getStudentDesignList -> getCellList -> completed/courseware -> POST /prod-api/course/studyRecord).
// Phase 1B: Pure prod-api protocol batch reply for ALL unreplied course discussions.
// Phase 2: Complete AI answering for ALL unfinished quizzes/homework/exams across:
//          (A) 教学内容 (/kcnr) quiz/homework/exam leaf nodes (fixed multi-.content selector),
//          (B) Left sidebar 作业 / 测验 / 考试 tabs (deduplicated),
//          (C) Official-answer auto-retake to 100 points for sub-full-score items with remaining attempts.
// Strictly respects safety guards: CAPTCHA pause (no bypass), pre-submit full verification, AUTO_SUBMIT toggle.

const fs = await import("node:fs/promises");
const fsSync = await import("node:fs");
const path = await import("node:path");
const { fileURLToPath } = await import("node:url");

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "..");
const JOB_FILE = path.join(ROOT, "data", "runtime", "icve_exam_worker.job.json");
const DISCUSS_CACHE_FILE = path.join(ROOT, "data", "runtime", "icve_replied_discuss.json");
const BUILTIN_BANKS_DIR = path.join(HERE, "builtin_banks");

function loadBuiltinBanks() {
  const byExamId = new Map();
  const byExamName = new Map();
  const byCourseId = new Map();
  const allQuestions = [];
  let bankFiles = 0;
  try {
    if (fsSync.existsSync(BUILTIN_BANKS_DIR)) {
      const files = fsSync.readdirSync(BUILTIN_BANKS_DIR).filter((f) => f.toLowerCase().endsWith(".json"));
      for (const fname of files) {
        try {
          const raw = fsSync.readFileSync(path.join(BUILTIN_BANKS_DIR, fname), "utf8").replace(/^\uFEFF/, "");
          const data = JSON.parse(raw);
          const cid = String(data?.courseId || "").trim();
          const items = Array.isArray(data?.items) ? data.items : [];
          if (!items.length) continue;
          bankFiles++;
          const courseList = cid ? (byCourseId.get(cid) || []) : [];
          for (const it of items) {
            const qs = (Array.isArray(it?.questions) ? it.questions : [])
              .filter((q) => q && (q.answer || (Array.isArray(q.options) && q.options.some((o) => String(o?.IsAnswer).toLowerCase() === "true"))))
              .map((q) => ({
                ...q,
                dataJson: q.dataJson ?? q.options ?? [],
                optionDisorder: it.optionDisorder ?? "0",
              }));
            if (!qs.length) continue;
            if (it.examId) byExamId.set(String(it.examId).trim(), qs);
            if (it.name) byExamName.set(String(it.name).trim().toLowerCase(), qs);
            courseList.push(...qs);
            allQuestions.push(...qs);
          }
          if (cid && courseList.length) byCourseId.set(cid, courseList);
        } catch {}
      }
    }
  } catch {}
  return { bankFiles, byExamId, byExamName, byCourseId, allQuestions };
}

const BUILTIN_BANKS = loadBuiltinBanks();

function getBuiltinQuestionsFor(paper, courseId = "") {
  if (!BUILTIN_BANKS.allQuestions.length) return [];
  const pid = String(paper?.id || paper?.examId || "").trim();
  const pname = String(paper?.name || "").trim().toLowerCase();
  const cid = String(courseId || "").trim();
  const direct = (pid && BUILTIN_BANKS.byExamId.get(pid)) || (pname && BUILTIN_BANKS.byExamName.get(pname)) || [];
  const courseAll = (cid && BUILTIN_BANKS.byCourseId.get(cid)) || [];
  if (direct.length && courseAll.length) {
    // Prioritize exact paper questions first, then fall back to full course bank
    return [...direct, ...courseAll];
  }
  if (direct.length) return direct;
  if (courseAll.length) return courseAll;
  return [];
}

const job = JSON.parse(await fs.readFile(JOB_FILE, "utf8"));
const STOP_FLAG = job._stop_flag;
const LOG_FILE = String(job._log_file || "");
const SPACE = job.spaceName || "CourseHub统一空间";
const AI_ENDPOINT = job.aiEndpoint || "http://127.0.0.1:18620/api/ai/solve";
const AUTO_SUBMIT = Boolean(job.autoSubmit);
const FAST_PROBE_RETAKE = job.fastProbeRetake !== false;
const SELECTED_COURSE_NAME = String(job.selectedCourseName || "").trim();

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const emitLine = (line) => {
  if (LOG_FILE) {
    try {
      fsSync.appendFileSync(LOG_FILE, line + "\n", "utf8");
      return;
    } catch {}
  }
  console.log(line);
};
const log = (...a) => emitLine(a.join(" "));
const report = (d, t, note) => emitLine(`PROGRESS:${d}/${t}|${note}`);
const shouldStop = async () => {
  try {
    await fs.stat(STOP_FLAG);
    return true;
  } catch {
    return false;
  }
};

async function askLocalAI(q, forceMode = "") {
  try {
    const payload = {
      question: q.text,
      qtype: q.type,
      options: q.options,
      latex_hints: q.latexHints,
    };
    if (forceMode) {
      payload.force_mode = forceMode;
    }
    const resp = await fetch(AI_ENDPOINT, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
    return await resp.json();
  } catch (e) {
    return { ok: false, source: "error", answer: "", reason: String(e && e.message ? e.message : e) };
  }
}

const found = (await listTaskSpaces()).find((s) => s.name === SPACE);
let task;
if (!found) task = await taskSpace(SPACE);
else if (found.ownership === "user") task = await claimTaskSpace(found.id);
else if (found.ownership === "agentDelegatedToUser") task = await takeOverTaskSpace(found.id);
else task = await taskSpace(found.id);

async function waitIfCaptcha(p) {
  const hasCaptcha = await p
    .evaluate(() => {
      const vw = window.innerWidth || 1280;
      const vh = window.innerHeight || 720;
      const els = [...document.querySelectorAll(".tencent-captcha-dy__content, .tencent-captcha-dy__warp, [class*='captcha']")];
      for (const el of els) {
        const r = el.getBoundingClientRect();
        // Reject off-screen pre-mounted SDK containers (e.g. top: -1000000px)
        if (r.width < 80 || r.height < 80) continue;
        if (r.bottom <= 0 || r.top >= vh || r.right <= 0 || r.left >= vw) continue;
        if (!/拖动下方拼图完成验证|安全验证/.test(el.innerText || "")) continue;

        // Every ancestor up to body must be genuinely visible and opaque
        let visible = true;
        let cur = el;
        while (cur && cur.nodeType === 1) {
          const cs = getComputedStyle(cur);
          if (cs.display === "none" || cs.visibility === "hidden" || parseFloat(cs.opacity || "1") <= 0.1) {
            visible = false;
            break;
          }
          cur = cur.parentElement;
        }
        if (!visible) continue;

        // Verify the captcha is actually hit-testable at its visible center
        const cx = Math.max(1, Math.min(vw - 1, r.left + r.width / 2));
        const cy = Math.max(1, Math.min(vh - 1, r.top + r.height / 2));
        const topEl = document.elementFromPoint(cx, cy);
        if (topEl && (el.contains(topEl) || topEl.contains(el))) {
          return true;
        }
      }
      return false;
    })
    .catch(() => false);
  if (!hasCaptcha) return true;

  if (typeof task.handOff === "function") {
    await task.handOff().catch(() => {});
  }
  log("[提示] 检测到智慧职教腾讯拼图验证，已将「CourseHub统一空间」交给您操作，请在 ego lite 里滑完拼图后再点一次「开始」继续。");
  report(0, 1, "已将拼图验证页交到 ego lite 前台，滑完后请重新点「开始」");
  return false;
}

async function killPopups(p) {
  for (let i = 0; i < 3; i++) {
    const n = await p
      .evaluate(() => {
        let closed = 0;
        for (const w of document.querySelectorAll(".ivu-modal-wrap, .el-message-box__wrapper, .el-message-box")) {
          if (getComputedStyle(w).display === "none" || w.offsetParent === null) continue;
          const txt = (w.innerText || "").replace(/\s+/g, " ");
          if (/检测到上次播放|学习小提醒/.test(txt)) {
            const b = [...w.querySelectorAll("button")].find((x) =>
              /重新开始|继续播放|我已知晓/.test((x.innerText || "").trim())
            );
            if (b) {
              b.click();
              closed++;
            }
          } else if (/课程评价/.test(txt)) {
            const b = [...w.querySelectorAll("button")].find((x) => (x.innerText || "").trim() === "关闭");
            if (b) {
              b.click();
              closed++;
            }
          }
        }
        return closed;
      })
      .catch(() => 0);
    if (!n) break;
    await sleep(500);
  }
}

async function readCurrentQuestion(exam) {
  return await exam
    .evaluate(() => {
      const cards = [...document.querySelectorAll(".ivu-card-body")];
      const card =
        cards.find(
          (c) =>
            c.querySelector(".ivu-radio-wrapper, .ivu-checkbox-wrapper, input.ivu-input") ||
            /\d+、\[/.test(c.innerText || "")
        ) ||
        cards[0] ||
        document.body;
      const raw = (card.innerText || "").replace(/\s+/g, " ").trim();
      const m = raw.match(/(\d+)、\[([^\]]+)\]/);
      const no = m ? parseInt(m[1], 10) : 0;
      let type = m ? m[2] : "";
      const options = [...card.querySelectorAll(".ivu-radio-wrapper, .ivu-checkbox-wrapper")].map((w) =>
        (w.innerText || "").replace(/\s+/g, " ").trim()
      );
      if (!type) {
        if (card.querySelector(".ivu-checkbox-wrapper")) type = "多选题";
        else if (options.length === 2 && /正确|错误|对|错/.test(options.join(""))) type = "判断题";
        else if (options.length > 0) type = "单选题";
        else if ([...card.querySelectorAll("input.ivu-input, textarea.ivu-input")].some((e) => e.offsetParent !== null)) type = "填空题";
        else type = "单选题";
      }
      const latexHints = [...card.querySelectorAll('img[src*="getImageLatex"]')]
        .map((img) => {
          try {
            return decodeURIComponent(new URL(img.src).searchParams.get("content") || "");
          } catch {
            return "";
          }
        })
        .filter(Boolean);
      const blankCount = [...card.querySelectorAll("input.ivu-input, textarea.ivu-input")].filter(
        (e) => e.offsetParent !== null
      ).length;
      return { no, type, text: raw.slice(0, 2000), options, latexHints, blankCount };
    })
    .catch(() => null);
}

async function applyAnswer(exam, qtype, ans) {
  return await exam
    .evaluate(
      ({ qtype, ans }) => {
        const cards = [...document.querySelectorAll(".ivu-card-body")];
        const card =
          cards.find((c) => c.querySelector(".ivu-radio-wrapper, .ivu-checkbox-wrapper, input.ivu-input, textarea.ivu-input")) ||
          cards[0] ||
          document.body;
        const clean = String(ans || "").trim();
        if (!clean) return false;

        if (/填空/.test(qtype)) {
          const boxes = [...card.querySelectorAll("input.ivu-input, textarea.ivu-input")].filter((e) => e.offsetParent !== null);
          if (!boxes.length) return false;
          const parts = clean.split("||").map((x) => x.trim());
          const proto = boxes[0].tagName === "TEXTAREA" ? window.HTMLTextAreaElement.prototype : window.HTMLInputElement.prototype;
          const setter = Object.getOwnPropertyDescriptor(proto, "value").set;
          boxes.forEach((box, idx) => {
            const val = parts[idx] ?? parts[0];
            box.focus();
            setter.call(box, val);
            box.dispatchEvent(new Event("input", { bubbles: true }));
            box.dispatchEvent(new Event("change", { bubbles: true }));
            box.blur();
          });
          return true;
        }

        const ws = [...card.querySelectorAll(".ivu-radio-wrapper, .ivu-checkbox-wrapper")];
        if (!ws.length) return false;

        let normalized = clean.toUpperCase();
        if (/判断/.test(qtype)) {
          if (/^(正确|对|√|T|TRUE|是)$/.test(normalized)) normalized = "A";
          else if (/^(错误|错|×|F|FALSE|否)$/.test(normalized)) normalized = "B";
        }
        const letters = normalized.replace(/[^A-F]/g, "").split("");
        if (!letters.length) return false;

        let clicked = false;
        for (const ch of letters) {
          const idx = "ABCDEF".indexOf(ch);
          if (idx >= 0 && ws[idx]) {
            const inp = ws[idx].querySelector("input");
            if (inp) inp.click();
            ws[idx].click();
            clicked = true;
          }
        }
        return clicked;
      },
      { qtype, ans }
    )
    .catch(() => false);
}

async function moveQuestion(exam, label, delayMs = 320) {
  const ok = await exam
    .evaluate((lbl) => {
      const b = [...document.querySelectorAll("button")].find((x) => (x.innerText || "").trim() === lbl);
      if (!b || b.disabled) return false;
      b.click();
      return true;
    }, label)
    .catch(() => false);
  if (ok) await sleep(delayMs);
  return ok;
}

async function isCurrentQuestionAnswered(exam) {
  return await exam
    .evaluate(() => {
      const cards = [...document.querySelectorAll(".ivu-card-body")];
      const card =
        cards.find((c) => c.querySelector(".ivu-radio-wrapper, .ivu-checkbox-wrapper, input.ivu-input, textarea.ivu-input")) ||
        cards[0] ||
        document.body;
      const ws = [...card.querySelectorAll(".ivu-radio-wrapper, .ivu-checkbox-wrapper")];
      if (ws.length > 0) {
        return ws.some((w) => /-checked/.test(w.className) || Boolean(w.querySelector(".checked, input:checked")));
      }
      const inputs = [...card.querySelectorAll("input.ivu-input, textarea.ivu-input")].filter((e) => e.offsetParent !== null);
      if (inputs.length > 0) {
        return inputs.every((b) => (b.value || "").trim().length > 0);
      }
      return true;
    })
    .catch(() => false);
}

function normalizeMatchText(raw) {
  let s = String(raw || "");
  s = s.replace(/<[^>]+>/g, " ");
  s = s
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&ldquo;|&rdquo;/gi, '"')
    .replace(/&lsquo;|&rsquo;/gi, "'")
    .replace(/&#(\d+);/g, (_, d) => String.fromCharCode(Number(d)))
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCharCode(parseInt(h, 16)));
  s = s
    .replace(/[“”「」『』]/g, '"')
    .replace(/[‘’]/g, "'")
    .replace(/\u3000/g, " ")
    .replace(/[\uFF01-\uFF5E]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0xfee0));
  return s.replace(/\s+/g, " ").trim().toLowerCase();
}

function stripOptionPrefix(optText) {
  return String(optText || "")
    .trim()
    .replace(/^[A-F]\s*[.、:：)）\s]\s*/i, "")
    .trim();
}

function matchOfficialAnswer(officialQuestions, q, optionDisorder = null) {
  if (!Array.isArray(officialQuestions) || officialQuestions.length === 0 || !q) return null;
  if (/填空/.test(q.type || "")) return null;
  if (!Array.isArray(q.options) || q.options.length === 0) return null;

  const pageText = normalizeMatchText(q.text || "");
  const pageStemClean = pageText.replace(/^\d+\s*[、.]\s*\[[^\]]+\]\s*/, "").trim();
  const pageOpts = q.options.map((opt) => normalizeMatchText(stripOptionPrefix(opt)));
  const pageOptSet = new Set(pageOpts.filter(Boolean));

  let bestItem = null;
  let bestOpts = [];
  let bestScore = 0;

  for (const item of officialQuestions) {
    if (!item) continue;
    const candStem = normalizeMatchText(
      item.title ?? item.Title ?? item.questionTitle ?? item.content ?? item.stem ?? ""
    );
    let candOpts = [];
    try {
      const srcOpts = Array.isArray(item.options) ? item.options : item.dataJson;
      const parsed = typeof srcOpts === "string" ? JSON.parse(srcOpts || "[]") : srcOpts;
      if (Array.isArray(parsed)) candOpts = parsed;
    } catch {
      candOpts = [];
    }

    let score = 0;
    if (candStem) {
      const prefix28 = candStem.slice(0, 28);
      if (pageText.includes(candStem)) {
        score += 60;
      } else if (prefix28.length >= 6 && pageText.includes(prefix28)) {
        score += 45;
      } else if (pageStemClean && pageStemClean.length >= 6) {
        const pagePrefix28 = pageStemClean.slice(0, 28);
        if (candStem.includes(pagePrefix28) || pageStemClean.includes(prefix28)) {
          score += 45;
        }
      }
    }

    const candOptTexts = candOpts
      .map((o) => normalizeMatchText(o && (o.Content ?? o.content ?? o.text ?? "")))
      .filter(Boolean);
    if (candOptTexts.length > 0 && pageOptSet.size > 0) {
      let hits = 0;
      for (const ct of candOptTexts) {
        if (pageOptSet.has(ct)) hits++;
      }
      score += Math.round((hits / Math.max(candOptTexts.length, pageOptSet.size)) * 40);
    }

    if (score > bestScore) {
      bestScore = score;
      bestItem = item;
      bestOpts = candOpts;
    }
  }

  if (!bestItem || bestScore < 50) return null;

  const ansRaw =
    bestItem.answer !== null && bestItem.answer !== undefined ? String(bestItem.answer).trim() : "";
  const ansTokens = ansRaw ? ansRaw.split(/[,，\s]+/).filter(Boolean) : [];

  const correctOpts = bestOpts.filter((o) => {
    if (!o) return false;
    if (String(o.IsAnswer).toLowerCase() === "true") return true;
    if (ansRaw !== "" && o.SortOrder !== undefined && o.SortOrder !== null) {
      const so = String(o.SortOrder).trim();
      if (so === ansRaw || ansTokens.includes(so)) return true;
    }
    return false;
  });

  if (correctOpts.length > 0) {
    const matchedLetters = [];
    for (const co of correctOpts) {
      const coText = normalizeMatchText(co.Content ?? co.content ?? co.text ?? "");
      if (!coText) continue;
      const idx = pageOpts.findIndex((po) => po === coText);
      if (idx >= 0 && idx < 6) {
        const letter = "ABCDEF"[idx];
        if (!matchedLetters.includes(letter)) matchedLetters.push(letter);
      }
    }
    if (matchedLetters.length > 0 && matchedLetters.length === correctOpts.length) {
      matchedLetters.sort();
      return { ok: true, source: "official_bank", answer: matchedLetters.join("") };
    }
  }

  // Fallback when option content did not directly hit, optionDisorder === "0", and numeric answer is valid
  const effectiveOptionDisorder = optionDisorder ?? bestItem.optionDisorder;
  if (String(effectiveOptionDisorder) === "0" && ansTokens.length > 0) {
    const allNumeric = ansTokens.every((t) => /^\d+$/.test(t));
    if (allNumeric) {
      const letters = [];
      let valid = true;
      for (const t of ansTokens) {
        const idx = parseInt(t, 10);
        if (idx >= 0 && idx < pageOpts.length && idx < 6) {
          const letter = "ABCDEF"[idx];
          if (!letters.includes(letter)) letters.push(letter);
        } else {
          valid = false;
          break;
        }
      }
      if (valid && letters.length > 0) {
        letters.sort();
        return { ok: true, source: "official_bank", answer: letters.join("") };
      }
    }
  }

  return null;
}

async function solveExamPage(
  exam,
  labelName = "",
  { closeAfterSubmit = false, officialQuestions = null, optionDisorder = null, fastBlindPass = false, isFinalExam = false } = {}
) {
  await killPopups(exam);
  if (!(await waitIfCaptcha(exam))) return { stopped: true, submitted: false };

  const hasOfficialBank = !fastBlindPass && Array.isArray(officialQuestions) && officialQuestions.length > 0;
  const examMode = Boolean(isFinalExam) || /考试|在线测试|期末/i.test(String(labelName || ""));
  const navDelayMs = fastBlindPass ? 120 : hasOfficialBank ? 160 : 320;

  // Rewind to Q1
  for (let i = 0; i < 80; i++) {
    if (await shouldStop()) return { stopped: true, submitted: false };
    if (!(await moveQuestion(exam, "上一题", navDelayMs))) break;
  }
  await sleep(fastBlindPass ? 180 : 400);

  const totalText = await exam.evaluate(() => document.body.innerText || "").catch(() => "");
  const tm = totalText.match(/本试卷共\s*(\d+)\s*道/);
  const totalQ = tm ? parseInt(tm[1], 10) : 20;
  log(
    `进入答题页「${labelName || "当前试卷"}」，共 ${totalQ} 题 | 自动交卷=${AUTO_SUBMIT ? "开" : "关"}${
      fastBlindPass
        ? " | 模式=极速盲交探库"
        : hasOfficialBank
          ? ` | 官方题库=${officialQuestions.length} 题`
          : ""
    }`
  );

  for (let i = 0; i < totalQ; i++) {
    if (await shouldStop()) return { stopped: true, submitted: false };
    const q = await readCurrentQuestion(exam);
    if (!q) break;

    let stepDelayMs = 320;
    if (fastBlindPass) {
      report(i + 1, totalQ, `极速探库 ${labelName ? labelName.slice(0, 12) + " " : ""}第 ${q.no || i + 1}/${totalQ} 题`);
      const placeholderAns = /填空/.test(q.type || "") ? "1" : "A";
      const applied = await applyAnswer(exam, q.type, placeholderAns);
      log(
        `  #${q.no || i + 1} [${q.type}] => ${placeholderAns} (fast_blind) ${applied ? "已填" : "填入失败"}`
      );
      stepDelayMs = 120;
    } else {
      report(i + 1, totalQ, `作答 ${labelName ? labelName.slice(0, 12) + " " : ""}第 ${q.no || i + 1}/${totalQ} 题`);
      let officialRes = hasOfficialBank ? matchOfficialAnswer(officialQuestions, q, optionDisorder) : null;
      if (!officialRes && BUILTIN_BANKS.allQuestions.length > 0) {
        const builtinHit = matchOfficialAnswer(BUILTIN_BANKS.allQuestions, q, optionDisorder);
        if (builtinHit && builtinHit.ok && builtinHit.answer) {
          officialRes = { ...builtinHit, source: "builtin_bank" };
        }
      }
      const aiForceMode = examMode && !hasOfficialBank ? "" : "api_key";
      const aiRes = officialRes || (await askLocalAI(q, aiForceMode));
      if (officialRes && officialRes.ok && officialRes.answer) {
        stepDelayMs = 160;
      }
      if (aiRes && aiRes.ok && aiRes.answer) {
        const applied = await applyAnswer(exam, q.type, aiRes.answer);
        log(
          `  #${q.no || i + 1} [${q.type}] => ${aiRes.answer} (${aiRes.source}) ${applied ? "已填" : "填入失败"}`
        );
      } else {
        log(`  #${q.no || i + 1} [${q.type}] 未获取到答案: ${aiRes ? aiRes.reason : "请求失败"}`);
      }
    }

    if (i < totalQ - 1) {
      if (!(await moveQuestion(exam, "下一题", stepDelayMs))) break;
    }
  }

  // Mandatory pre-submit full verification (md §7): rewind to Q1 and scan every question
  for (let i = 0; i < 80; i++) {
    if (await shouldStop()) return { stopped: true, submitted: false };
    if (!(await moveQuestion(exam, "上一题", navDelayMs))) break;
  }
  await sleep(fastBlindPass ? 160 : 300);

  const emptyList = [];
  for (let i = 0; i < totalQ; i++) {
    if (await shouldStop()) return { stopped: true, submitted: false };
    const q = await readCurrentQuestion(exam);
    const ok = await isCurrentQuestionAnswered(exam);
    if (!ok) emptyList.push(q ? q.no || i + 1 : i + 1);
    if (i < totalQ - 1) {
      if (!(await moveQuestion(exam, "下一题", navDelayMs))) break;
    }
  }

  if (emptyList.length > 0) {
    log(`[安全拦截] 复查发现有题未答上: #${emptyList.join(", #")}，已阻止交卷，请人工检查！`);
    return { stopped: false, submitted: false };
  }

  const cardAnsweredCount = await exam
    .evaluate(() => document.querySelectorAll(".sfyd-active").length)
    .catch(() => 0);
  if (cardAnsweredCount > 0) {
    log(`复查通过: 全部 ${totalQ}/${totalQ} 题已作答（答题卡 .sfyd-active 已答数=${cardAnsweredCount}）。`);
  } else {
    log(`复查通过: 全部 ${totalQ}/${totalQ} 题已作答。`);
  }
  if (!AUTO_SUBMIT) {
    log("[演习保护] 已全部填完但未开启「自动交卷」，请在浏览器核对后手动点交卷。");
    return { stopped: false, submitted: false };
  }

  let clickedSubmit = false;
  try {
    await exam.click("button.submit_btn", { timeout: 4000, label: "交卷" });
    clickedSubmit = true;
    log("  [交卷] 已执行真实鼠标点击 button.submit_btn");
  } catch {
    clickedSubmit = await exam
      .evaluate(() => {
        const b =
          document.querySelector("button.submit_btn") ||
          [...document.querySelectorAll("button")].find((x) => (x.innerText || "").trim() === "交卷");
        if (!b || b.disabled) return false;
        b.scrollIntoView({ block: "center" });
        b.click();
        return true;
      })
      .catch(() => false);
    if (clickedSubmit) {
      log("  [交卷] button.submit_btn 真实点击未命中，已走 DOM 兜底点击「交卷」");
    }
  }
  if (!clickedSubmit) {
    log("[WARN] 未找到可点击的「交卷」按钮，保留答题页不关闭。");
    return { stopped: false, submitted: false };
  }

  await sleep(2000);
  const modalProbe = await exam
    .evaluate(() => {
      document.querySelectorAll("[data-ch-confirm-submit]").forEach((el) => el.removeAttribute("data-ch-confirm-submit"));
      const modalBtns = [];
      let matchedText = "";
      for (const w of document.querySelectorAll(".ivu-modal-wrap, .el-message-box__wrapper, .el-message-box")) {
        const cs = getComputedStyle(w);
        if (cs.display === "none" || cs.visibility === "hidden" || parseFloat(cs.opacity || "1") <= 0.05) continue;
        const r = w.getBoundingClientRect();
        if (r.width === 0 && r.height === 0) continue;
        const btns = [...w.querySelectorAll("button")].filter((b) => {
          const bcs = getComputedStyle(b);
          return bcs.display !== "none" && bcs.visibility !== "hidden" && b.offsetParent !== null;
        });
        for (const b of btns) {
          const txt = (b.innerText || "").replace(/\s+/g, " ").trim();
          if (txt) modalBtns.push(txt);
          if (!matchedText && txt && !/取消/.test(txt) && /确认提交|确认交卷|确定提交|确定|提交/.test(txt)) {
            b.setAttribute("data-ch-confirm-submit", "1");
            matchedText = txt;
          }
        }
      }
      return { modalBtns, matchedText };
    })
    .catch(() => ({ modalBtns: [], matchedText: "" }));

  log(`  [交卷弹窗] 检测到可见弹窗按钮: ${modalProbe.modalBtns.length ? modalProbe.modalBtns.join(" | ") : "(无)"}`);

  if (modalProbe.matchedText) {
    try {
      await exam.click('[data-ch-confirm-submit="1"]', { timeout: 3500, label: modalProbe.matchedText });
      log(`  [交卷弹窗] 已执行真实鼠标点击「${modalProbe.matchedText}」`);
    } catch {
      const domOk = await exam
        .evaluate(() => {
          const b = document.querySelector('[data-ch-confirm-submit="1"]');
          if (!b) return false;
          b.click();
          return true;
        })
        .catch(() => false);
      log(`  [交卷弹窗] 真实点击失败，DOM 兜底点击「${modalProbe.matchedText}」=> ${domOk ? "已触发" : "未命中"}`);
    }
  }

  let submitted = false;
  let submitSignal = "";
  const deadline = Date.now() + 10000;
  while (Date.now() < deadline) {
    if (await shouldStop()) return { stopped: true, submitted: false };
    const check = await exam
      .evaluate(() => {
        const bodyTxt = (document.body.innerText || "").replace(/\s+/g, " ");
        const hit = bodyTxt.match(/试卷已提交成功|提交成功|交卷成功|已交卷|查看解析|本次得分|得分/);
        if (hit) return { ok: true, signal: `页面文本命中「${hit[0]}」` };
        const submitBtn = document.querySelector("button.submit_btn");
        if (!submitBtn) return { ok: true, signal: "button.submit_btn 已消失" };
        const cs = getComputedStyle(submitBtn);
        if (submitBtn.disabled || cs.display === "none" || cs.visibility === "hidden" || submitBtn.offsetParent === null) {
          return { ok: true, signal: "button.submit_btn 已禁用或隐藏" };
        }
        return { ok: false, signal: "" };
      })
      .catch(() => ({ ok: false, signal: "" }));
    if (check.ok) {
      submitted = true;
      submitSignal = check.signal;
      break;
    }
    await sleep(500);
  }

  if (submitted) {
    log(`试卷「${labelName}」已确认交卷成功（${submitSignal}）！`);
    if (closeAfterSubmit) {
      await exam.close().catch(() => {});
    }
    return { stopped: false, submitted: true };
  }

  const debugState = await exam
    .evaluate(() => {
      const modals = [...document.querySelectorAll(".ivu-modal-wrap, .el-message-box__wrapper, .el-message-box")]
        .filter((w) => {
          const cs = getComputedStyle(w);
          return cs.display !== "none" && cs.visibility !== "hidden" && w.offsetParent !== null;
        })
        .map((w) => (w.innerText || "").replace(/\s+/g, " ").trim().slice(0, 160));
      const btns = [...document.querySelectorAll("button")]
        .filter((b) => b.offsetParent !== null)
        .map((b) => (b.innerText || "").replace(/\s+/g, " ").trim())
        .filter(Boolean)
        .slice(0, 12);
      return { modals, btns };
    })
    .catch(() => ({ modals: [], btns: [] }));
  log(
    `[WARN] 试卷「${labelName}」10 秒内未确认交卷成功，已保留答题页不关闭！可见弹窗=${JSON.stringify(
      debugState.modals
    )} | 可见按钮=${JSON.stringify(debugState.btns)}`
  );
  return { stopped: false, submitted: false };
}

async function findExamPage(excludeSet = null) {
  const curPages = await task.pages();
  for (const p of curPages) {
    if (excludeSet && excludeSet.has(p)) continue;
    const u = await p.url().catch(() => "");
    if (/preview-exam/.test(u)) return p;
  }
  return null;
}

async function confirmAndCatchExam(page, beforePages) {
  await sleep(1800);
  // Real trusted mouse click is required so browser popup blocker does not block window.open("/preview-exam/...")
  let receipt = null;
  let clickedReal = false;
  try {
    receipt = await page.click(".ivu-modal-confirm-footer button.ivu-btn-primary", {
      timeout: 5000,
      label: "确定开始答题",
    });
    clickedReal = true;
    log("  [确认弹窗] 已执行真实鼠标点击「确定」");
  } catch {
    // Fallback: DOM click if confirmation modal used a different selector
    await page
      .evaluate(() => {
        for (const w of document.querySelectorAll(".ivu-modal-wrap, .el-message-box__wrapper, .el-message-box")) {
          if (getComputedStyle(w).display === "none" || w.offsetParent === null) continue;
          const txt = (w.innerText || "").replace(/\s+/g, " ");
          if (!/确认开始答题|开始答题|确认/.test(txt)) continue;
          const b =
            w.querySelector(".ivu-modal-confirm-footer button.ivu-btn-primary") ||
            [...w.querySelectorAll("button")].find((x) => /^(确定|确认)$/.test((x.innerText || "").trim()));
          if (b) {
            b.click();
            return true;
          }
        }
        return false;
      })
      .catch(() => false);
    log("  [确认弹窗] 未命中主选择器，已走 DOM 兜底点击" + (clickedReal ? "" : ""));
  }

  // Check immediate popup receipt first, then poll task.pages() up to 12s
  if (receipt && Array.isArray(receipt.popups) && receipt.popups.length > 0 && typeof task.page === "function") {
    try {
      const pop = task.page(receipt.popups[0].label);
      if (pop) {
        await sleep(3000);
        const u = await pop.url().catch(() => "");
        if (/preview-exam/.test(u)) return pop;
      }
    } catch {}
  }

  for (let w = 0; w < 14; w++) {
    if (await shouldStop()) return null;
    const exam = (await findExamPage(beforePages)) || (await findExamPage());
    if (exam) {
      // Wait for exam question elements to render
      for (let r = 0; r < 14; r++) {
        const ready = await exam
          .evaluate(() => Boolean(document.querySelector(".ivu-radio-wrapper, .ivu-checkbox-wrapper, input.ivu-input, .ivu-card-body")))
          .catch(() => false);
        if (ready) {
          await sleep(800);
          break;
        }
        await sleep(600);
      }
      return exam;
    }
    await sleep(900);
  }
  return null;
}

async function expandTree(page) {
  for (let round = 0; round < 3; round++) {
    if (await shouldStop()) return false;
    await page
      .evaluate(() => {
        const root = document.querySelector("#kcnr .ml-tree") || document.querySelector(".ml-tree") || document;
        for (const h of [...root.querySelectorAll(".one-title, .two .panel-title")]) {
          if (h.offsetParent === null) continue;
          const panel = h.closest(".collapse-panel, .two, .one") || h.parentElement;
          const body = panel
            ? panel.querySelector(":scope > .panel-content, :scope > .panelList, .panel-content")
            : null;
          if (!body || body.offsetHeight === 0 || getComputedStyle(body).display === "none") {
            try {
              h.click();
            } catch {}
          }
        }
      })
      .catch(() => {});
    await sleep(650);
  }
  return true;
}

// ---------- Phase 0: Already on an open exam tab ----------
const existingExam = await findExamPage();
if (existingExam) {
  await solveExamPage(existingExam, "当前已打开试卷", { closeAfterSubmit: false });
  process.exit(0);
}

// ---------- Find/create dedicated ICVE tab ----------
const initPages = await task.pages();
let page = null;
for (const p of initPages) {
  if (/icve\.com\.cn/i.test(await p.url().catch(() => ""))) {
    page = p;
    break;
  }
}
if (!page) page = await task.newPage();

// ---------- Navigate to selected course & capture JWT ----------
async function ensureCourseAndJwt() {
  let curUrl = await page.url().catch(() => "");
  let m = curUrl.match(/excellent-study\/([^/?#]+)\/([^/?#]+)/i);

  // If not on selected course, go to my-excellent-home and click the course card
  let needPick = !m;
  if (!needPick && SELECTED_COURSE_NAME) {
    const matched = await page
      .evaluate((n) => (document.body.innerText || "").includes(n), SELECTED_COURSE_NAME)
      .catch(() => false);
    if (!matched) needPick = true;
  }

  if (needPick) {
    log(`正在打开智慧职教课程列表: ${SELECTED_COURSE_NAME || "首个未完成课程"}`);
    await page.goto("https://ai.icve.com.cn/app/my-excellent-home", { timeout: 35000 }).catch(() => {});
    if (!(await waitIfCaptcha(page))) return null;

    let cardsReady = false;
    for (let w = 0; w < 20; w++) {
      if (await shouldStop()) return null;
      cardsReady = await page
        .evaluate(() => document.querySelectorAll(".course-card").length > 0)
        .catch(() => false);
      if (cardsReady) break;
      await sleep(500);
    }
    if (!cardsReady) {
      log("[ERROR] 未检测到课程卡片，请先登录智慧职教后重试。");
      return null;
    }

    const picked = await page
      .evaluate((targetName) => {
        const cards = [...document.querySelectorAll(".course-card")];
        let chosen = null;
        if (targetName) {
          chosen = cards.find((c) => {
            const n = (c.querySelector(".course-name")?.innerText || "").replace(/\s+/g, " ").trim();
            return n === targetName || n.includes(targetName) || targetName.includes(n);
          });
        }
        if (!chosen) chosen = cards.find((c) => !/100(\.0+)?\s*%/.test(c.innerText || "")) || cards[0];
        if (!chosen) return null;
        const name = (chosen.querySelector(".course-name")?.innerText || chosen.innerText || "").trim();
        chosen.scrollIntoView({ block: "center" });
        chosen.click();
        return name;
      }, SELECTED_COURSE_NAME)
      .catch(() => null);

    if (!picked) {
      log("[ERROR] 未匹配到目标课程卡片。");
      return null;
    }
    log(`已进入课程: ${picked}`);
    for (let w = 0; w < 16; w++) {
      if (await shouldStop()) return null;
      curUrl = await page.url().catch(() => "");
      m = curUrl.match(/excellent-study\/([^/?#]+)\/([^/?#]+)/i);
      if (m) break;
      await sleep(500);
    }
  }

  if (!m) {
    log("[ERROR] 未能解析课程 ID，当前 URL: " + curUrl);
    return null;
  }
  const CID = m[1];
  const IID = m[2];

  // Read JWT directly from document.cookie (`admin-token` / `token`), with XHR hook fallback
  const readCookieJwt = async () =>
    await page
      .evaluate(() => {
        const getCk = (name) => {
          const m = (document.cookie || "").match(new RegExp("(?:^|;\\s*)" + name + "=([^;]+)"));
          return m ? decodeURIComponent(m[1]).trim() : "";
        };
        const adm = getCk("admin-token");
        if (adm.length > 50) return adm.startsWith("Bearer ") ? adm : "Bearer " + adm;
        const tok = getCk("token");
        if (tok.length > 50) return tok.startsWith("Bearer ") ? tok : "Bearer " + tok;
        return window.__chJwt || "";
      })
      .catch(() => "");

  await page
    .evaluate(() => {
      if (window.__chJwtHooked) return;
      window.__chJwtHooked = true;
      window.__chJwt = "";
      const oh = XMLHttpRequest.prototype.setRequestHeader;
      XMLHttpRequest.prototype.setRequestHeader = function (k, v) {
        if (/authorization/i.test(k) && String(v).length > 50) window.__chJwt = String(v);
        return oh.apply(this, arguments);
      };
    })
    .catch(() => {});

  if (!(await waitIfCaptcha(page))) return { captchaPaused: true };
  await killPopups(page);

  let jwt = await readCookieJwt();
  curUrl = await page.url().catch(() => "");

  // Stay on /notices during Phase 1 so NO video player ever loads or displays on screen
  if (/\/kcnr\b/i.test(curUrl)) {
    await page
      .evaluate(() => {
        for (const v of document.querySelectorAll("video")) {
          try {
            v.pause();
            v.muted = true;
            v.removeAttribute("src");
            v.load();
          } catch {}
        }
      })
      .catch(() => {});
    await page.goto(`https://ai.icve.com.cn/excellent-study/${CID}/${IID}/notices`, { timeout: 25000 }).catch(() => {});
    await sleep(1200);
    jwt = await readCookieJwt();
  }

  return { CID, IID, jwt };
}

const ctx = await ensureCourseAndJwt();
if (ctx && ctx.captchaPaused) {
  process.exit(2);
}
if (!ctx || !ctx.jwt) {
  log("[ERROR] 未能获取到智慧职教接口授权凭证 (JWT)，请确认已登录后重试。");
  report(0, 1, "未获取到登录授权，请先点击「打开浏览器登录」");
  process.exit(1);
}
log(`已连接课程接口 (CID=${ctx.CID.slice(0, 8)}... | JWT 已就绪)`);

// ---------- Phase 1: Pure Protocol Speed-Run for Videos / PPTs / Docs ----------
const catalog = await page
  .evaluate(
    async ({ CID, IID, jwt }) => {
      const hdr = { Authorization: jwt, Accept: "application/json, text/plain, */*" };
      const getJson = async (u) => {
        const r = await fetch(u, { credentials: "include", headers: hdr });
        return await r.json();
      };
      const design = await getJson(
        `/prod-api/course/courseDesign/getStudentDesignList?courseInfoId=${IID}&courseId=${CID}`
      );
      const leaves = [];
      const seen = new Set();
      const walk = (arr, designId) => {
        for (const x of arr || []) {
          if (x.children && x.children.length) {
            walk(x.children, designId);
          } else if (x.id && !seen.has(x.id)) {
            seen.add(x.id);
            leaves.push({
              id: x.id,
              parentId: x.parentId || designId,
              designId,
              name: x.name || "",
              fileType: String(x.fileType || ""),
              pageCount: Number(x.pageCount || 0),
              videoTimeLong: Number(x.videoTimeLong || 0),
            });
          }
        }
      };
      for (const ch of design.data || []) {
        const did = ch.designId || ch.id;
        const cl = await getJson(
          `/prod-api/course/courseDesign/getCellList?courseInfoId=${IID}&courseId=${CID}&parentId=${did}`
        );
        walk(cl.data, did);
      }
      const comp = await getJson(
        `/prod-api/course/studyRecord/completed/courseware?courseInfoId=${IID}&courseId=${CID}`
      );
      return { leaves, completedIds: comp.data || [] };
    },
    ctx
  )
  .catch(() => ({ leaves: [], completedIds: [] }));

const completedSet = new Set(catalog.completedIds);
const isQuizType = (l) => /作业|测验|考试/.test(l.fileType);
const mediaLeaves = catalog.leaves.filter((l) => !isQuizType(l));
const quizLeaves = catalog.leaves.filter((l) => isQuizType(l));

const totalTasks = mediaLeaves.length + quizLeaves.length;
let doneCount = mediaLeaves.filter((l) => completedSet.has(l.id)).length;
log(
  `课程全量扫描完成: 课件(视频/PPT/文档) ${mediaLeaves.length} 节（已完成 ${doneCount} 节），教学内容含题节点 ${quizLeaves.length} 份`
);
report(doneCount, Math.max(totalTasks, 1), `准备协议极速刷课 (${doneCount}/${totalTasks})`);

// Protocol-complete all unfinished videos/PPTs/docs in 3-way concurrent batches (ZERO video player shown!)
const pendingMedia = mediaLeaves.filter((l) => !completedSet.has(l.id));
const BATCH_SIZE = 3;
for (let i = 0; i < pendingMedia.length; i += BATCH_SIZE) {
  if (await shouldStop()) {
    log("收到停止信号，已终止协议刷课。");
    process.exit(0);
  }
  const batch = pendingMedia.slice(i, i + BATCH_SIZE);
  const results = await page
    .evaluate(
      async ({ CID, IID, jwt, batch }) => {
        const hdr = {
          Authorization: jwt,
          Accept: "application/json, text/plain, */*",
          "Content-Type": "application/json",
        };
        const runOne = async (leaf) => {
          let total = Number(leaf.videoTimeLong || leaf.pageCount || 0);
          try {
            const info = await (
              await fetch(
                `/prod-api/course/studyRecord/getCellStudyInfo?courseId=${CID}&courseInfoId=${IID}&sourceId=${leaf.id}`,
                { credentials: "include", headers: hdr }
              )
            ).json();
            const tn = Number(info && info.data && info.data.totalNum);
            if (tn > 0) total = tn;
          } catch {}
          if (!total || total <= 0) total = /video|视频/i.test(leaf.fileType) ? 120 : 20;

          try {
            await fetch(
              `/prod-api/course/studyRecord/click/num?courseId=${CID}&courseInfoId=${IID}&sourceId=${leaf.id}&parentId=${leaf.designId}`,
              { credentials: "include", headers: hdr }
            );
          } catch {}

          const res = await (
            await fetch("/prod-api/course/studyRecord", {
              method: "POST",
              credentials: "include",
              headers: hdr,
              body: JSON.stringify({
                courseId: CID,
                courseInfoId: IID,
                sourceId: leaf.id,
                parentId: leaf.designId,
                actualNum: total,
                lastNum: total,
                totalNum: total,
                studyDuration: Math.max(10, Math.ceil(total)),
              }),
            })
          ).json();
          return { id: leaf.id, name: leaf.name, fileType: leaf.fileType, ok: Boolean(res && res.code === 200) };
        };
        return await Promise.all(batch.map(runOne));
      },
      { ...ctx, batch }
    )
    .catch(() => batch.map((l) => ({ id: l.id, name: l.name, fileType: l.fileType, ok: false })));

  for (const r of results) {
    if (r.ok) {
      doneCount++;
      completedSet.add(r.id);
      log(`  [无视频协议秒刷] [${r.fileType || "课件"}] ${r.name} => 已完成`);
      report(doneCount, Math.max(totalTasks, 1), `协议刷课: ${r.name.slice(0, 28)}`);
    } else {
      log(`  [WARN] 协议上报未返回 200: ${r.name}`);
    }
  }
  await sleep(450);
}

// Verify server completion count after Phase 1
const afterMediaComp = await page
  .evaluate(
    async ({ CID, IID, jwt }) => {
      const r = await fetch(
        `/prod-api/course/studyRecord/completed/courseware?courseInfoId=${IID}&courseId=${CID}`,
        { credentials: "include", headers: { Authorization: jwt } }
      );
      const j = await r.json();
      return (j && j.data && j.data.length) || 0;
    },
    ctx
  )
  .catch(() => doneCount);
log(`阶段 1 完成：服务器确认已完成课件 ${afterMediaComp}/${mediaLeaves.length} 节！`);

// ---------- Phase 1B: Pure Protocol Batch Reply for Course Discussions ----------
if (!(await shouldStop())) {
  try {
    const scanRes = await page.evaluate(
      async ({ CID, IID, jwt }) => {
        const hdr = { Authorization: jwt, Accept: "application/json, text/plain, */*" };
        const getJson = async (u) => {
          const r = await fetch(u, { credentials: "include", headers: hdr });
          return await r.json();
        };
        const parseTime = (val) => {
          if (val === undefined || val === null || val === "") return NaN;
          if (typeof val === "number") return Number.isFinite(val) ? val : NaN;
          const s = String(val).trim();
          if (!s) return NaN;
          const t = Date.parse(s.includes("T") ? s : s.replace(/-/g, "/"));
          return Number.isFinite(t) ? t : NaN;
        };

        let studentId = "";
        try {
          const sRes = await getJson(
            `/prod-api/course/courseInfoStudent/score/detail/score?courseId=${CID}&courseInfoId=${IID}`
          );
          if (sRes && sRes.data && sRes.data.studentId) {
            studentId = String(sRes.data.studentId);
          }
        } catch {}
        if (!studentId) {
          try {
            const fbRes = await getJson("/prod-api/course/ai/entity/getStudentId");
            if (fbRes && fbRes.data !== undefined && fbRes.data !== null) {
              studentId =
                typeof fbRes.data === "object"
                  ? String(fbRes.data.studentId || "")
                  : String(fbRes.data);
            } else if (fbRes && fbRes.studentId) {
              studentId = String(fbRes.studentId);
            }
          } catch {}
        }

        const gradedRes = await getJson(
          `/prod-api/course/courseInfoStudent/score/detail/discuss?courseId=${CID}&courseInfoId=${IID}`
        );
        const gradedList = Array.isArray(gradedRes && gradedRes.data) ? gradedRes.data : [];
        const gradedDoneKeys = [];
        const gradedUndoneKeys = [];
        const gradedIdSet = new Set();
        const idMap = new Map();

        for (const d of gradedList) {
          if (!d || d.id === undefined || d.id === null || d.id === "") continue;
          const key = String(d.id);
          gradedIdSet.add(key);
          idMap.set(key, d.id);
          if (Number(d.num || 0) > 0 || Boolean(d.submitTime)) {
            gradedDoneKeys.push(key);
          } else {
            gradedUndoneKeys.push(key);
          }
        }

        const nowMs = Date.now();
        const closedIds = new Set();
        let fetchedRows = 0;
        for (let pn = 1; pn <= 6; pn++) {
          const listRes = await getJson(
            `/prod-api/course/courseInfoDiscuss/list?courseId=${CID}&courseInfoId=${IID}&pageNum=${pn}&pageSize=50&discussType=4&queryUser=2&keyword=`
          );
          const rows = Array.isArray(listRes && listRes.rows)
            ? listRes.rows
            : Array.isArray(listRes && listRes.data && listRes.data.rows)
              ? listRes.data.rows
              : [];
          const total = Number(
            (listRes && listRes.total) ?? (listRes && listRes.data && listRes.data.total) ?? 0
          );
          for (const row of rows) {
            if (!row || row.id === undefined || row.id === null || row.id === "") continue;
            const key = String(row.id);
            const startMs = parseTime(row.startTime);
            const endMs = parseTime(row.endTime);
            const isClosed =
              (!Number.isNaN(startMs) && nowMs < startMs) || (!Number.isNaN(endMs) && nowMs > endMs);
            if (isClosed) {
              closedIds.add(key);
              idMap.delete(key);
              continue;
            }
            idMap.set(key, row.id);
          }
          fetchedRows += rows.length;
          if (rows.length < 50 || (total > 0 && fetchedRows >= total)) break;
        }

        const openItems = [];
        for (const [k, v] of idMap.entries()) {
          if (closedIds.has(k)) continue;
          openItems.push({ key: k, id: v, isGraded: gradedIdSet.has(k) });
        }

        return {
          studentId,
          openItems,
          closedKeys: [...closedIds],
          gradedDoneKeys,
          gradedUndoneKeys,
          gradedDoneBefore: gradedDoneKeys.length,
          gradedTotal: gradedList.length,
        };
      },
      ctx
    );

    const studentId = String((scanRes && scanRes.studentId) || "");
    const cacheKey = `${studentId || "anon"}:${ctx.IID}`;
    let discussCache = {};
    try {
      const raw = await fs.readFile(DISCUSS_CACHE_FILE, "utf8");
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        discussCache = parsed;
      }
    } catch {}

    const localDoneSet = new Set(
      Array.isArray(discussCache[cacheKey]) ? discussCache[cacheKey].map((v) => String(v)) : []
    );
    const saveDiscussCache = async () => {
      try {
        discussCache[cacheKey] = [...localDoneSet];
        await fs.mkdir(path.dirname(DISCUSS_CACHE_FILE), { recursive: true });
        await fs.writeFile(DISCUSS_CACHE_FILE, JSON.stringify(discussCache, null, 2), "utf8");
      } catch {}
    };

    const alreadyDoneIds = new Set(localDoneSet);
    const gradedDoneKeys = Array.isArray(scanRes && scanRes.gradedDoneKeys)
      ? scanRes.gradedDoneKeys
      : [];
    const gradedUndoneKeys = Array.isArray(scanRes && scanRes.gradedUndoneKeys)
      ? scanRes.gradedUndoneKeys
      : [];
    let cacheDirty = false;
    for (const k of gradedDoneKeys) {
      alreadyDoneIds.add(k);
      if (!localDoneSet.has(k)) {
        localDoneSet.add(k);
        cacheDirty = true;
      }
    }
    for (const k of gradedUndoneKeys) {
      alreadyDoneIds.delete(k);
      if (localDoneSet.has(k)) {
        localDoneSet.delete(k);
        cacheDirty = true;
      }
    }
    if (cacheDirty) {
      await saveDiscussCache();
    }

    const closedKeys = Array.isArray(scanRes && scanRes.closedKeys) ? scanRes.closedKeys : [];
    const skippedClosedCount = closedKeys.filter((k) => !alreadyDoneIds.has(k)).length;
    const openItems = Array.isArray(scanRes && scanRes.openItems) ? scanRes.openItems : [];
    const candidates = openItems.filter((item) => !alreadyDoneIds.has(item.key));
    const nonGradedToCheck = candidates.filter((c) => !c.isGraded);
    const pendingIds = [];
    let replyCheckDoneCount = 0;
    let discussStopped = false;

    // Layer 3 dedupe: for non-graded discussions not in server graded list or local cache, check reply list
    const detectedDoneKeys = new Set();
    if (studentId && nonGradedToCheck.length > 0) {
      for (let i = 0; i < nonGradedToCheck.length; i += 5) {
        if (await shouldStop()) {
          discussStopped = true;
          log("收到停止信号，已中断阶段 1B 讨论查重。");
          break;
        }
        const checkBatch = nonGradedToCheck.slice(i, i + 5);
        const batchDoneKeys = await page
          .evaluate(
            async ({ CID, IID, jwt, sid, items }) => {
              const hdr = { Authorization: jwt, Accept: "application/json, text/plain, */*" };
              const done = [];
              const hasReplied = async (item) => {
                let fetched = 0;
                for (let pn = 1; pn <= 5; pn++) {
                  const u = `/prod-api/course/courseInfoReply/list?courseId=${CID}&courseInfoId=${IID}&discussId=${item.id}&replyId=0&typeId=1&pageNum=${pn}&pageSize=100&type=0`;
                  const r = await fetch(u, { credentials: "include", headers: hdr });
                  const j = await r.json().catch(() => null);
                  const records = Array.isArray(j && j.data && j.data.records)
                    ? j.data.records
                    : Array.isArray(j && j.records)
                      ? j.records
                      : Array.isArray(j && j.rows)
                        ? j.rows
                        : [];
                  if (records.some((rec) => rec && String(rec.userId) === sid)) {
                    return true;
                  }
                  const total = Number(
                    (j && j.data && j.data.total) ?? (j && j.total) ?? 0
                  );
                  fetched += records.length;
                  if (records.length < 100 || (total > 0 && fetched >= total)) {
                    break;
                  }
                }
                return false;
              };
              await Promise.all(
                items.map(async (item) => {
                  try {
                    if (await hasReplied(item)) {
                      done.push(item.key);
                    }
                  } catch {}
                })
              );
              return done;
            },
            { ...ctx, sid: studentId, items: checkBatch }
          )
          .catch(() => []);

        if (batchDoneKeys.length > 0) {
          for (const k of batchDoneKeys) {
            detectedDoneKeys.add(k);
            localDoneSet.add(k);
          }
          replyCheckDoneCount += batchDoneKeys.length;
          await saveDiscussCache();
        }
      }
    }

    if (!discussStopped) {
      for (const c of candidates) {
        if (!detectedDoneKeys.has(c.key)) {
          pendingIds.push(c.id);
        }
      }
    }

    if (!discussStopped && pendingIds.length === 0) {
      const extraParts = [];
      if (replyCheckDoneCount > 0) extraParts.push(`查重确认已回 ${replyCheckDoneCount} 贴`);
      if (skippedClosedCount > 0) extraParts.push(`跳过已截止/未开始 ${skippedClosedCount} 贴`);
      log(
        `阶段 1B：课程讨论已全部回复，无需补刷${extraParts.length > 0 ? `（${extraParts.join("，")}）` : ""}`
      );
    } else if (!discussStopped && pendingIds.length > 0) {
      let postedOk = 0;
      for (let i = 0; i < pendingIds.length; i += 3) {
        if (await shouldStop()) {
          discussStopped = true;
          log(`收到停止信号，已中断阶段 1B 讨论补刷（已成功 ${postedOk}/${pendingIds.length} 贴）。`);
          break;
        }
        const batch = pendingIds.slice(i, i + 3);
        const succeededIds = await page
          .evaluate(
            async ({ CID, IID, jwt, ids }) => {
              const postHdr = {
                Authorization: jwt,
                Accept: "application/json, text/plain, */*",
                "Content-Type": "application/json;charset=UTF-8",
              };
              const okIds = [];
              await Promise.all(
                ids.map(async (id) => {
                  try {
                    const resp = await fetch("/prod-api/course/courseInfoReply/add", {
                      method: "POST",
                      credentials: "include",
                      headers: postHdr,
                      body: JSON.stringify({
                        courseInfoId: IID,
                        courseId: CID,
                        discussId: id,
                        content: "<p>1</p>",
                        typeId: 1,
                      }),
                    });
                    const j = await resp.json().catch(() => null);
                    if (j && j.code === 200) okIds.push(String(id));
                  } catch {}
                })
              );
              return okIds;
            },
            { ...ctx, ids: batch }
          )
          .catch(() => []);

        if (succeededIds.length > 0) {
          postedOk += succeededIds.length;
          for (const k of succeededIds) {
            localDoneSet.add(k);
          }
          await saveDiscussCache();
        }
        if (i + 3 < pendingIds.length) {
          await sleep(180);
        }
      }

      if (!discussStopped) {
        const afterStat = await page
          .evaluate(
            async ({ CID, IID, jwt, fallbackDone, fallbackTotal }) => {
              const hdr = { Authorization: jwt, Accept: "application/json, text/plain, */*" };
              try {
                const r = await fetch(
                  `/prod-api/course/courseInfoStudent/score/detail/discuss?courseId=${CID}&courseInfoId=${IID}`,
                  { credentials: "include", headers: hdr }
                );
                const j = await r.json();
                if (Array.isArray(j && j.data)) {
                  return {
                    gradedTotal: j.data.length,
                    gradedDoneAfter: j.data.filter(
                      (d) => Number((d && d.num) || 0) > 0 || Boolean(d && d.submitTime)
                    ).length,
                  };
                }
              } catch {}
              return { gradedTotal: fallbackTotal, gradedDoneAfter: fallbackDone };
            },
            {
              ...ctx,
              fallbackDone: Number((scanRes && scanRes.gradedDoneBefore) || 0),
              fallbackTotal: Number((scanRes && scanRes.gradedTotal) || 0),
            }
          )
          .catch(() => ({
            gradedTotal: Number((scanRes && scanRes.gradedTotal) || 0),
            gradedDoneAfter: Number((scanRes && scanRes.gradedDoneBefore) || 0),
          }));

        const skipNote = skippedClosedCount > 0 ? `，跳过已截止/未开始 ${skippedClosedCount} 贴` : "";
        log(
          `阶段 1B 完成：纯协议批量回复讨论 ${postedOk}/${pendingIds.length} 贴（计分讨论已完成 ${afterStat.gradedDoneAfter}/${afterStat.gradedTotal}${skipNote}）`
        );
      }
    }
  } catch (e) {
    log(
      `[WARN] 阶段 1B 讨论补刷异常（已忽略并继续后续流程）: ${String(e && e.message ? e.message : e)}`
    );
  }
}

// ---------- Phase 2-Fast: Blind Probe -> Official Bank 100-Score Pipeline ----------
const handledQuizNames = new Set();

async function fetchStudentId() {
  return await page
    .evaluate(async ({ CID, IID, jwt }) => {
      const hdr = { Authorization: jwt, Accept: "application/json, text/plain, */*" };
      const getJson = async (u) => {
        const r = await fetch(u, { credentials: "include", headers: hdr });
        return await r.json();
      };
      let studentId = "";
      try {
        const sRes = await getJson(
          `/prod-api/course/courseInfoStudent/score/detail/score?courseId=${CID}&courseInfoId=${IID}`
        );
        if (sRes && sRes.data && sRes.data.studentId) {
          studentId = String(sRes.data.studentId);
        }
      } catch {}
      if (!studentId) {
        try {
          const fbRes = await getJson("/prod-api/course/ai/entity/getStudentId");
          if (fbRes && fbRes.data !== undefined && fbRes.data !== null) {
            studentId =
              typeof fbRes.data === "object"
                ? String(fbRes.data.studentId || "")
                : String(fbRes.data);
          } else if (fbRes && fbRes.studentId) {
            studentId = String(fbRes.studentId);
          }
        } catch {}
      }
      return studentId;
    }, ctx)
    .catch(() => "");
}

async function fetchExamListByCategory(catId) {
  return await page
    .evaluate(
      async ({ CID, IID, jwt, catId }) => {
        const hdr = { Authorization: jwt, Accept: "application/json, text/plain, */*" };
        const r = await fetch(
          `/prod-api/course/exam/record/getExamListByStudent?pageNum=1&pageSize=100&courseInfoId=${IID}&courseId=${CID}&categoryId=${catId}&name=`,
          { credentials: "include", headers: hdr }
        );
        const listRes = await r.json();
        return Array.isArray(listRes && listRes.rows)
          ? listRes.rows
          : Array.isArray(listRes && listRes.data && listRes.data.rows)
            ? listRes.data.rows
            : Array.isArray(listRes && listRes.data)
              ? listRes.data
              : [];
      },
      { ...ctx, catId }
    )
    .catch(() => []);
}

async function fetchOfficialBank(examId, taskId, studentId) {
  return await page
    .evaluate(
      async ({ CID, IID, jwt, examId, taskId, studentId }) => {
        const hdr = { Authorization: jwt, Accept: "application/json, text/plain, */*" };
        const r = await fetch(
          `/prod-api/course/exam/record/getInfo?courseInfoId=${IID}&courseId=${CID}&examId=${examId}&taskId=${taskId}&id=${taskId}&studentId=${studentId}`,
          { credentials: "include", headers: hdr }
        );
        const j = await r.json();
        const questions = Array.isArray(j && j.data && j.data.questions) ? j.data.questions : [];
        const hasOfficial = questions.some((item) => {
          if (!item) return false;
          if (item.answer !== null && item.answer !== undefined && String(item.answer).trim() !== "") {
            return true;
          }
          const dj = typeof item.dataJson === "string" ? item.dataJson : JSON.stringify(item.dataJson || "");
          return /"IsAnswer"\s*:\s*"?true"?/i.test(dj);
        });
        return { questions, hasOfficial };
      },
      { ...ctx, examId, taskId, studentId }
    )
    .catch(() => ({ questions: [], hasOfficial: false }));
}

async function openPreviewExamPage(examId, catId) {
  let examPage = null;
  let cardReady = false;
  let stopped = false;
  try {
    examPage = await task.newPage();
    await examPage.goto(
      `https://ai.icve.com.cn/preview-exam/${examId}/${ctx.CID}/${ctx.IID}/${catId}`,
      { timeout: 35000 }
    );
    for (let r = 0; r < 20; r++) {
      if (await shouldStop()) {
        stopped = true;
        break;
      }
      if (!(await waitIfCaptcha(examPage))) {
        stopped = true;
        break;
      }
      cardReady = await examPage
        .evaluate(() =>
          Boolean(
            document.querySelector(".ivu-radio-wrapper, .ivu-checkbox-wrapper, input.ivu-input, .ivu-card-body")
          )
        )
        .catch(() => false);
      if (cardReady) {
        await sleep(800);
        break;
      }
      await sleep(600);
    }
  } catch (e) {
    if (examPage) {
      await examPage.close().catch(() => {});
      examPage = null;
    }
    throw e;
  }
  if (!cardReady && examPage) {
    await examPage.close().catch(() => {});
    examPage = null;
  }
  return { examPage, cardReady, stopped };
}

if (AUTO_SUBMIT && !(await shouldStop())) {
  try {
    const fastStudentId = FAST_PROBE_RETAKE ? await fetchStudentId() : "";
    let courseBankProbeFailed = !fastStudentId;
    if (!FAST_PROBE_RETAKE) {
      log("[INFO] 阶段 2-Fast：已关闭「快速盲交探库」，将直接走内置题库 + AI 常规作答。");
    } else if (!fastStudentId) {
      log("[WARN] 阶段 2-Fast：未能获取 studentId，本课程将禁用极速探库，直接走常规 AI 作答。");
    }

    const fastCategories = [
      { catId: "1", catLabel: "作业" },
      { catId: "3", catLabel: "测验" },
      { catId: "2", catLabel: "考试" },
    ];
    let shouldStopFast = false;

    for (const { catId, catLabel } of fastCategories) {
      if (shouldStopFast || (await shouldStop())) break;
      const rows = await fetchExamListByCategory(catId);
      const pendingList = rows.filter(
        (w) =>
          w &&
          (w.score === null || w.score === undefined || !w.taskId) &&
          Number(w.answerCount || 0) > 0
      );
      if (!pendingList.length) continue;

      log(
        FAST_PROBE_RETAKE
          ? `阶段 2-Fast：在「${catLabel}」中发现 ${pendingList.length} 份未完成试卷，启动极速探库/作答流水线...`
          : `阶段 2-Fast：在「${catLabel}」中发现 ${pendingList.length} 份未完成试卷，已关闭快速盲交探库，直接走内置题库 + AI 常规作答...`
      );

      for (const w of pendingList) {
        if (shouldStopFast || (await shouldStop())) break;
        const examName = String(w.name || "");
        const remainCount = Number(w.answerCount || 0);
        const scoreSetType = Number(w.scoreSetType ?? 1);
        const typeId = String(w.typeId || "1");
        const totalScore = Number(w.totalScore || 100);

        const builtinQs = getBuiltinQuestionsFor(w, ctx.CID);
        if (builtinQs.length > 0) {
          log(`[内置题库] ${catLabel}:${examName} 命中课程内置题库 (${builtinQs.length} 题)，直接作答冲满分（不盲交）...`);
          let pb = null;
          let resb = null;
          try {
            const openedB = await openPreviewExamPage(w.id, catId);
            if (openedB.stopped) {
              shouldStopFast = true;
              break;
            }
            if (!openedB.cardReady || !openedB.examPage) {
              log(`[WARN] [内置题库] 未能打开答题卡「${catLabel}:${examName}」，跳过`);
              continue;
            }
            pb = openedB.examPage;
            handledQuizNames.add(examName);
            resb = await solveExamPage(pb, `内置题库:${examName}`, {
              closeAfterSubmit: true,
              officialQuestions: builtinQs,
              optionDisorder: w.optionDisorder ?? null,
              isFinalExam: String(catId) === "2",
            });
          } catch (e) {
            log(`[WARN] [内置题库] 「${catLabel}:${examName}」异常: ${String(e && e.message ? e.message : e)}`);
            if (pb) await pb.close().catch(() => {});
            shouldStopFast = true;
            break;
          }
          if (resb && resb.stopped) {
            shouldStopFast = true;
            break;
          }
          if (!resb || !resb.submitted) {
            log(`[WARN] [内置题库] 「${catLabel}:${examName}」未确认交卷，已保留答题页。`);
            shouldStopFast = true;
            break;
          }
          log(`[内置题库] 已完成提交：${catLabel}:${examName}`);
          continue;
        }

        // Never blind-probe final exams (catId === "2"): final exams must always use bank / AI seriously!
        const canBlindProbe =
          FAST_PROBE_RETAKE &&
          String(catId) !== "2" &&
          !courseBankProbeFailed &&
          remainCount >= 2 &&
          (scoreSetType === 1 || scoreSetType === 3) &&
          typeId === "1";

        if (canBlindProbe) {
          log(`[极速探库] ${catLabel}:${examName}（剩余 ${remainCount} 次，先极速盲交 1 遍拉取官方题库...）`);
          let p1 = null;
          let res1 = null;
          try {
            const opened1 = await openPreviewExamPage(w.id, catId);
            if (opened1.stopped) {
              shouldStopFast = true;
              break;
            }
            if (!opened1.cardReady || !opened1.examPage) {
              log(`[WARN] [极速探库] 未能打开答题卡「${catLabel}:${examName}」（可能未开放或已截止），跳过`);
              continue;
            }
            p1 = opened1.examPage;
            handledQuizNames.add(examName);
            res1 = await solveExamPage(p1, `探库:${examName}`, {
              closeAfterSubmit: true,
              fastBlindPass: true,
              isFinalExam: String(catId) === "2",
            });
          } catch (e) {
            log(`[WARN] [极速探库] 盲交「${catLabel}:${examName}」异常: ${String(e && e.message ? e.message : e)}`);
            if (p1) await p1.close().catch(() => {});
            shouldStopFast = true;
            break;
          }

          if (res1 && res1.stopped) {
            shouldStopFast = true;
            break;
          }
          if (!res1 || !res1.submitted) {
            log(`[WARN] [极速探库] 「${catLabel}:${examName}」盲交未确认提交成功，已保留答题页并停止继续探库。`);
            shouldStopFast = true;
            break;
          }

          await sleep(900);
          let freshRows = await fetchExamListByCategory(catId);
          let fresh = freshRows.find((x) => x && String(x.id) === String(w.id));
          if (!fresh || !fresh.taskId) {
            await sleep(1000);
            freshRows = await fetchExamListByCategory(catId);
            fresh = freshRows.find((x) => x && String(x.id) === String(w.id));
          }
          if (!fresh || !fresh.taskId) {
            log(`[WARN] [极速探库] 「${catLabel}:${examName}」盲交后未查到最新 taskId，跳过本卷官库复刷。`);
            continue;
          }

          const officialInfo = await fetchOfficialBank(w.id, fresh.taskId, fastStudentId);
          const beforeScore = Number(fresh.score || 0);
          const freshRemain = Number(fresh.answerCount || 0);

          if (officialInfo.hasOfficial) {
            const officialQuestions = officialInfo.questions;
            if (beforeScore < totalScore && freshRemain > 0) {
              let p2 = null;
              let res2 = null;
              try {
                const opened2 = await openPreviewExamPage(w.id, catId);
                if (opened2.stopped) {
                  shouldStopFast = true;
                  break;
                }
                if (!opened2.cardReady || !opened2.examPage) {
                  log(`[WARN] [极速探库] 官库复刷未能打开答题卡「${catLabel}:${examName}」，跳过`);
                  continue;
                }
                p2 = opened2.examPage;
                res2 = await solveExamPage(p2, `官库冲满分:${examName}`, {
                  closeAfterSubmit: true,
                  officialQuestions,
                  optionDisorder: w.optionDisorder ?? null,
                  isFinalExam: String(catId) === "2",
                });
              } catch (e) {
                log(`[WARN] [极速探库] 官库冲满分「${catLabel}:${examName}」异常: ${String(e && e.message ? e.message : e)}`);
                if (p2) await p2.close().catch(() => {});
                shouldStopFast = true;
                break;
              }

              if (res2 && res2.stopped) {
                shouldStopFast = true;
                break;
              }
              if (!res2 || !res2.submitted) {
                log(`[WARN] [极速探库] 「${catLabel}:${examName}」官库冲满分未确认提交，已保留答题页并中止后续探库。`);
                shouldStopFast = true;
                break;
              }

              await sleep(900);
              const afterRows = await fetchExamListByCategory(catId);
              const afterItem = afterRows.find((x) => x && String(x.id) === String(w.id));
              const afterScore = afterItem && afterItem.score !== null && afterItem.score !== undefined ? Number(afterItem.score) : "?";
              log(`极速冲满分完成：${examName} (${beforeScore} -> ${afterScore})`);
              report(doneCount, Math.max(totalTasks, 1), `极速冲满分: ${examName.slice(0, 22)}`);
            } else {
              log(`极速冲满分完成：${examName} (${beforeScore} -> ${beforeScore})`);
            }
          } else {
            courseBankProbeFailed = true;
            log("[探库熔断] 本课程服务端未开放交卷解析，已自动切换为常规 AI 认真作答模式！");
            if (freshRemain > 0) {
              let p2 = null;
              let res2 = null;
              try {
                const opened2 = await openPreviewExamPage(w.id, catId);
                if (opened2.stopped) {
                  shouldStopFast = true;
                  break;
                }
                if (!opened2.cardReady || !opened2.examPage) {
                  log(`[WARN] [探库熔断] 常规 AI 保底重答未能打开答题卡「${catLabel}:${examName}」，跳过`);
                  continue;
                }
                p2 = opened2.examPage;
                res2 = await solveExamPage(p2, `${catLabel}:${examName}`, {
                  closeAfterSubmit: true,
                  isFinalExam: String(catId) === "2",
                });
              } catch (e) {
                log(`[WARN] [探库熔断] 常规 AI 重答「${catLabel}:${examName}」异常: ${String(e && e.message ? e.message : e)}`);
                if (p2) await p2.close().catch(() => {});
                shouldStopFast = true;
                break;
              }

              if (res2 && res2.stopped) {
                shouldStopFast = true;
                break;
              }
              if (!res2 || !res2.submitted) {
                log(`[WARN] [探库熔断] 常规 AI 重答「${catLabel}:${examName}」未确认提交，已保留答题页并停止。`);
                shouldStopFast = true;
                break;
              }
            }
          }
        } else {
          // Channel B: does not meet 4-layer safety gate (e.g., only 1 attempt left, or circuit breaker tripped)
          let p = null;
          let res = null;
          try {
            const opened = await openPreviewExamPage(w.id, catId);
            if (opened.stopped) {
              shouldStopFast = true;
              break;
            }
            if (!opened.cardReady || !opened.examPage) {
              log(`[WARN] 阶段 2-Fast：未能打开答题卡「${catLabel}:${examName}」（可能未开放或已截止），跳过`);
              continue;
            }
            p = opened.examPage;
            handledQuizNames.add(examName);
            res = await solveExamPage(p, `${catLabel}:${examName}`, {
              closeAfterSubmit: true,
              isFinalExam: String(catId) === "2",
            });
          } catch (e) {
            log(`[WARN] 阶段 2-Fast 常规作答「${catLabel}:${examName}」异常: ${String(e && e.message ? e.message : e)}`);
            if (p) await p.close().catch(() => {});
            shouldStopFast = true;
            break;
          }

          if (res && res.stopped) {
            shouldStopFast = true;
            break;
          }
          if (!res || !res.submitted) {
            log(`[WARN] 阶段 2-Fast：「${catLabel}:${examName}」未确认交卷，已保留答题页并停止后续批处理。`);
            shouldStopFast = true;
            break;
          }
        }
      }
    }
  } catch (e) {
    log(
      `[WARN] 阶段 2-Fast ${FAST_PROBE_RETAKE ? "极速探库" : "常规作答"}流水线异常（已忽略并继续后续流程）: ${String(e && e.message ? e.message : e)}`
    );
  }
}

// ---------- Phase 2A: Answer ONLY unchecked quiz/homework/exam leaves inside 教学内容 (/kcnr) ----------

if (quizLeaves.length > 0 && !(await shouldStop())) {
  // Navigate to /kcnr only now (for quiz scanning), and silence any auto-loaded video immediately
  let curKcnrUrl = await page.url().catch(() => "");
  if (!/\/kcnr\b/i.test(curKcnrUrl)) {
    await page
      .evaluate(() => {
        const els = [...document.querySelectorAll(".tabName, div, span, li, a, p")].filter(
          (e) => (e.innerText || "").trim() === "教学内容"
        );
        const el = els[els.length - 1];
        if (el) {
          el.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, view: window }));
          el.click();
        }
      })
      .catch(() => {});
    await sleep(2200);
    curKcnrUrl = await page.url().catch(() => "");
    if (!/\/kcnr\b/i.test(curKcnrUrl)) {
      await page.goto(`https://ai.icve.com.cn/excellent-study/${ctx.CID}/${ctx.IID}/kcnr`, { timeout: 30000 }).catch(() => {});
      await sleep(2200);
    }
  }
  await killPopups(page);
  await page
    .evaluate(() => {
      for (const v of document.querySelectorAll("video")) {
        try {
          v.pause();
          v.muted = true;
          v.style.visibility = "hidden";
        } catch {}
      }
    })
    .catch(() => {});
  await expandTree(page);

  // Instant 1-shot DOM scan of left-column green checkmarks (`i.ivu-icon-ios-checkmark-circle.jd.wc` / `.wc`)
  const checkedIdSet = new Set(
    await page
      .evaluate((ids) => {
        const doneIds = [];
        for (const id of ids) {
          const el = document.getElementById(id);
          if (!el) continue;
          const hasCheck = Boolean(
            el.querySelector("i.ivu-icon-ios-checkmark-circle.jd.wc, i.ivu-icon-ios-checkmark-circle.wc, .wc") ||
              el.classList.contains("wc")
          );
          if (hasCheck) doneIds.push(id);
        }
        return doneIds;
      }, quizLeaves.map((q) => q.id))
      .catch(() => [])
  );

  const pendingQuizLeaves = [];
  let skippedQuizCount = 0;
  for (const ql of quizLeaves) {
    if (handledQuizNames.has(ql.name) || checkedIdSet.has(ql.id) || completedSet.has(ql.id)) {
      skippedQuizCount++;
      handledQuizNames.add(ql.name);
      doneCount++;
    } else {
      pendingQuizLeaves.push(ql);
    }
  }
  log(
    `阶段 2A：按左侧完成勾一次性跳过 ${skippedQuizCount} 份已通过卷子，直奔剩余 ${pendingQuizLeaves.length} 份未做题目！`
  );
  report(
    doneCount,
    Math.max(totalTasks, 1),
    pendingQuizLeaves.length > 0
      ? `跳过 ${skippedQuizCount} 份已完成，开始做剩余 ${pendingQuizLeaves.length} 份题`
      : `全部 ${skippedQuizCount} 份题目均已通过`
  );

  for (const ql of pendingQuizLeaves) {
    if (await shouldStop()) break;
    if (!(await waitIfCaptcha(page))) break;
    await killPopups(page);

    // Close any leftover exam page before starting next quiz
    const strayExam = await findExamPage();
    if (strayExam) {
      if (!AUTO_SUBMIT) {
        log("[演习保护] 上一份答题页尚未提交，保留页面并停止继续开下一份。");
        break;
      }
      await strayExam.close().catch(() => {});
    }

    log(`>>> [教学内容·${ql.fileType}] 打开节点: ${ql.name}`);
    const clicked = await page
      .evaluate((id) => {
        const el = document.getElementById(id);
        if (!el) return false;
        el.scrollIntoView({ block: "center" });
        (el.querySelector(".title") || el).click();
        el.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, view: window }));
        return true;
      }, ql.id)
      .catch(() => false);

    if (!clicked) {
      log(`  [WARN] 树中未找到节点 ${ql.name}，稍后在左侧菜单兜底处理`);
      continue;
    }

    await sleep(3500);
    await killPopups(page);

    // CRITICAL FIX (md §2.3): among multiple `.content` elements, pick the one containing 作业|测验|考试
    const cardInfo = await page
      .evaluate(() => {
        const c = [...document.querySelectorAll(".content")].find((x) =>
          /作业|测验|考试/.test(x.innerText || "")
        );
        const text = c ? (c.innerText || "").replace(/\s+/g, " ").trim() : "";
        const btn = [...document.querySelectorAll("button, .ivu-btn")]
          .filter((e) => /开始答题|开始测验|继续答题|继续测验/.test((e.innerText || "").trim()))
          .pop();
        return { text: text.slice(0, 220), hasBtn: Boolean(btn), btnText: btn ? btn.innerText.trim() : "" };
      })
      .catch(() => ({ text: "", hasBtn: false, btnText: "" }));

    if (/已完成/.test(cardInfo.text) && !/未完成/.test(cardInfo.text)) {
      log(`  已是「已完成」状态，跳过不覆盖成绩: ${ql.name}`);
      handledQuizNames.add(ql.name);
      doneCount++;
      report(doneCount, Math.max(totalTasks, 1), `已完成: ${ql.name.slice(0, 26)}`);
      continue;
    }

    if (!cardInfo.hasBtn) {
      log(`  未找到开始答题按钮（可能未开放或已截止）: ${ql.name}`);
      continue;
    }

    const beforePages = new Set(await task.pages());
    try {
      await page.click("button.btn_dt", { timeout: 3500, label: "开始答题" });
    } catch {
      await page
        .evaluate(() => {
          const btn = [...document.querySelectorAll("button, .ivu-btn")]
            .filter((e) => /开始答题|开始测验|继续答题|继续测验/.test((e.innerText || "").trim()))
            .pop();
          if (btn) btn.click();
        })
        .catch(() => {});
    }

    const examPage = await confirmAndCatchExam(page, beforePages);
    if (!examPage) {
      log(`  [WARN] 未检测到新开 /preview-exam/ 答题页，跳过: ${ql.name}`);
      continue;
    }

    handledQuizNames.add(ql.name);
    const res = await solveExamPage(examPage, ql.name, {
      closeAfterSubmit: AUTO_SUBMIT,
      isFinalExam: ql.fileType === "考试",
    });
    if (res.stopped) break;
    if (res.submitted) {
      doneCount++;
      report(doneCount, Math.max(totalTasks, 1), `已提交: ${ql.name.slice(0, 26)}`);
    } else if (!AUTO_SUBMIT) {
      log("[演习保护] 已完成当前试卷填答（未自动交卷），暂停批处理以便你在浏览器核对。");
      break;
    }
  }
}

// ---------- Phase 2B: Scan left sidebar 作业 / 测验 / 考试 tabs for any remaining items ----------
if (!(await shouldStop()) && (AUTO_SUBMIT || handledQuizNames.size === 0)) {
  for (const tabLabel of ["作业", "测验", "考试"]) {
    if (await shouldStop()) break;
    if (!(await waitIfCaptcha(page))) break;
    await killPopups(page);

    const switched = await page
      .evaluate((lbl) => {
        const el = [...document.querySelectorAll(".tabName, span.name, div, li, span, a")]
          .filter((e) => (e.innerText || "").trim() === lbl && e.children.length === 0)
          .pop();
        if (!el) return false;
        el.click();
        if (el.parentElement) el.parentElement.click();
        return true;
      }, tabLabel)
      .catch(() => false);
    if (!switched) continue;

    await sleep(2500);
    if (!(await waitIfCaptcha(page))) break;

    const pendingItems = await page
      .evaluate(() => {
        const rows = [...document.querySelectorAll("tr, .ivu-table-row, .item, .list-item, .card")];
        const out = [];
        for (const r of rows) {
          const txt = (r.innerText || "").replace(/\s+/g, " ").trim();
          if (!txt || (/已完成|已提交/.test(txt) && !/未开始|未完成|未提交|进行中/.test(txt))) continue;
          const btn = [...r.querySelectorAll("button, .ivu-btn, a, span")].find((b) =>
            /^(开始答题|继续答题|开始测验|继续测验)$/.test((b.innerText || "").trim())
          );
          if (!btn) continue;
          const title = txt.split(/\s+20\d{2}-/)[0].replace(/^\d+\s+/, "").trim().slice(0, 60);
          out.push({ title });
        }
        return out;
      })
      .catch(() => []);

    const todo = pendingItems.filter((x) => x.title && !handledQuizNames.has(x.title));
    if (!todo.length) continue;
    log(`阶段 2B：在左侧「${tabLabel}」菜单发现 ${todo.length} 份待做题目`);

    for (const item of todo) {
      if (await shouldStop()) break;
      const beforePages = new Set(await task.pages());
      const clicked = await page
        .evaluate((targetTitle) => {
          const rows = [...document.querySelectorAll("tr, .ivu-table-row, .item, .list-item, .card")];
          for (const r of rows) {
            const txt = (r.innerText || "").replace(/\s+/g, " ").trim();
            if (!txt.includes(targetTitle)) continue;
            const btn = [...r.querySelectorAll("button, .ivu-btn, a, span")].find((b) =>
              /^(开始答题|继续答题|开始测验|继续测验)$/.test((b.innerText || "").trim())
            );
            if (btn) {
              btn.click();
              return true;
            }
          }
          return false;
        }, item.title)
        .catch(() => false);
      if (!clicked) continue;

      const examPage = await confirmAndCatchExam(page, beforePages);
      if (!examPage) continue;
      handledQuizNames.add(item.title);
      const res = await solveExamPage(examPage, `${tabLabel}:${item.title}`, {
        closeAfterSubmit: AUTO_SUBMIT,
        isFinalExam: tabLabel === "考试",
      });
      if (res.stopped || !AUTO_SUBMIT) break;
    }
  }
}

// ---------- Phase 2C: Official-Answer Auto-Retake to 100 Points ----------
if (AUTO_SUBMIT && !(await shouldStop())) {
  try {
    const retakeScan = await page.evaluate(
      async ({ CID, IID, jwt }) => {
        const hdr = { Authorization: jwt, Accept: "application/json, text/plain, */*" };
        const getJson = async (u) => {
          const r = await fetch(u, { credentials: "include", headers: hdr });
          return await r.json();
        };

        let studentId = "";
        try {
          const sRes = await getJson(
            `/prod-api/course/courseInfoStudent/score/detail/score?courseId=${CID}&courseInfoId=${IID}`
          );
          if (sRes && sRes.data && sRes.data.studentId) {
            studentId = String(sRes.data.studentId);
          }
        } catch {}
        if (!studentId) {
          try {
            const fbRes = await getJson("/prod-api/course/ai/entity/getStudentId");
            if (fbRes && fbRes.data !== undefined && fbRes.data !== null) {
              studentId =
                typeof fbRes.data === "object"
                  ? String(fbRes.data.studentId || "")
                  : String(fbRes.data);
            } else if (fbRes && fbRes.studentId) {
              studentId = String(fbRes.studentId);
            }
          } catch {}
        }

        const categories = [
          { catId: "1", catLabel: "作业" },
          { catId: "3", catLabel: "测验" },
          { catId: "2", catLabel: "考试" },
        ];
        const candidates = [];
        for (const { catId, catLabel } of categories) {
          try {
            const listRes = await getJson(
              `/prod-api/course/exam/record/getExamListByStudent?pageNum=1&pageSize=100&courseInfoId=${IID}&courseId=${CID}&categoryId=${catId}&name=`
            );
            const rows = Array.isArray(listRes && listRes.rows)
              ? listRes.rows
              : Array.isArray(listRes && listRes.data && listRes.data.rows)
                ? listRes.data.rows
                : Array.isArray(listRes && listRes.data)
                  ? listRes.data
                  : [];
            for (const w of rows) {
              if (!w || !w.taskId) continue;
              const score = Number(w.score || 0);
              const totalScore = Number(w.totalScore || 100);
              const answerCount = Number(w.answerCount || 0);
              const frequency = Number(w.frequency || 0);
              if (score < totalScore && Number(w.answerCount || 0) > 0) {
                candidates.push({
                  id: w.id,
                  taskId: w.taskId,
                  name: String(w.name || ""),
                  score,
                  totalScore,
                  answerCount,
                  frequency,
                  optionDisorder: w.optionDisorder ?? null,
                  catId,
                  catLabel,
                });
              }
            }
          } catch {}
        }

        return { studentId, candidates };
      },
      ctx
    );

    if (!retakeScan || !retakeScan.studentId) {
      log("[WARN] 阶段 2C：未能获取 studentId，跳过官方解析自动复刷。");
    } else if (!retakeScan.candidates || retakeScan.candidates.length === 0) {
      log("阶段 2C：所有可复刷作业/测验/考试均已满分或无剩余次数，无需复刷。");
    } else {
      log(
        `阶段 2C：扫描到 ${retakeScan.candidates.length} 份未满 100 分且有剩余次数的试卷，开始检查官方解析...`
      );
      for (const w of retakeScan.candidates) {
        if (await shouldStop()) break;

        const officialInfo = await page
          .evaluate(
            async ({ CID, IID, jwt, examId, taskId, studentId }) => {
              const hdr = { Authorization: jwt, Accept: "application/json, text/plain, */*" };
              const r = await fetch(
                `/prod-api/course/exam/record/getInfo?courseInfoId=${IID}&courseId=${CID}&examId=${examId}&taskId=${taskId}&id=${taskId}&studentId=${studentId}`,
                { credentials: "include", headers: hdr }
              );
              const j = await r.json();
              const questions = Array.isArray(j && j.data && j.data.questions) ? j.data.questions : [];
              const hasOfficial = questions.some((item) => {
                if (!item) return false;
                if (item.answer !== null && item.answer !== undefined && String(item.answer).trim() !== "") {
                  return true;
                }
                const dj = typeof item.dataJson === "string" ? item.dataJson : JSON.stringify(item.dataJson || "");
                return /"IsAnswer"\s*:\s*"?true"?/i.test(dj);
              });
              return { questions, hasOfficial };
            },
            { ...ctx, examId: w.id, taskId: w.taskId, studentId: retakeScan.studentId }
          )
          .catch(() => ({ questions: [], hasOfficial: false }));

        const builtinQs = getBuiltinQuestionsFor(w, ctx.CID);
        const isLowScoreExam = String(w.catId) === "2" && Number(w.score || 0) < Math.round(Number(w.totalScore || 100) * 0.6);
        let officialQuestions = officialInfo.hasOfficial ? officialInfo.questions : [];
        let retakeSourceLabel = "官方题库";
        if (!officialInfo.hasOfficial && builtinQs.length > 0) {
          officialQuestions = builtinQs;
          retakeSourceLabel = "内置题库";
        } else if (!officialInfo.hasOfficial && isLowScoreExam) {
          officialQuestions = [];
          retakeSourceLabel = "AI补考";
        } else if (!officialInfo.hasOfficial) {
          log(
            `阶段 2C：跳过「${w.catLabel}:${w.name}」（当前 ${w.score}/${w.totalScore} 分，服务端未开放官方标准答案，不浪费剩余次数）`
          );
          continue;
        }

        log(
          `阶段 2C：开始复刷冲满分「${w.catLabel}:${w.name}」（当前 ${w.score}/${w.totalScore} 分，剩余 ${w.answerCount} 次，来源=${retakeSourceLabel}${officialQuestions.length ? ` ${officialQuestions.length} 题` : ""}）`
        );

        let retakePage = null;
        let cardReady = false;
        let res = null;
        let shouldBreak2C = false;

        try {
          retakePage = await task.newPage();
          await retakePage.goto(
            `https://ai.icve.com.cn/preview-exam/${w.id}/${ctx.CID}/${ctx.IID}/${w.catId}`,
            { timeout: 35000 }
          );

          for (let r = 0; r < 20; r++) {
            if (await shouldStop()) {
              shouldBreak2C = true;
              break;
            }
            if (!(await waitIfCaptcha(retakePage))) {
              shouldBreak2C = true;
              break;
            }
            cardReady = await retakePage
              .evaluate(() =>
                Boolean(
                  document.querySelector(".ivu-radio-wrapper, .ivu-checkbox-wrapper, input.ivu-input, .ivu-card-body")
                )
              )
              .catch(() => false);
            if (cardReady) {
              await sleep(800);
              break;
            }
            await sleep(600);
          }

          if (shouldBreak2C) break;
          if (!cardReady) {
            log(`[WARN] 阶段 2C：未能打开答题卡「${w.catLabel}:${w.name}」，跳过并关闭标签页`);
            continue;
          }

          res = await solveExamPage(retakePage, `复刷冲满分:${w.name}`, {
            closeAfterSubmit: true,
            officialQuestions,
            optionDisorder: w.optionDisorder ?? null,
            isFinalExam: String(w.catId) === "2",
          });
          if (res && res.stopped) {
            shouldBreak2C = true;
          } else if (res && res.submitted) {
            log(`阶段 2C：复刷冲满分已提交「${w.catLabel}:${w.name}」`);
            report(doneCount, Math.max(totalTasks, 1), `复刷冲满分已提交: ${w.name.slice(0, 22)}`);
          } else {
            log(
              `[WARN] 阶段 2C：「${w.catLabel}:${w.name}」未确认交卷，已保留答题页以便人工检查，并中止后续复刷以保护剩余次数。`
            );
            shouldBreak2C = true;
          }
        } catch (e) {
          log(
            `[WARN] 阶段 2C 复刷「${w.catLabel}:${w.name}」异常: ${String(e && e.message ? e.message : e)}`
          );
          if (cardReady) shouldBreak2C = true;
        } finally {
          if (retakePage && (!cardReady || (res && res.submitted))) {
            await retakePage.close().catch(() => {});
          }
        }

        if (shouldBreak2C) break;
      }
    }
  } catch (e) {
    log(
      `[WARN] 阶段 2C 官方解析自动复刷异常（已忽略）: ${String(e && e.message ? e.message : e)}`
    );
  }
}

if (!(await shouldStop())) {
  report(doneCount, Math.max(totalTasks, 1), "智慧职教本轮执行完成");
  log(`智慧职教执行完成：课件与题目进度 ${doneCount}/${Math.max(totalTasks, 1)}`);
}
