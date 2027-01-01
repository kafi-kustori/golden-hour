# Golden Hour

Golden Hour is one service that five banks share, to save stolen money before it is taken out as cash. It reads a customer's message in Bangla, Banglish or English, finds the stolen payment in the bank records, follows the money from bank to bank, and asks the right bank to freeze it. It also answers questions, and checks requests to release frozen money. Every step is kept with its reason, so that a bank officer can check it later.

More detail: [docs/DESIGN.md](docs/DESIGN.md) has the design rules, [docs/DIAGRAMS.md](docs/DIAGRAMS.md) has the other diagrams.

```mermaid
flowchart TB
  City["Byte City<br/>Test Runner or Evaluator"] -->|"messages, results"| Events
  City -->|"missed events"| Recovery
  subgraph Backend["Backend, one Node process"]
    Events["Event API<br/>check key, save, answer 200"] --> Processor["Event processor<br/>events of one run in order"]
    Recovery["Recovery<br/>at start and every 20 seconds"] --> Processor
    Processor --> Engine["Case engine<br/>next useful step of a case"]
    Engine --> Brain["Brain<br/>trace, judge, choose the rule"]
    Engine -->|"act, close"| CityClient["City client<br/>rate limit and retries"]
    Brain -->|"look up"| CityClient
    Brain --> LlmClient["LLM client<br/>saves the cost of each call"]
    Portal["Portal API<br/>sign-in and access rules"]
  end
  CityClient --> CityApi["Byte City API"]
  LlmClient --> LLM["LLM service"]
  Backend <--> DB[("PostgreSQL")]
  Web["Website<br/>admin panel and bank portal"] <--> Portal
```

## The LLM reads and writes. Code decides about money

| The LLM | Plain code |
|---|---|
| Turns a message and its scanned pages into facts: what happened, amount, payment ids, language | Finds the stolen payment in the bank records, and never invents one |
| Reads a police report, an explanation of frozen money, or a rule that a bank has changed | Follows the money for up to 6 hops and scores every account it reached |
| Argues both sides of an account that stays unclear | Decides: freeze, watch or leave alone |
| Writes the answer, the message to the caller and the report to the bank | Chooses the bank's rule, checks the evidence and builds each request |

Why: a wrong freeze locks an honest person's money, so we must be able to explain and repeat each decision. What a caller writes is a claim from an unknown person. The LLM is told to treat it as data, and code compares it with the bank records.

Code also limits what the LLM's reading can change:

- A payment counts only if the bank records hold it. If the caller gives only an amount and several payments fit it equally well, none is chosen.
- For an unclear account, an argument must cite bank rows that the LLM was shown. All arguments together move the score by at most 2 points.
- A police report or an explanation of frozen money must agree with the bank records. A rule that changes during a run must fit a fixed form, or reading it fails.

## Options we rejected

| Option | Why not |
|---|---|
| The LLM decides whether to freeze | We could not repeat or explain the decision, and a caller's text could steer it |
| The LLM reads the bank documents again for every case | Slower, costs more, and can read the same rule in two ways. We read them once; only a changed notice is read during a run |
| Freeze on the report alone | False claims would lock the money of honest shops. Two signals in the bank records are needed |
| A separate queue service | One more thing to run and restart. PostgreSQL already keeps every event and action, so the work continues from there |

## Folders

| Folder | Job | May import |
|---|---|---|
| `src/shared` | Types: the contract between the parts | nothing |
| `src/brain` | Understand, trace, judge, choose the rule, write. No database, no HTTP to the city | `shared` |
| `src/platform` | Events, database, city client, LLM client, recovery, case engine | `shared`, `brain` |
| `src/portal` | Sign-in, access rules, API of both panels | `shared`, `platform/db`, `platform/repo/corrections` |
| `web` | The website (React) | the portal API only |
| `data`, `db` | Bank rules and the text of all bank documents; the database schema | |

## Run it

You need Node.js 22.13 or newer, PostgreSQL 13 or newer, and an LLM service with the OpenAI chat API that can read images.

| Variable | Meaning |
|---|---|
| `DATABASE_URL` | PostgreSQL connection. The backend does not start without it |
| `CITY_URL`, `CITY_KEY` | Address and key of the Test Runner or the Evaluator. If one is missing, only the portal works |
| `LLM_BASE_URL`, `LLM_API_KEY` | Address of the LLM service, without the final `/chat/completions`, and its key |
| `LLM_MODEL` | Optional: the model that is asked first, `gpt-6-luna` by default |
| `LLM_FALLBACK_MODEL` | Optional: the model that is asked when the first one fails, `gpt-5.6-luna` by default |
| `PORT` | Port of the backend and the website, 9000 by default |
| `ADMIN_EMAIL`, `ADMIN_PASSWORD` | The first admin. Created at start if both are set and the email is new |
| `BCB_OFFICER_EMAIL`, `BCB_OFFICER_PASSWORD`, `NEON_OFFICER_EMAIL`, `NEON_OFFICER_PASSWORD` | Optional: an approved officer for each of these two banks, created in the same way |
| `NODE_ENV` | `production` on a host with https: the session cookie is then sent over https only |

```bash
npm ci
npm run build      # the website, into web/dist
npm start          # backend and website, with the variables from the environment
npm run dev        # the same, with the variables from a local .env (copy .env.example)
npm run typecheck && npm test      # needs no database, no network and no key
```

The event API is `POST /events`. The Test Runner in Docker reaches it at `http://host.docker.internal:9000/events`. `GET /health` shows that the backend is up.

## Stop and restart

Stop it with Ctrl+C or `SIGTERM`. Start it again with `npm start`. Nothing needs saving or repairing by hand: events, cases, steps, actions and costs are in PostgreSQL. After a start:

1. The backend applies `db/schema.sql`, which is safe to repeat.
2. It asks the city for missed events, for every run it knows that has not ended, and works through them in order. This repeats every 20 seconds, so an event that got lost on the way is found too.
3. The case engine sends each action that never got an answer again, with the same `Idempotency-Key`, so that the bank does it once.
4. The case engine continues every open case from what is saved.

## LLM cost

- Tracing, scoring, rule choice, identity checks and the choice of documents for an answer use no LLM. Only accounts that stay unclear get a second look.
- By default the cheaper model goes first. If it gives no answer, or two answers that do not fit the expected form, the second model is asked once.
- The bank documents were read once, with `npm run library`, and are kept as text in `data/library.json`. The LLM gets at most 5 documents or notices for an answer, each cut to 3,000 characters.

Each call is saved with its model, tokens, estimated cost and, if it has one, its case. Prices are known only for the two default models (`src/platform/llm.ts`). A call to any other model is saved with cost 0. Every case page ends with "LLM cost", one number for the case. The admin also sees the total, per model and per run.

## Who may see what

| | Admin | Bank officer |
|---|---|---|
| Account | Created from the variables above | Signs up, waits for approval. Sees nothing before that or while suspended |
| Banks | Approves and suspends whole banks and single officers | No |
| Cases | All | Only if the caller is the bank's customer or the money passed through the bank |
| Caller's name, message to the caller, report | Yes | Only at the caller's own bank |
| Steps at another bank | In full | Only the bank, the kind of step, the time and the result |
| Transfers at another bank | In full | Account ids are masked, such as `DW-**90` |
| Officers, failures, total LLM cost | Yes | No |
| Bank notices and documents | No | Own notices: add, change, remove. Documents of the own bank and the city: read |
| Phone numbers in cases, freezes and failures | Removed | Removed |

The server applies this, not the page (`src/portal/access.ts`). It loads the account again for each request, so a suspension works at once. A suspension closes only the portal: the code that receives and processes events does not read portal accounts.

## Optional tasks

| Task | State | How to check |
|---|---|---|
| Money map | Done | Open a theft case, section "Money map": each account with its bank, each transfer, the stolen part, what was frozen and what left as cash. The table "Money trail" lists the same transfers |
| Linked cases | Done | Open a case, section "Linked cases": the other case and the account that both share. Cases that your bank may not open are only counted |
| Private logs | Done | Search the backend's log for a phone number, or run `npm run check:logs`, which searches the saved records. `src/platform/log.ts` removes phone numbers, codes and keys, and leaves out the contents of events |
| Officer corrections | Done | Open a theft case and choose "Mark as wrong" on the newest judgement of an account, with a reason. A later, similar case uses the correction and shows it in its own judgement step |

## Known limits

- The weights and thresholds are our own choice. This repository holds no measurement of how often they are wrong.
- If an account also held honest money, the trace counts the stolen money as leaving first. It stops after 6 hops.
- A bank that is not connected shares no owner, no balance and no older transfers. Its accounts are judged on fewer signals, and the brain returns notes about what it could not check.
- Without a working LLM, code reads a new message only roughly.
- Only one backend may run at a time, because queues and rate limits are in its memory.
- The connection to a remote database is encrypted, but the server's certificate is not checked.
