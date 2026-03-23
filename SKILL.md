---
name: "forum-command-skill"
description: "Use when the task is to configure a forum site, build a top-thread queue, generate reply drafts, and open the next reply editor for prefill without submitting."
---

# Forum Command Skill

This skill is for command-driven forum workflows with a configurable target site.

## What it does

- Configures the target site with an interactive command
- Logs into the configured site
- Reads the top forum threads
- Generates reply drafts
- Opens the next reply editor and fills the draft without submitting
- Can prefill multiple pending reply editors and return their addresses

## Guardrail

- Do not click the final submit button on the forum.
- Use this skill for read, queue, and prefill work only.

## Prerequisites

```bash
npm install
```

Provide credentials as environment variables that match your site config:

```bash
export GKONG_USERNAME="your_username"
export GKONG_PASSWORD="your_password"
```

## Commands

Create or rewrite the active site config:

```bash
npm run configure-site
```

Read the top 10 topics and build a queue:

```bash
npm run prepare-topics -- --limit 10
```

Show queue status:

```bash
npm run show-queue
```

Open the next pending reply editor and prefill it without submitting:

```bash
npm run open-next -- --headed
```

Prefill multiple pending reply editors and return their addresses:

```bash
npm run prefill-pending -- --limit 3 --headed
```

Mark one queue item as done:

```bash
npm run mark-done -- --index 1
```

## Output

- Site config at `config/site.json`
- Queue file at `output/queue.json`
- Compatibility one-item output at `output/first-post.json`

## Notes

- The default preset is `gkong`, but the active target is config-driven.
- The target site may have brittle legacy scripts, so stable selectors and direct form submission are preferred.
- The reply editor may live inside an iframe, so configure frame and textbox selectors carefully.
