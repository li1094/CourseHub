// Unified ego-lite helper: open login page or fetch Chaoxing course list
const fs = await import("node:fs/promises");
const path = await import("node:path");
const { fileURLToPath } = await import("node:url");

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "..");
const JOB_FILE = path.join(ROOT, "data", "runtime", "ego_open_login.job.json");

const job = JSON.parse(await fs.readFile(JOB_FILE, "utf8"));
const SPACE = job.spaceName || "CourseHub统一空间";

async function getSpace() {
  const found = (await listTaskSpaces()).find((s) => s.name === SPACE);
  if (!found) return await taskSpace(SPACE);
  if (found.ownership === "user") return await claimTaskSpace(found.id);
  if (found.ownership === "agentDelegatedToUser") return await takeOverTaskSpace(found.id);
  return await taskSpace(found.id);
}

try {
  const task = await getSpace();
  const pages = await task.pages();
  const getDefaultPage = async () => pages.find((x) => x.label === "p1") ?? (await task.newPage());

  if (job.action === "list_chaoxing_courses") {
    const p = await getDefaultPage();
    const out = { ok: false, courses: [], error: "" };
    await p.goto(
      "https://mooc1.chaoxing.com/visit/courselistdata?courseType=1&courseFolderId=0&baseEducation=0&superstarClass=0",
      { timeout: 35000 }
    );
    await p.waitForTimeout(1800);
    const loggedIn = await p.evaluate(
      () => !/passport|login/i.test(location.href) && !/请登录|登录后/.test(document.body.innerText || "")
    );
    if (!loggedIn) {
      out.error = "未检测到学习通登录态，请先点击「打开浏览器登录」";
    } else {
      const list = await p.evaluate(() =>
        [...document.querySelectorAll('a[href*="stucoursemiddle"]')]
          .map((a) => {
            try {
              const u = new URL(a.href, location.href);
              return {
                name: (a.innerText || "").replace(/\s+/g, " ").trim(),
                courseid: u.searchParams.get("courseid") || "",
                clazzid: u.searchParams.get("clazzid") || "",
                cpi: u.searchParams.get("cpi") || "",
              };
            } catch {
              return null;
            }
          })
          .filter((x) => x && x.courseid && x.clazzid && x.name)
      );
      const seen = new Set();
      out.courses = list.filter((c) => {
        const k = `${c.courseid}|${c.clazzid}`;
        if (seen.has(k)) return false;
        seen.add(k);
        return true;
      });
      out.ok = out.courses.length > 0;
      if (!out.ok) out.error = "课程列表为空";
    }
    const outFile = path.join(ROOT, "data", "runtime", "chaoxing_courses.json");
    await fs.writeFile(outFile, JSON.stringify(out, null, 2), "utf8");
    console.log("COURSES_DONE:" + out.courses.length + (out.error ? " ERR:" + out.error : ""));
  } else if (job.action === "list_icve_courses") {
    const out = { ok: false, courses: [], error: "" };
    let p_icve = null;
    for (const pg of pages) {
      const u = await pg.url().catch(() => "");
      if (/icve\.com\.cn/i.test(u)) {
        p_icve = pg;
        break;
      }
    }
    if (!p_icve) {
      p_icve = await task.newPage();
    }

    await p_icve.goto("https://ai.icve.com.cn/app/my-excellent-home", { timeout: 35000 });
    await p_icve.waitForTimeout(2500);
    for (let w = 0; w < 6; w++) {
      const ready = await p_icve
        .evaluate(() => document.querySelectorAll(".course-card").length > 0)
        .catch(() => false);
      if (ready) break;
      await p_icve.waitForTimeout(600);
    }

    const loggedIn = await p_icve.evaluate(() => {
      const href = location.href || "";
      if (/login|passport|auth|cas/i.test(href)) return false;
      const text = document.body.innerText || "";
      if (/账号登录|手机号登录|统一身份认证|请先登录/.test(text) && !/我的课程|学习中心/.test(text)) {
        return false;
      }
      return true;
    });
    if (!loggedIn) {
      out.error = "未检测到智慧职教登录态，请先点击「打开浏览器登录」";
    } else {
      const list = await p_icve.evaluate(() => {
        const results = [];
        const cards = [...document.querySelectorAll(".course-card")];
        cards.forEach((card, idx) => {
          const name = (card.querySelector(".course-name")?.innerText || "").replace(/\s+/g, " ").trim();
          if (!name || name.length < 2) return;
          const rawText = (card.innerText || "").replace(/\s+/g, " ").trim();
          const progMatch = rawText.match(/\d+(?:\.\d+)?%/) || rawText.match(/(?:学习进度|进度)[:：\s]*([^\s]+)/);
          const progress = progMatch ? progMatch[0] : "";

          const link = card.querySelector("a[href]") || card.closest("a[href]");
          let url = "";
          let courseId =
            card.getAttribute("data-course-id") ||
            card.getAttribute("data-courseid") ||
            card.dataset?.courseId ||
            "";
          let courseInfoId =
            card.getAttribute("data-course-info-id") ||
            card.getAttribute("data-courseinfoid") ||
            card.dataset?.courseInfoId ||
            "";
          if (link) {
            try {
              const u = new URL(link.getAttribute("href") || link.href || "", location.href);
              url = u.href;
              courseId = courseId || u.searchParams.get("courseId") || u.searchParams.get("courseid") || "";
              courseInfoId =
                courseInfoId || u.searchParams.get("courseInfoId") || u.searchParams.get("courseinfoid") || "";
            } catch {}
          }
          if (!courseId) courseId = `card-${idx}`;
          results.push({
            name,
            progress,
            courseId: String(courseId),
            courseInfoId: String(courseInfoId),
            url: String(url),
          });
        });
        return results;
      });

      const seen = new Set();
      out.courses = list.filter((c) => {
        const key = `name:${c.name}|id:${c.courseId}`;
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
      });
      out.ok = out.courses.length > 0;
      if (!out.ok) out.error = "智慧职教课程列表为空";
    }
    const outFile = path.join(ROOT, "data", "runtime", "icve_courses.json");
    await fs.writeFile(outFile, JSON.stringify(out, null, 2), "utf8");
    console.log("ICVE_COURSES_DONE:" + out.courses.length + (out.error ? " ERR:" + out.error : ""));
  } else if (job.action === "list_zhihuishu_courses") {
    const p = await getDefaultPage();
    const out = { ok: false, courses: [], error: "" };
    await p.goto("https://onlineweb.zhihuishu.com/onlinestuh5", { timeout: 35000 });
    await p.waitForTimeout(2500);
    const loggedIn = await p.evaluate(() => {
      const href = location.href || "";
      if (/passport\.zhihuishu\.com|\/login/i.test(href)) return false;
      const text = document.body.innerText || "";
      if (/手机号登录|学号登录|扫码登录/.test(text) && !document.querySelector(".item-left-course")) {
        return false;
      }
      return true;
    });
    if (!loggedIn) {
      out.error = "未检测到智慧树登录态，请先点击「打开浏览器登录」";
    } else {
      const list = await p.evaluate(() => {
        const cards = [...document.querySelectorAll(".item-left-course")];
        return cards
          .map((card, index) => {
            const nameEl = card.querySelector(
              '.courseName, .course-name, .item-left-course-name, .title, h3, h4, [class*="courseName"], [class*="name"]'
            );
            const teacherEl = card.querySelector(
              '.teacherName, .teacher-name, .teacher, [class*="teacher"]'
            );
            const lines = (card.innerText || "")
              .split(/\r?\n/)
              .map((s) => s.trim())
              .filter(Boolean);
            const name = ((nameEl ? nameEl.innerText : lines[0]) || "").replace(/\s+/g, " ").trim();
            let teacher = ((teacherEl ? teacherEl.innerText : "") || "").replace(/\s+/g, " ").trim();
            if (!teacher && lines.length > 1) {
              const cand = lines.find((l) => l !== name && !/进度|学时|学习/.test(l));
              if (cand) teacher = cand;
            }
            return { index, name, teacher };
          })
          .filter((c) => c.name);
      });
      out.courses = list;
      out.ok = out.courses.length > 0;
      if (!out.ok) out.error = "智慧树课程列表为空";
    }
    const outFile = path.join(ROOT, "data", "runtime", "zhihuishu_courses.json");
    await fs.writeFile(outFile, JSON.stringify(out, null, 2), "utf8");
    console.log("ZHS_COURSES_DONE:" + out.courses.length + (out.error ? " ERR:" + out.error : ""));
  } else if (job.action === "list_zaizhexue_courses") {
    const crypto = await import("node:crypto");
    const out = { ok: false, courses: [], error: "" };
    let p_zj = null;
    for (const pg of pages) {
      const u = await pg.url().catch(() => "");
      if (/zjooc\.cn/i.test(u)) {
        p_zj = pg;
        break;
      }
    }
    if (!p_zj) {
      p_zj = await getDefaultPage();
    }
    const curUrl = await p_zj.url().catch(() => "");
    if (!/zjooc\.cn\/ucenter/i.test(curUrl)) {
      await p_zj.goto("https://www.zjooc.cn/ucenter/student/course/build/list", { timeout: 35000 });
      await p_zj.waitForTimeout(2200);
    }

    const md5 = (s) => crypto.createHash("md5").update(String(s)).digest("hex");
    const rand32 = () => {
      const chars = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
      let s = "";
      for (let i = 0; i < 32; i++) s += chars[Math.floor(Math.random() * chars.length)];
      return s;
    };
    const APPID = "D1R0m75G";
    const ts = Date.parse(new Date());
    const sign = md5(ts + "gxpt_lanao");
    const nonce = rand32();
    const clientsign = md5(`appid=${APPID}&timestamp=${ts}&nonce=${nonce}`);
    const qs = new URLSearchParams({
      time: rand32() + ts,
      service: "/jxxt/api/course/courseStudent/student/course",
      "params[pageNo]": "1",
      "params[pageSize]": "50",
      "params[coursePublished]": "",
      "params[courseName]": "",
      "params[publishStatus]": "",
      "params[batchKey]": "",
      checkTimeout: "true",
    });

    const apiRes = await p_zj.evaluate(
      async ({ url, sign, ts, appid, nonce, clientsign }) => {
        try {
          const token = window.localStorage.getItem("token") || "";
          const r = await fetch(url, {
            method: "GET",
            credentials: "include",
            headers: {
              Authorization: token,
              SignCheck: sign,
              TimeDate: String(ts),
              appid,
              timestamp: String(ts),
              nonce,
              clientsign,
            },
          });
          return await r.json();
        } catch (err) {
          return { success: false, message: String(err) };
        }
      },
      { url: `/ajax?${qs.toString()}`, sign, ts, appid: APPID, nonce, clientsign }
    );

    if (!apiRes || !apiRes.success || !Array.isArray(apiRes.data)) {
      out.error = apiRes?.message || "未检测到在浙学登录态，请先点击「打开浏览器登录在浙学」";
    } else {
      const courses = [];
      for (const c of apiRes.data) {
        const teacher = Array.isArray(c.courseLecturerList)
          ? c.courseLecturerList.map((t) => t?.name).filter(Boolean).join(" / ")
          : c.teacherName || "";
        // Also fetch live progress for each course cleanly
        let progress = "";
        try {
          const ts2 = Date.parse(new Date());
          const s2 = md5(ts2 + "gxpt_lanao");
          const n2 = rand32();
          const cs2 = md5(`appid=${APPID}&timestamp=${ts2}&nonce=${n2}`);
          const qs2 = new URLSearchParams({
            time: rand32() + ts2,
            service: `/jxxt/api/course/courseStudent/${c.id}`,
            checkTimeout: "true",
          });
          const infoRes = await p_zj.evaluate(
            async ({ url, s2, ts2, appid, n2, cs2 }) => {
              const token = window.localStorage.getItem("token") || "";
              const r = await fetch(url, {
                method: "GET",
                credentials: "include",
                headers: { Authorization: token, SignCheck: s2, TimeDate: String(ts2), appid, timestamp: String(ts2), nonce: n2, clientsign: cs2 },
              });
              return await r.json().catch(() => null);
            },
            { url: `/ajax?${qs2.toString()}`, s2, ts2, appid: APPID, n2, cs2 }
          );
          if (infoRes?.success && infoRes?.data?.courseProgress) {
            progress = String(infoRes.data.courseProgress);
          }
        } catch {}

        courses.push({
          id: String(c.id || ""),
          name: String(c.name || "").trim(),
          batchId: String(c.batchId || ""),
          batchName: String(c.batchName || ""),
          teacher,
          progress,
        });
      }
      out.courses = courses.filter((c) => c.id && c.name);
      out.ok = out.courses.length > 0;
      if (!out.ok) out.error = "在浙学课程列表为空";
    }
    const outFile = path.join(ROOT, "data", "runtime", "zaizhexue_courses.json");
    await fs.writeFile(outFile, JSON.stringify(out, null, 2), "utf8");
    console.log("ZJOOC_COURSES_DONE:" + out.courses.length + (out.error ? " ERR:" + out.error : ""));
  } else {
    const p = await getDefaultPage();
    const targetUrl = job.url || "https://i.chaoxing.com/base";
    await p.goto(targetUrl, { timeout: 35000 });
    await p.waitForTimeout(800);
    if (typeof task.handOff === "function") {
      await task.handOff().catch(() => {});
    }
    console.log("LOGIN_READY:" + (await p.url()));
  }
} catch (e) {
  console.log("ERROR:" + String(e && e.message ? e.message : e));
  process.exit(1);
}
