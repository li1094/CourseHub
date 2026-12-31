// Optimized Chaoxing Face-Bypass Worker (fixes blind waits, slow stop, stall recovery, atomic state)
const fs = await import("node:fs/promises");
const fsSync = await import("node:fs");
const crypto = await import("node:crypto");
const path = await import("node:path");
const { fileURLToPath } = await import("node:url");

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "..");
const JOB_FILE = path.join(ROOT, "data", "runtime", "chaoxing_face_opt.job.json");
const STATE_FILE = path.join(ROOT, "data", "chaoxing_face_state.json");

const job = JSON.parse(await fs.readFile(JOB_FILE, "utf8"));
const STOP_FLAG = job._stop_flag;
const LOG_FILE = String(job._log_file || "");
const SPACE_NAME = job.spaceName || "CourseHub统一空间";
const TARGET_SPEED = Math.max(1.0, Math.min(2.0, Number(job.speed || 2.0)));
const POLL_MS = Math.max(1500, Math.min(6000, Number(job.pollIntervalMs || 2500)));

const COURSE = {
  courseid: String(job.courseid || ""),
  clazzid: String(job.clazzid || ""),
  cpi: String(job.cpi || ""),
  puid: String(job.puid || ""),
};
const FACE_IMG = String(job.faceImg || "");

const UA_SALT = "ipL$TkeiEmfy1gTXb2XHrdLN0a@7c^vu";
const DEV_ID = "0123456789abcdef0123456789abcdef";
const APP_UA = (() => {
  const suffix = ` (device:M2012K11AC) Language/zh_CN com.chaoxing.mobile/ChaoXingStudy_3_7.0.2_android_phone_10993_264 (@Kalimdor)_${DEV_ID}`;
  const d = crypto.createHash("md5").update(suffix + UA_SALT, "utf8").digest("hex");
  return `Dalvik/2.1.0 (Linux; U; Android 13; M2012K11AC Build/TKQ1.220829.002) (schild:${d})${suffix}`;
})();

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const emitLine = (line) => {
  if (LOG_FILE) {
    try { fsSync.appendFileSync(LOG_FILE, line + "\n", "utf8"); return; } catch {}
  }
  console.log(line);
};
const log = (...a) => emitLine(a.map((x) => (typeof x === "string" ? x : JSON.stringify(x))).join(" "));
const report = (done, total, note) => emitLine(`PROGRESS:${done}/${total}|${note}`);
const shouldStop = async () => {
  try {
    await fs.stat(STOP_FLAG);
    return true;
  } catch {
    return false;
  }
};

async function saveStateAtomic(state) {
  const tmp = STATE_FILE + ".tmp";
  await fs.writeFile(tmp, JSON.stringify(state, null, 2), "utf8");
  await fs.rename(tmp, STATE_FILE);
}

const state = await (async () => {
  try {
    const o = JSON.parse(await fs.readFile(STATE_FILE, "utf8"));
    return { done: o.done || {}, tries: o.tries || {} };
  } catch {
    return { done: {}, tries: {} };
  }
})();

// Preload face photo once in memory instead of reading from disk every capture
const faceBaseBytes = await fs.readFile(FACE_IMG);
const faceMime =
  faceBaseBytes[0] === 0x89 && faceBaseBytes[1] === 0x50
    ? "image/png"
    : faceBaseBytes[0] === 0x42 && faceBaseBytes[1] === 0x4d
      ? "image/bmp"
      : faceBaseBytes[0] === 0x47 && faceBaseBytes[1] === 0x49
        ? "image/gif"
        : "image/jpeg";

const found = (await listTaskSpaces()).find((s) => s.name === SPACE_NAME);
let task;
if (!found) task = await taskSpace(SPACE_NAME);
else if (found.ownership === "user") task = await claimTaskSpace(found.id);
else if (found.ownership === "agentDelegatedToUser") task = await takeOverTaskSpace(found.id);
else task = await taskSpace(found.id);

const existing = await task.pages();
const pick = async (label) => existing.find((p) => p.label === label) ?? (await task.newPage());
const pPlay = await pick("p2");
const pList = await pick("p3");
const pForge = await pick("p4");
const pPan = await pick("p5");

const setAppUA = (p) =>
  p.cdp("Network.setUserAgentOverride", {
    userAgent: APP_UA,
    acceptLanguage: "zh-CN,zh;q=0.9",
    platform: "Linux armv8l",
  });

const chapterUrl = () =>
  `https://mooc2-ans.chaoxing.com/mooc2-ans/mycourse/studentcourse?courseid=${COURSE.courseid}&clazzid=${COURSE.clazzid}&cpi=${COURSE.cpi}&ut=s`;

async function waitUntil(fn, timeoutMs = 8000, stepMs = 350) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await shouldStop()) return false;
    try {
      const ok = await fn();
      if (ok) return true;
    } catch {}
    await sleep(stepMs);
  }
  return false;
}

async function listChapters(retry = 2) {
  let r = { chapters: [], doneCount: 0, totalCount: 0 };
  for (let attempt = 0; attempt <= retry; attempt++) {
    await pList.goto(chapterUrl(), { timeout: 35000 });
    await waitUntil(
      () => pList.evaluate(() => document.querySelectorAll(".chapter_item[onclick]").length > 0),
      6000,
      300
    );
    r = await pList.evaluate(() => {
      const chapters = [...document.querySelectorAll(".chapter_item[onclick]")]
        .map((e) => {
          const m = (e.getAttribute("onclick") || "").match(/toOld\('(\d+)',\s*'(\d+)'/);
          const pe = e.querySelector(".catalog_points_yi");
          return {
            title: (e.innerText || "").replace(/\s+/g, " ").trim(),
            kid: m ? m[2] : null,
            pending: pe ? parseInt((pe.innerText || "").trim(), 10) || 0 : 0,
          };
        })
        .filter((x) => x.kid);
      const pm = (document.body.innerText || "").replace(/\s+/g, " ").match(/(\d+)\/(\d+)/);
      return {
        chapters,
        doneCount: pm ? parseInt(pm[1], 10) : chapters.filter((c) => c.pending === 0).length,
        totalCount: pm ? parseInt(pm[2], 10) : chapters.length,
      };
    });
    const allZero = r.chapters.length > 0 && r.chapters.every((c) => c.pending === 0);
    if (allZero && r.doneCount < r.totalCount && attempt < retry) {
      log("目录尚未完全渲染，重试刷新...");
      await sleep(1200);
      continue;
    }
    break;
  }
  return r;
}

async function openChapter(kid) {
  for (let attempt = 0; attempt < 3; attempt++) {
    await pPlay.goto(chapterUrl(), { timeout: 35000 });
    const ready = await waitUntil(
      () => pPlay.evaluate(() => typeof toOld === "function"),
      5000,
      300
    );
    if (!ready) continue;
    await pPlay
      .evaluate(
        ({ cid, clz, k }) => {
          toOld(String(cid), String(k), String(clz), 0);
        },
        { cid: COURSE.courseid, clz: COURSE.clazzid, k: kid }
      )
      .catch(() => {});
    const entered = await waitUntil(
      async () => (await pPlay.url()).includes("studentstudy"),
      8000,
      350
    );
    if (entered) return true;
  }
  return false;
}

const readState = () =>
  pPlay.evaluate(() => {
    const f1 = document.querySelector("iframe#iframe");
    if (!f1 || !f1.contentDocument) return { stage: "no-cards" };
    const f2 = [...f1.contentDocument.querySelectorAll("iframe")].find((f) =>
      (f.src || "").includes("modules/video")
    );
    if (!f2 || !f2.contentDocument) return { stage: "no-video" };
    const v = f2.contentDocument.querySelector("video");
    const $q = (s) => {
      const el = document.querySelector(s);
      return el ? el.value : "";
    };
    const maskEl = document.querySelector(".maskDiv1");
    return {
      stage: "video",
      cur: v ? Math.round(v.currentTime) : null,
      dur: v ? Math.round(v.duration) : null,
      ended: v ? v.ended : null,
      paused: v ? v.paused : null,
      rate: v ? v.playbackRate : null,
      mask: maskEl ? getComputedStyle(maskEl).display !== "none" : false,
      ct: $q("#collectionTime"),
    };
  });

const nudgePlay = (seekKick = false) =>
  pPlay
    .evaluate(
      ({ rate, kick }) => {
        const f1 = document.querySelector("iframe#iframe");
        if (!f1 || !f1.contentDocument) return;
        const f2 = [...f1.contentDocument.querySelectorAll("iframe")].find((f) =>
          (f.src || "").includes("modules/video")
        );
        const v = f2 && f2.contentDocument && f2.contentDocument.querySelector("video");
        if (!v) return;
        v.muted = true;
        v.volume = 0;
        v.playbackRate = rate;
        if (kick && v.duration && v.currentTime < v.duration - 2) {
          v.currentTime = Math.min(v.duration - 1, v.currentTime + 0.5);
        }
        v.play().catch(() => {});
      },
      { rate: TARGET_SPEED, kick: seekKick }
    )
    .catch(() => {});

const liveParams = () =>
  pPlay
    .evaluate(() => {
      const $q = (s) => {
        const el = document.querySelector(s);
        return el ? el.value : "";
      };
      return {
        uuid: $q("#videouuid"),
        enc: $q("#videoqrcEnc"),
        clazzid: $q("#fcclazzIdQr"),
        courseid: $q("#fccourseIdQr"),
      };
    })
    .catch(() => null);

let panReady = false;
let forgeReady = false;
let panPuid = "";

async function uploadFace() {
  if (!panReady) {
    await pPan.goto("https://pan-yz.cldisk.com/pcuserpan/index", { timeout: 30000 }).catch(() => {});
    await sleep(600);
    let u = "";
    try {
      u = await pPan.url();
      panPuid = new URL(u).searchParams.get("_puid") || "";
    } catch {}
    panReady = u.includes("cldisk.com");
  }
  await setAppUA(pPan);
  const b64 = Buffer.concat([faceBaseBytes, crypto.randomBytes(96)]).toString("base64");
  const r = await pPan.evaluate(
    async ({ b, puid, mime }) => {
      const ck = (name) => {
        const m = (document.cookie || "").match(new RegExp("(?:^|;\\s*)" + name + "=(\\d+)"));
        return m ? m[1] : "";
      };
      const realPuid = puid || ck("_uid") || ck("UID");
      const bin = atob(b);
      const arr = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) arr[i] = bin.charCodeAt(i);
      const tok = await (await fetch("/api/token/uservalid", { credentials: "include" })).json();
      const fd = new FormData();
      if (realPuid) fd.append("puid", realPuid);
      fd.append("_token", tok._token);
      fd.append("file", new Blob([arr], { type: mime }), "face.jpg");
      const res = await fetch("/upload", { method: "POST", body: fd, credentials: "include" });
      const t = await res.text();
      let oid = "";
      try {
        oid = JSON.parse(t).objectId || "";
      } catch {}
      return { oid, raw: t.slice(0, 140), puid: realPuid };
    },
    { b: b64, puid: COURSE.puid || panPuid, mime: faceMime }
  );
  if (r.puid && !panPuid) panPuid = r.puid;
  if (!r.oid) throw new Error("上传人脸图失败: " + r.raw);
  return r.oid;
}

async function forgeWithRetry(live) {
  if (!live || !live.uuid || !live.enc) return false;
  for (let i = 1; i <= 3; i++) {
    try {
      const oid = await uploadFace();
      if (!forgeReady) {
        await pForge.goto("https://mooc1-api.chaoxing.com/", { timeout: 25000 }).catch(() => {});
        forgeReady = true;
      }
      await setAppUA(pForge);
      const body =
        `clazzId=${live.clazzid}&courseId=${live.courseid}&uuid=${live.uuid}&objectId=${oid}` +
        `&qrcEnc=${live.enc}&failCount=0&compareResult=0&liveDetectionStatus=1`;
      const res = await pForge.evaluate(async (b) => {
        const r = await fetch("/qr/updateqrstatus", {
          method: "POST",
          credentials: "include",
          headers: { "Content-Type": "application/x-www-form-urlencoded; charset=UTF-8" },
          body: b,
        });
        return (await r.text()).slice(0, 180);
      }, body);
      log("  [人脸采集] forge:", res);
      if (res.includes("通过")) return true;
    } catch (e) {
      log(`  [人脸采集] 第 ${i} 次重试失败: ${String(e.message || e).slice(0, 100)}`);
      forgeReady = false;
      panReady = false;
    }
    await sleep(1200);
  }
  return false;
}

async function waitServerOk() {
  let delay = 500;
  for (let i = 0; i < 10; i++) {
    if (await shouldStop()) return null;
    try {
      const raw = await pPlay.evaluate(async () => {
        const $q = (s) => {
          const el = document.querySelector(s);
          return el ? el.value : "";
        };
        const p = new URLSearchParams({
          uuid: $q("#videouuid"),
          enc: $q("#videoqrcEnc"),
          clazzid: $q("#fcclazzIdQr"),
          courseid: $q("#fccourseIdQr"),
          cpi: $q("#fccpiQr"),
          collectionTime: $q("#collectionTime"),
          mid: $q("#mid"),
          videoObjectId: $q("#chapterVideoObjectId"),
          videoRandomCollectTime: $q("#videoRandomCollectTime"),
          chapterId: $q("#fcchapterIdQr"),
        });
        const res = await fetch("/mooc-ans/qr/getqrstatus?" + p.toString(), { credentials: "include" });
        return (await res.text()).slice(0, 360);
      });
      const j = JSON.parse(raw);
      if (String(j.status) === "2" && String(j.compareResult) === "0") {
        return j.videoFaceCaptureSuccessEnc || "(ok)";
      }
    } catch {}
    await sleep(delay);
    delay = Math.min(2000, Math.round(delay * 1.6));
  }
  return null;
}

async function handleChapter(ch) {
  log(`== 进入章节: ${ch.title} (kid=${ch.kid})`);
  if (!(await openChapter(ch.kid))) return { ok: false, kind: "enter-failed" };

  let st = await readState();
  await waitUntil(async () => {
    st = await readState();
    return st.stage === "video";
  }, 9000, 600);

  if (st.stage === "no-cards") return { ok: false, kind: "no-cards" };
  if (st.stage === "no-video") {
    log("  文档类任务点，停留 2 秒自动完成");
    await sleep(2000);
    return { ok: true, kind: "doc" };
  }

  try {
    await pPlay.click(".vjs-big-play-button", { timeout: 2500 });
  } catch {}
  await nudgePlay(false);

  let lastCur = -1;
  let idle = 0;
  let pausedN = 0;
  let forged = 0;
  let seenCur = -1;
  let seenDur = 0;

  for (let guard = 0; guard < 2400; guard++) {
    if (await shouldStop()) return { ok: false, kind: "stopped" };
    await sleep(POLL_MS);
    st = await readState();

    if (st.stage !== "video") {
      const okGone = seenDur > 0 && seenCur >= seenDur - 5;
      return { ok: okGone, kind: "gone", cur: seenCur, dur: seenDur };
    }
    if (st.dur) {
      seenDur = st.dur;
      seenCur = st.cur;
    }
    if (st.ended || (seenDur > 0 && seenCur >= seenDur - 1)) {
      log(`  播完 | 本节自动过人脸 ${forged} 次`);
      return { ok: true, kind: "video", forged };
    }

    if (st.rate != null && Math.abs(st.rate - TARGET_SPEED) > 0.05) {
      await nudgePlay(false);
    }

    if (st.mask) {
      log(`  检测到人脸采集弹窗 (t=${st.ct})，开始自动通过...`);
      const live = await liveParams();
      if (await forgeWithRetry(live)) {
        const enc = await waitServerOk();
        if (enc) {
          forged++;
          log("  人脸采集已通过服务端确认");
        }
      }
      await sleep(800);
      await nudgePlay(false);
      lastCur = -1;
      idle = 0;
      continue;
    }

    if (st.cur !== lastCur) {
      lastCur = st.cur;
      idle = 0;
    } else {
      idle++;
    }

    if (st.paused) {
      pausedN++;
      await nudgePlay(pausedN >= 3);
      if (pausedN >= 8) return { ok: false, kind: "paused-stuck", cur: st.cur, dur: st.dur };
    } else {
      pausedN = 0;
    }

    if (idle >= 10) {
      log(`  进度停滞 (cur=${st.cur}/${st.dur})，尝试 seek 唤醒...`);
      await nudgePlay(true);
      if (idle >= 18) return { ok: false, kind: "stuck", cur: st.cur, dur: st.dur };
    }
  }
  return { ok: false, kind: "timeout" };
}

let { chapters, doneCount, totalCount } = await listChapters();
report(doneCount, totalCount, `共 ${chapters.length} 节，待完成 ${chapters.filter((c) => c.pending > 0).length} 节`);

const shouldSkip = (c) => c.pending === 0 || (state.tries[c.kid] || 0) >= 2;

for (let round = 0; round < 400; round++) {
  if (await shouldStop()) break;
  const ch = chapters.find((c) => !shouldSkip(c));
  if (!ch) break;

  report(doneCount, totalCount, `正在刷: ${ch.title}`);
  let res;
  try {
    res = await handleChapter(ch);
  } catch (e) {
    res = { ok: false, err: String(e.message || e).slice(0, 120) };
  }
  log(`结果: ${ch.title} => ${JSON.stringify(res)}`);
  if (res.kind === "stopped") break;

  ({ chapters, doneCount, totalCount } = await listChapters());
  const after = chapters.find((c) => c.kid === ch.kid);
  if (after && after.pending === 0) {
    state.done[ch.kid] = res.kind || "ok";
    delete state.tries[ch.kid];
  } else {
    state.tries[ch.kid] = (state.tries[ch.kid] || 0) + 1;
  }
  await saveStateAtomic(state);
  report(doneCount, totalCount, `${ch.title} ${after && after.pending === 0 ? "已完成" : "待重试"}`);
}

log("学习通刷脸跳过版执行结束");
