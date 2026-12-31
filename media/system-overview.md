# Briefing Document: bulletproof-agent-economics 1.2.0

This document describes bulletproof-agent-economics 1.2.0, released 2026-12-29, public at github.com/BulletproofSoftwareAI/bulletproof-agent-economics, open for anyone to install.

## What it is

A service that records what AI agents cost and compares it with a monthly budget for each project. It also suggests a model tier for a task and writes chargeback reports. It is a TypeScript service with Postgres and Redis, and a dashboard.

It reports. It does not block, slow down or downgrade any call.

## What it does

- **Metering.** Each cost event is tokens times price. The price table is in cents for each million units and can be changed or extended. The cost of an event is never computed in floating point.
- **Budgets.** One monthly cap for each project. After each event the month's spend is compared with the cap. A `budget_update` message over WebSocket carries the spend. From 80, 90 and 100 percent it names `DOWNGRADE`, `THROTTLE` or `BLOCK`, but nothing is blocked: they are advice for whoever listens. From 60 percent there is only a warning in the audit events.
- **Model routing.** `POST /economics/route` recommends a tier by capability and cost. The caller decides.
- **Chargeback.** Reports as JSON or CSV for a project, agent, department or organization.
- **Unusual costs.** An event that costs at least ten times the agent's average of the last seven days is flagged.
- **Dashboard.** Spend against budget and live messages.

Built-in tiers cover Claude and Gemini models, images, video and speech. Local models cost 0. The built-in prices are defaults: check them against your own invoices.

## What is new in 1.2.0

- **Calls under one cent count.** Before, each call was rounded down to whole cents, so 200 calls of 0.255 cents added up to 0. Now they add up to 51 cents: the exact costs are added and rounded down once.
- **`GET /health` in the suite's common format** (`health/v1`). It answers 503 after the database could not be reached, until a query succeeds again.
- The chargeback export has two more columns: the exact cost of a row and the total.

**Before an upgrade:** stop every running copy, run the migrations, then start the new version. The Redis account must be allowed to use `EVAL`.

## Install

Clone the repository, copy the example environment file, and set the database password and the signing secret in it. The [README](../README.md#run-it) has the commands, which make random values. Then:

```
docker compose up -d --wait
```

The API listens on `127.0.0.1:8097`. Postgres and Redis are part of the stack and can be reached only inside it. The dashboard is optional, on port 8098, and needs a viewer token.

A token has the role `admin` or `viewer`. The API has no TLS of its own: put a proxy in front of it for access from another computer.

## Known limits

- Budgets are not enforced. Only a program that reads the messages can act on them.
- It counts only the events it is sent.
- Not in the service: messages by Slack, email or webhook; limits for one agent or one session; daily or weekly budgets; automatic downgrade; ROI figures.
- The check for unusual costs still works in whole cents for each event, so very small calls are not flagged by it.
