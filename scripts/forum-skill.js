#!/usr/bin/env node

import { access, mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { parseArgs } from "node:util";
import { createInterface } from "node:readline/promises";
import { stdin as input, stdout as output } from "node:process";
import { chromium } from "playwright";

const DEFAULT_CONFIG_PATH = "config/site.json";
const DEFAULT_PRESET_PATH = "config/presets/gkong.json";
const DEFAULT_QUEUE_PATH = "output/queue.json";

function fail(message) {
  console.error(message);
  process.exit(1);
}

async function exists(path) {
  try {
    await access(resolve(path));
    return true;
  } catch {
    return false;
  }
}

async function loadJson(path) {
  return JSON.parse(await readFile(resolve(path), "utf8"));
}

async function writeJson(path, payload) {
  const absolutePath = resolve(path);
  await mkdir(dirname(absolutePath), { recursive: true });
  await writeFile(absolutePath, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
  return absolutePath;
}

function cleanLines(text) {
  return text
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
}

function cleanFirstPost(text) {
  return cleanLines(text)
    .filter((line) => !/^发表于：/.test(line) && !/^楼主$/.test(line) && !/^#\d+楼$/.test(line))
    .join("\n")
    .trim();
}

function toAbsoluteUrl(baseUrl, href) {
  return new URL(href, baseUrl).toString();
}

function makeDraftReply(thread) {
  const preview = thread.firstPostClean.split("\n")[0]?.slice(0, 60) || thread.title;
  return [
    `看了主帖，先说下我的理解：你这里主要是在说“${preview}”。`,
    "如果方便的话，可以再补充一下现场接线、设备型号和具体现象，大家会更容易一起判断。",
    "先给你顶一下，等更多做过类似场景的朋友来补充经验。"
  ].join("\n");
}

async function loadConfig(configPath) {
  const targetPath = resolve(configPath || DEFAULT_CONFIG_PATH);
  if (await exists(targetPath)) {
    return loadJson(targetPath);
  }

  return loadJson(DEFAULT_PRESET_PATH);
}

function getCredentials(config, values) {
  const usernameEnv = config.credentials?.usernameEnv || "GKONG_USERNAME";
  const passwordEnv = config.credentials?.passwordEnv || "GKONG_PASSWORD";
  const username = values.username ?? process.env[usernameEnv];
  const password = values.password ?? process.env[passwordEnv];

  if (!username || !password) {
    fail(`Missing credentials. Set ${usernameEnv} and ${passwordEnv}, or pass --username/--password.`);
  }

  return { username, password };
}

async function login(page, config, creds) {
  const selectors = config.selectors;
  let ready = false;

  for (let attempt = 0; attempt < 3; attempt += 1) {
    await page.goto(config.loginUrl || config.baseUrl, { waitUntil: "commit", timeout: 20000 });
    try {
      await page.locator(selectors.username).waitFor({ state: "visible", timeout: 8000 });
      ready = true;
      break;
    } catch {
      await page.waitForTimeout(1500);
    }
  }

  if (!ready) {
    throw new Error(`Login page did not expose selector: ${selectors.username}`);
  }

  await page.locator(selectors.username).fill(creds.username);
  await page.locator(selectors.password).fill(creds.password);

  if (selectors.loginForm) {
    await page.locator(selectors.loginForm).evaluate((form) => form.submit());
  } else if (selectors.loginSubmit) {
    await page.locator(selectors.loginSubmit).click();
  } else {
    fail("Config must provide selectors.loginForm or selectors.loginSubmit.");
  }

  await page.waitForTimeout(2500);

  const bodyText = await page.locator("body").innerText().catch(() => "");
  return {
    submitted: true,
    verifiedByLogoutText: bodyText.includes("退出"),
    verifiedByUsernameText: bodyText.includes(creds.username)
  };
}

async function getTopThreads(page, config, limit) {
  const selectors = config.selectors;
  await page.goto(config.baseUrl, { waitUntil: "commit", timeout: 20000 });
  await page.locator(selectors.threadLinks).first().waitFor({ state: "visible", timeout: 20000 });

  const rawLinks = await page.locator(selectors.threadLinks).evaluateAll((elements) =>
    elements.map((element) => ({
      href: element.getAttribute("href") || "",
      text: (element.textContent || "").trim()
    }))
  );

  const skipTexts = new Set(selectors.threadSkipTexts || []);
  const urlPattern = new RegExp(selectors.threadUrlPattern || "archive\\.aspx\\?id=\\d+");
  const seen = new Set();
  const unique = [];

  for (const item of rawLinks) {
    if (!item.text || skipTexts.has(item.text) || !urlPattern.test(item.href)) {
      continue;
    }

    const absoluteUrl = toAbsoluteUrl(config.baseUrl, item.href);
    if (seen.has(absoluteUrl)) {
      continue;
    }

    seen.add(absoluteUrl);
    unique.push({ title: item.text, url: absoluteUrl });

    if (unique.length >= limit) {
      break;
    }
  }

  if (!unique.length) {
    throw new Error("No forum threads were found on the homepage.");
  }

  return unique;
}

async function extractThread(page, config, threadMeta) {
  const selectors = config.selectors;
  await page.goto(threadMeta.url, { waitUntil: "domcontentloaded", timeout: 20000 });
  await page.locator(selectors.firstPost).first().waitFor({ state: "visible", timeout: 25000 });

  const pageTitle = await page.title();
  const topicText = await page.locator(selectors.topicRoot).first().innerText();
  const firstPostRaw = await page.locator(selectors.firstPost).first().innerText();
  const replyEditorRelativeUrl = selectors.replyLink
    ? await page.locator(selectors.replyLink).first().getAttribute("href").catch(() => null)
    : null;

  return {
    title: pageTitle.split(" - ")[0].trim() || threadMeta.title,
    url: threadMeta.url,
    author: cleanLines(topicText)[0] ?? "",
    firstPostRaw: firstPostRaw.trim(),
    firstPostClean: cleanFirstPost(firstPostRaw),
    replyEditorUrl: replyEditorRelativeUrl ? toAbsoluteUrl(config.baseUrl, replyEditorRelativeUrl) : null
  };
}

async function fillReplyEditor(page, config, editorUrl, draftReply) {
  const selectors = config.selectors;

  if (!editorUrl) {
    return { filled: false, submitted: false, reason: "Reply editor URL was not found." };
  }

  await page.goto(editorUrl, { waitUntil: "domcontentloaded", timeout: 20000 });

  if (selectors.replyEditorFrame) {
    const frame = page.frameLocator(selectors.replyEditorFrame).first();
    await frame.locator(selectors.replyEditorTextbox).first().waitFor({ state: "visible", timeout: 20000 });
    await frame.locator(selectors.replyEditorTextbox).first().fill(draftReply);
  } else {
    await page.locator(selectors.replyEditorTextbox).first().waitFor({ state: "visible", timeout: 20000 });
    await page.locator(selectors.replyEditorTextbox).first().fill(draftReply);
  }

  return {
    filled: true,
    submitted: false,
    editorUrl
  };
}

async function prepareTopics(values) {
  const config = await loadConfig(values.config);
  const creds = getCredentials(config, values);
  const limit = Number(values.limit || 10);
  const queuePath = values.output || DEFAULT_QUEUE_PATH;
  const browser = await chromium.launch({ headless: !values.headed });
  const page = await browser.newPage();

  try {
    const loginState = await login(page, config, creds);
    const topThreads = await getTopThreads(page, config, limit);
    const items = [];

    for (let index = 0; index < topThreads.length; index += 1) {
      const thread = await extractThread(page, config, topThreads[index]);
      items.push({
        id: index + 1,
        status: "pending",
        ...thread,
        draftReply: makeDraftReply(thread)
      });
    }

    const savedTo = await writeJson(queuePath, {
      site: config.name,
      baseUrl: config.baseUrl,
      generatedAt: new Date().toISOString(),
      loginState,
      items
    });

    console.log(JSON.stringify({ ok: true, savedTo, count: items.length, firstTitle: items[0]?.title || null }, null, 2));
  } finally {
    await browser.close();
  }
}

async function showQueue(values) {
  const queuePath = values.state || DEFAULT_QUEUE_PATH;
  if (!(await exists(queuePath))) {
    fail(`Queue file was not found: ${resolve(queuePath)}`);
  }

  const queue = await loadJson(queuePath);
  console.log(JSON.stringify({
    site: queue.site,
    count: queue.items.length,
    items: queue.items.map((item) => ({
      id: item.id,
      status: item.status,
      title: item.title
    }))
  }, null, 2));
}

async function openNext(values) {
  const config = await loadConfig(values.config);
  const queuePath = values.state || DEFAULT_QUEUE_PATH;
  if (!(await exists(queuePath))) {
    fail(`Queue file was not found: ${resolve(queuePath)}`);
  }

  const queue = await loadJson(queuePath);
  const creds = getCredentials(config, values);
  const targetId = values.index ? Number(values.index) : null;
  const item = targetId
    ? queue.items.find((entry) => entry.id === targetId)
    : queue.items.find((entry) => entry.status === "pending");

  if (!item) {
    fail("No pending queue item was found.");
  }

  const browser = await chromium.launch({ headless: !values.headed });
  const page = await browser.newPage();

  try {
    const loginState = await login(page, config, creds);
    const editorState = await fillReplyEditor(page, config, item.replyEditorUrl, item.draftReply);
    item.status = editorState.filled ? "prefilled" : item.status;
    item.lastOpenedAt = new Date().toISOString();
    item.editorState = editorState;
    queue.lastLoginState = loginState;
    await writeJson(queuePath, queue);
    console.log(JSON.stringify({ ok: true, id: item.id, title: item.title, editorState }, null, 2));
  } finally {
    if (!values.headed) {
      await browser.close();
    }
  }
}

async function prefillPending(values) {
  const config = await loadConfig(values.config);
  const queuePath = values.state || DEFAULT_QUEUE_PATH;
  if (!(await exists(queuePath))) {
    fail(`Queue file was not found: ${resolve(queuePath)}`);
  }

  const queue = await loadJson(queuePath);
  const creds = getCredentials(config, values);
  const limit = Number(values.limit || 0);
  const pendingItems = queue.items.filter((entry) => entry.status === "pending");
  const targets = limit > 0 ? pendingItems.slice(0, limit) : pendingItems;

  if (!targets.length) {
    fail("No pending queue items were found.");
  }

  const browser = await chromium.launch({ headless: !values.headed });
  const context = await browser.newContext();
  const seedPage = await context.newPage();

  try {
    const loginState = await login(seedPage, config, creds);
    const results = [];

    for (const item of targets) {
      const page = await context.newPage();
      const editorState = await fillReplyEditor(page, config, item.replyEditorUrl, item.draftReply);
      item.status = editorState.filled ? "prefilled" : item.status;
      item.lastOpenedAt = new Date().toISOString();
      item.editorState = editorState;
      results.push({
        id: item.id,
        title: item.title,
        editorUrl: item.replyEditorUrl,
        filled: editorState.filled
      });

      if (!values.headed) {
        await page.close();
      }
    }

    queue.lastLoginState = loginState;
    await writeJson(queuePath, queue);
    console.log(JSON.stringify({ ok: true, count: results.length, items: results }, null, 2));
  } finally {
    if (!values.headed) {
      await context.close();
      await browser.close();
    }
  }
}

async function markDone(values) {
  const queuePath = values.state || DEFAULT_QUEUE_PATH;
  if (!(await exists(queuePath))) {
    fail(`Queue file was not found: ${resolve(queuePath)}`);
  }

  const queue = await loadJson(queuePath);
  const id = Number(values.index);

  if (!id) {
    fail("mark-done requires --index.");
  }

  const item = queue.items.find((entry) => entry.id === id);
  if (!item) {
    fail(`Queue item ${id} was not found.`);
  }

  item.status = "done";
  item.completedAt = new Date().toISOString();
  await writeJson(queuePath, queue);
  console.log(JSON.stringify({ ok: true, id: item.id, status: item.status }, null, 2));
}

async function promptWithDefault(rl, label, fallback) {
  const answer = await rl.question(`${label}${fallback ? ` [${fallback}]` : ""}: `);
  return answer.trim() || fallback;
}

async function configureSite(values) {
  const preset = await loadJson(DEFAULT_PRESET_PATH);
  const rl = createInterface({ input, output });

  try {
    const config = {
      name: await promptWithDefault(rl, "Site name", preset.name),
      baseUrl: await promptWithDefault(rl, "Base URL", preset.baseUrl),
      loginUrl: await promptWithDefault(rl, "Login URL", preset.loginUrl),
      credentials: {
        usernameEnv: await promptWithDefault(rl, "Username env var", preset.credentials.usernameEnv),
        passwordEnv: await promptWithDefault(rl, "Password env var", preset.credentials.passwordEnv)
      },
      selectors: {
        username: await promptWithDefault(rl, "Username selector", preset.selectors.username),
        password: await promptWithDefault(rl, "Password selector", preset.selectors.password),
        loginForm: await promptWithDefault(rl, "Login form selector", preset.selectors.loginForm),
        threadLinks: await promptWithDefault(rl, "Thread link selector", preset.selectors.threadLinks),
        threadSkipTexts: preset.selectors.threadSkipTexts,
        threadUrlPattern: await promptWithDefault(rl, "Thread URL regex", preset.selectors.threadUrlPattern),
        topicRoot: await promptWithDefault(rl, "Topic root selector", preset.selectors.topicRoot),
        firstPost: await promptWithDefault(rl, "First post selector", preset.selectors.firstPost),
        replyLink: await promptWithDefault(rl, "Reply link selector", preset.selectors.replyLink),
        replyEditorFrame: await promptWithDefault(rl, "Reply editor frame selector", preset.selectors.replyEditorFrame),
        replyEditorTextbox: await promptWithDefault(rl, "Reply editor textbox selector", preset.selectors.replyEditorTextbox)
      }
    };

    const savedTo = await writeJson(values.output || DEFAULT_CONFIG_PATH, config);
    console.log(JSON.stringify({ ok: true, savedTo, site: config.name }, null, 2));
  } finally {
    rl.close();
  }
}

async function main() {
  const command = process.argv[2];
  const { values } = parseArgs({
    args: process.argv.slice(3),
    options: {
      config: { type: "string" },
      output: { type: "string" },
      state: { type: "string" },
      limit: { type: "string" },
      index: { type: "string" },
      username: { type: "string" },
      password: { type: "string" },
      headed: { type: "boolean", default: false }
    },
    allowPositionals: true
  });

  switch (command) {
    case "configure-site":
      await configureSite(values);
      break;
    case "prepare-topics":
      await prepareTopics(values);
      break;
    case "show-queue":
      await showQueue(values);
      break;
    case "open-next":
      await openNext(values);
      break;
    case "prefill-pending":
      await prefillPending(values);
      break;
    case "mark-done":
      await markDone(values);
      break;
    default:
      fail("Unknown command. Use configure-site, prepare-topics, show-queue, open-next, prefill-pending, or mark-done.");
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
});
