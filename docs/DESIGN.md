# Golden Hour: design

One service between the banks and their customers. It reads each message, follows the stolen money, asks the right bank to act, and records why.

**The LLM reads and writes. Code decides about money.** A freeze must be explainable and repeatable, so the LLM turns text and scans into facts, and drafts replies. Tracing, scoring, rule choice and every action are plain code. One exception is limited on purpose: for an account with the verdict WATCH the LLM argues both sides (`src/brain/second-look.ts`), and only arguments that cite real bank rows count. They move the score by at most 2 points.

| Folder | Job | May import |
|---|---|---|
| `src/shared` | Types: the contract | nothing |
| `src/brain` | Understand, trace, assess, choose the rule, write replies. No database, no HTTP to the city | shared |
| `src/platform` | Events, database, city client, LLM client, the case engine | shared, brain |
| `src/portal` | Sign-in, access control, API for the two panels | shared, platform/db |
| `web` | Admin panel and bank portal (React) | portal API only |

## How a case moves

1. The event is saved, then answered with `200`. `(run, n)` is unique, so a repeat does nothing.
2. The engine's `advance(case)` looks at what is saved and does the next useful thing. It is called after every event about the case and at boot. It can run twice without harm, because each action has a unique `(case, purpose)` and its own id as `Idempotency-Key`.
3. At boot: read the inbox after the last saved `n`, process what is unprocessed, resend actions that never got an answer, advance open cases.

## Rules

- Rules are data: `data/policies.json`, prepared from the bank documents, plus `run_policies` for changes during one run.
- City Notice 1 decides which rule applies: only the five banks and the City Banking Office issue rules; a rule covers only its own bank; the later effective date wins and a circular beats a manual; nothing applies before its effective date. So FC-02, from a "Fraud Control Council", has no force.
- If the API rejects what a document allows, the API is right.

## Who sees what in the portal

A bank sees a case only if the caller is its customer or the money passed through its accounts. Steps carry the bank whose records they show; another bank's officer sees that the step happened, not its contents. The server applies this, not the page.
