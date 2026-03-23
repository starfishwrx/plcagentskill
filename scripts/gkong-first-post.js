#!/usr/bin/env node

import { mkdir, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { parseArgs } from "node:util";
import { chromium } from "playwright";

const BASE_URL = "https://bbs.gkong.com/";
const DEFAULT_OUTPUT = "output/first-post.json";
const THREAD_LINK_SELECTOR = 'a[href*="/archive.aspx?id="]';

const { values } = parseArgs({
  options: {
    username: { type: "string" },
    password: { type: "string" },
    output: { type: "string", default: DEFAULT_OUTPUT },
    "reply-text": { type: "string" },
    "fill-editor": { type: "boolean", default: false },
    headed: { type: "boolean", default: false },
  },
});

const username = values.username ?? process.env.GKONG_USERNAME;
const password = values.password ?? process.env.GKONG_PASSWORD;

if (!username || !password) {
  console.error("Missing credentials. Set GKONG_USERNAME and GKONG_PASSWORD or pass --username/--password.");
  process.exit(1);
}

function toAbsoluteUrl(href) {
  return new URL(href, BASE_URL).toString();
}

function cleanLines(text) {
  return text
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
}

function cleanFirstPost(text) {
  const lines = cleanLines(text).filter((line) => {
    return !/^发表于：/.test(line) && !/^楼主$/.test(line) && !/^#\d+楼$/.test(line);
  });

  return lines.join("\n").trim();
}

function makeDraftReply(thread, override) {
  if (override) {
    return override.trim();
  }

  const preview = thread.firstPostClean.split("\n")[0]?.slice(0, 60) || thread.title;
  return [
    `看了主帖，先说下我的理解：你这里主要是在说“${preview}”。`,
    "如果方便的话，可以再补充一下现场接线、设备型号和具体现象，大家会更容易一起判断。",
    "先给你顶一下，等更多做过类似场景的朋友来补充经验。",
  ].join("\n");
}

async function login(page) {
  await page.goto(BASE_URL, { waitUntil: "commit", timeout: 20000 });
  await page.locator('input[name="username"]').waitFor({ state: "visible", timeout: 20000 });
  await page.locator('input[name="username"]').fill(username);
  await page.locator('input[name="password"]').fill(password);

  await page.locator('form[action*="passport/verify.aspx"]').evaluate((form) => form.submit());
  await page.waitForTimeout(2500);

  const bodyText = await page.locator("body").innerText().catch(() => "");
  return {
    submitted: true,
    verifiedByLogoutText: bodyText.includes("退出"),
    verifiedByUsernameText: bodyText.includes(username),
  };
}

async function getTopThreads(page, limit = 10) {
  await page.goto(BASE_URL, { waitUntil: "commit", timeout: 20000 });
  await page.locator(THREAD_LINK_SELECTOR).first().waitFor({ state: "visible", timeout: 20000 });

  const rawLinks = await page.locator(THREAD_LINK_SELECTOR).evaluateAll((elements) =>
    elements.map((element) => ({
      href: element.getAttribute("href") || "",
      text: (element.textContent || "").trim(),
    }))
  );

  const unique = [];
  const seen = new Set();

  for (const item of rawLinks) {
    if (!item.text || item.text === "查看发帖") {
      continue;
    }

    if (!/archive\.aspx\?id=\d+/.test(item.href)) {
      continue;
    }

    const absoluteUrl = new URL(item.href, BASE_URL).toString();
    if (seen.has(absoluteUrl)) {
      continue;
    }

    seen.add(absoluteUrl);
    unique.push({
      title: item.text,
      url: absoluteUrl,
    });

    if (unique.length >= limit) {
      break;
    }
  }

  if (!unique.length) {
    throw new Error("No forum threads were found on the homepage.");
  }

  return unique;
}

async function extractFirstThread(page, threadUrl) {
  await page.goto(threadUrl, { waitUntil: "commit", timeout: 20000 });
  await page.locator("#topic .content").first().waitFor({ state: "visible", timeout: 20000 });

  const pageTitle = await page.title();
  const title = pageTitle.split(" - ")[0].trim();
  const topicText = await page.locator("#topic").first().innerText();
  const firstPostRaw = await page.locator("#topic .content").first().innerText();
  const firstPostClean = cleanFirstPost(firstPostRaw);
  const author = cleanLines(topicText)[0] ?? "";
  const replyEditorRelativeUrl = await page
    .locator('#topic a[href^="Newcontent.aspx?boardId="]')
    .first()
    .getAttribute("href");

  return {
    title,
    url: threadUrl,
    author,
    firstPostRaw: firstPostRaw.trim(),
    firstPostClean,
    replyEditorUrl: replyEditorRelativeUrl ? toAbsoluteUrl(replyEditorRelativeUrl) : null,
  };
}

async function prefillReplyEditor(page, editorUrl, draftReply) {
  if (!editorUrl) {
    return { filled: false, reason: "Reply editor URL was not found." };
  }

  await page.goto(editorUrl, { waitUntil: "commit", timeout: 20000 });
  const editorFrame = page.frameLocator("iframe").first();
  await editorFrame.getByRole("textbox").waitFor({ state: "visible", timeout: 20000 });
  await editorFrame.getByRole("textbox").fill(draftReply);

  return {
    filled: true,
    editorUrl,
    submitted: false,
  };
}

async function writeResult(outputPath, payload) {
  const absolutePath = resolve(outputPath);
  await mkdir(dirname(absolutePath), { recursive: true });
  await writeFile(absolutePath, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
  return absolutePath;
}

const browser = await chromium.launch({ headless: !values.headed });
const page = await browser.newPage();

try {
  const loginState = await login(page);
  const topThreads = await getTopThreads(page, 10);
  const firstThread = await extractFirstThread(page, topThreads[0].url);
  const draftReply = makeDraftReply(firstThread, values["reply-text"]);
  const editorState = values["fill-editor"]
    ? await prefillReplyEditor(page, firstThread.replyEditorUrl, draftReply)
    : { filled: false, submitted: false };

  const result = {
    baseUrl: BASE_URL,
    loginState,
    generatedAt: new Date().toISOString(),
    topThreads,
    firstThread,
    draftReply,
    editorState,
  };

  const savedTo = await writeResult(values.output, result);
  console.log(JSON.stringify({ ok: true, savedTo, thread: firstThread.title, filledEditor: editorState.filled }, null, 2));
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
} finally {
  if (!(values["fill-editor"] && values.headed)) {
    await browser.close();
  }
}
