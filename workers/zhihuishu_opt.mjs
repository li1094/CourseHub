// Optimized Zhihuishu (智慧树) Worker on unified ego-lite browser
// Fixes original Selenium bugs: 10-thread driver race, CPU-spinning captcha loop, msedgedriver version mismatch
const fs = await import("node:fs/promises");
const fsSync = await import("node:fs");
const path = await import("node:path");
const { fileURLToPath } = await import("node:url");

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "..");
const JOB_FILE = path.join(ROOT, "data", "runtime", "zhihuishu_opt.job.json");

const job = JSON.parse(await fs.readFile(JOB_FILE, "utf8"));
const STOP_FLAG = job._stop_flag;
const LOG_FILE = String(job._log_file || "");
const SPACE = job.spaceName || "CourseHub统一空间";
const SPEED = Number(job.speed || 1.5);
const HABIT_LIMIT = Boolean(job.habitLimit);
const HABIT_MAX = Math.max(1, Number(job.habitMaxVideos || 5));
const AUTO_QUIZ = Boolean(job.autoPopupQuiz);
const MUTE = Boolean(job.mute);
const SELECTED_COURSE_INDEX = Math.max(0, Number(job.selectedCourseIndex ?? 0));
const SELECTED_COURSE_NAME = String(job.selectedCourseName || "").trim();

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const emitLine = (line) => {
  if (LOG_FILE) {
    try { fsSync.appendFileSync(LOG_FILE, line + "\n", "utf8"); return; } catch {}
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

const found = (await listTaskSpaces()).find((s) => s.name === SPACE);
let task;
if (!found) task = await taskSpace(SPACE);
else if (found.ownership === "user") task = await claimTaskSpace(found.id);
else if (found.ownership === "agentDelegatedToUser") task = await takeOverTaskSpace(found.id);
else task = await taskSpace(found.id);

const pages = await task.pages();
let page = null;
for (const p of pages) {
  const u = await p.url().catch(() => "");
  if (/zhihuishu\.com/i.test(u)) {
    page = p;
    break;
  }
}
if (!page) {
  page = pages[0] ?? (await task.newPage());
  await page.goto(job.courseUrl || "https://onlineweb.zhihuishu.com/onlinestuh5", { timeout: 35000 });
  await sleep(2500);
  const needLogin = await page
    .evaluate(() => /passport\.zhihuishu\.com|\/login/i.test(location.href || ""))
    .catch(() => false);
  if (needLogin) {
    log("已打开智慧树页面，请登录后进入目标课程播放页，再点击「开始运行」。");
    process.exit(0);
  }
}

// Single-shot DOM scan replaces original 10-thread Selenium race condition
async function scanVideos() {
  return await page.evaluate(() => {
    const items = [...document.querySelectorAll(".clearfix.video")];
    return items.map((el, idx) => {
      const titleEl = el.querySelector(".catalogue_title");
      const doneEl = el.querySelector("b.fl.time_icofinish");
      return {
        index: idx,
        title: titleEl ? titleEl.innerText.trim() : `视频 #${idx + 1}`,
        done: Boolean(doneEl),
      };
    });
  });
}

async function solvePopupQuiz() {
  return await page.evaluate(async () => {
    const hasDialog =
      document.getElementsByClassName("topic-item").length > 0 ||
      Boolean(document.querySelector("#playTopic-dialog"));
    if (!hasDialog) return false;
    const opts = [...document.getElementsByClassName("topic-item")];
    for (const opt of opts) {
      if (document.querySelector(".iconfont.iconzhengque1")) break;
      opt.click();
      await new Promise((r) => setTimeout(r, 450));
    }
    const closeBtn = document.querySelector("#playTopic-dialog .btn, #playTopic-dialog button, .iconfont.iconguanbi");
    if (closeBtn) closeBtn.click();
    return true;
  });
}

async function enforcePlayback() {
  await page.evaluate(
    ({ speed, mute }) => {
      const v = document.querySelector("video");
      if (!v) return;
      if (mute) {
        v.muted = true;
        v.volume = 0;
      }
      if (Math.abs(v.playbackRate - speed) > 0.05) {
        v.playbackRate = speed;
      }
      if (v.paused && !v.ended) {
        v.play().catch(() => {});
      }
    },
    { speed: SPEED, mute: MUTE }
  );
}

let list = await scanVideos();
if (!list.length) {
  const clickedCourse = await page
    .evaluate(
      ({ targetIdx, targetName }) => {
        const cards = [...document.querySelectorAll(".item-left-course")];
        if (!cards.length) return { clicked: false, count: 0 };
        const safeIdx = targetIdx >= 0 && targetIdx < cards.length ? targetIdx : 0;
        const card = cards[safeIdx];
        const trigger =
          card.querySelector(".courseName, .course-name, a, img") || card;
        trigger.click();
        return {
          clicked: true,
          count: cards.length,
          pickedIndex: safeIdx,
          pickedName: targetName || (card.innerText || "").split(/\r?\n/).map((s) => s.trim()).filter(Boolean)[0] || "",
        };
      },
      { targetIdx: SELECTED_COURSE_INDEX, targetName: SELECTED_COURSE_NAME }
    )
    .catch(() => ({ clicked: false, count: 0 }));

  if (clickedCourse.clicked) {
    log(
      `检测到智慧树课程列表页（共 ${clickedCourse.count} 门课），已自动点击第 ${clickedCourse.pickedIndex + 1} 门课: ${clickedCourse.pickedName || "选中课程"}`
    );
    await sleep(3500);
    const latestPages = await task.pages();
    for (let i = latestPages.length - 1; i >= 0; i--) {
      const candidate = latestPages[i];
      const u = await candidate.url().catch(() => "");
      if (/videoStudy|studyvideo|zhihuishu\.com/i.test(u)) {
        const count = await candidate
          .evaluate(() => document.querySelectorAll(".clearfix.video").length)
          .catch(() => 0);
        if (count > 0) {
          page = candidate;
          break;
        }
      }
    }
    list = await scanVideos();
    if (!list.length) {
      await sleep(2500);
      list = await scanVideos();
    }
  }
}
if (!list.length) {
  log("当前智慧树页面未检测到视频目录（.clearfix.video），请先点进具体课程的视频学习页。");
  process.exit(0);
}

let doneCount = list.filter((x) => x.done).length;
const totalCount = list.length;
let watchedInSession = 0;
log(`扫描到 ${totalCount} 节视频，已完成 ${doneCount} 节，待看 ${totalCount - doneCount} 节`);
report(doneCount, totalCount, `准备播放 (倍速 ${SPEED}x)`);

for (const item of list) {
  if (await shouldStop()) break;
  if (item.done) continue;
  if (HABIT_LIMIT && watchedInSession >= HABIT_MAX) {
    log(`已达到习惯分限制 (${HABIT_MAX} 节)，自动停止。`);
    break;
  }

  log(`== 切换视频 [${item.index + 1}/${totalCount}]: ${item.title}`);
  report(doneCount, totalCount, `正在看: ${item.title}`);
  await page.evaluate((idx) => {
    const items = document.querySelectorAll(".clearfix.video");
    if (items[idx]) items[idx].click();
  }, item.index);
  await sleep(1500);
  await enforcePlayback();

  let stall = 0;
  let lastCur = -1;
  while (true) {
    if (await shouldStop()) break;

    // Unified single-loop captcha + popup + video monitor (zero CPU spin)
    const status = await page.evaluate(() => {
      const captcha = Boolean(document.querySelector(".yidun_bg-img"));
      const quiz =
        document.getElementsByClassName("topic-item").length > 0 ||
        Boolean(document.querySelector("#playTopic-dialog"));
      const v = document.querySelector("video");
      return {
        captcha,
        quiz,
        cur: v ? Math.floor(v.currentTime) : -1,
        dur: v ? Math.floor(v.duration || 0) : 0,
        paused: v ? v.paused : true,
        ended: v ? v.ended : false,
      };
    });

    if (status.captcha) {
      log("[提示] 检测到易盾滑块验证码，请在浏览器中划一下（脚本每 3 秒自动恢复）...");
      await sleep(3000);
      continue;
    }

    if (status.quiz && AUTO_QUIZ) {
      log("  检测到视频弹题，自动作答...");
      await solvePopupQuiz();
      await sleep(800);
      await enforcePlayback();
      continue;
    }

    if (status.ended || (status.dur > 0 && status.cur >= status.dur - 1)) {
      log(`  视频完成: ${item.title}`);
      doneCount++;
      watchedInSession++;
      report(doneCount, totalCount, `已完成: ${item.title}`);
      break;
    }

    if (status.paused) {
      await enforcePlayback();
    }
    if (status.cur === lastCur) {
      stall++;
      if (stall >= 6) {
        log("  进度停滞，尝试恢复播放...");
        await enforcePlayback();
        stall = 0;
      }
    } else {
      stall = 0;
      lastCur = status.cur;
    }

    await sleep(2200);
  }
}

log("智慧树优化刷课模块执行结束");
