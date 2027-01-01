# Golden Hour: diagrams

The system as a whole is drawn in the [README](../README.md). The design rules are in [DESIGN.md](DESIGN.md).

1. [From a customer message to a closed case](#1-from-a-customer-message-to-a-closed-case)
2. [How an account is judged](#2-how-an-account-is-judged)
3. [How the bank rule is chosen](#3-how-the-bank-rule-is-chosen)
4. [The database](#4-the-database)
5. [The life of a temporary freeze](#5-the-life-of-a-temporary-freeze)
6. [Who sees what in the portal](#6-who-sees-what-in-the-portal)

## 1. From a customer message to a closed case

An event is saved first, then answered, and the work starts after the answer. The result of an action comes back as a new event. After a restart the backend asks the city for the events it missed. The order of the engine's steps follows from what the brain's functions need from each other (`src/shared/brain-api.ts`).

```mermaid
sequenceDiagram
  participant City as Byte City
  participant Events as Event API
  participant DB as Database
  participant Engine as Case engine
  participant Brain
  participant LLM
  City->>Events: message from a customer
  Events->>DB: save it under run and event number
  Events-->>City: 200
  Events->>Engine: start the work
  Engine->>Brain: understand the message
  Brain->>LLM: text and scanned pages
  LLM-->>Brain: facts as JSON
  Engine->>Brain: find the theft, judge the claim, follow the money
  Brain->>City: look up transfers and accounts
  City-->>Brain: bank records
  Brain-->>Engine: a score, a verdict and the doubts for each account
  opt an account stays unclear
    Engine->>Brain: take a second look
    Brain->>LLM: argue both sides
    LLM-->>Brain: reasons that cite bank rows
  end
  Engine->>Brain: choose the rule, plan the freeze
  Brain-->>Engine: the requests, or the evidence that is missing
  opt evidence is missing
    Engine->>City: ask the caller, or ask the bank for approval
    City->>Events: the answer, as a new event
  end
  Engine->>DB: save the action before it is sent
  Engine->>City: freeze request with its Idempotency-Key
  City->>Events: the result, as a new event
  Engine->>DB: save the result and the step
  Engine->>Brain: write the closing
  Brain->>LLM: the facts of the case
  LLM-->>Brain: message to the caller, report to the bank
  Engine->>City: close the case with an outcome
```

## 2. How an account is judged

Each signal has a fixed weight and a note that says what was found. Before the second look the same facts always give the same score. The facts are the bank records, the city time, the bank's ordinary payments and the accounts that other cases flagged. A freeze needs at least two suspicious signals. The code is `src/brain/assess.ts` and `src/brain/second-look.ts`.

```mermaid
flowchart TD
  Start["Stolen money reached an account<br/>Add up the points of its signals"] --> Enough{"4 points or more, and<br/>2 suspicious signals or more?"}
  Enough -->|"yes"| Honest{"Steady shop or<br/>agent signal?"}
  Enough -->|"no"| Some{"2 points or more?"}
  Honest -->|"no"| Freeze["FREEZE"]
  Honest -->|"yes"| Watch["WATCH"]
  Some -->|"yes"| Watch
  Some -->|"no"| Leave["LEAVE alone"]
  Watch --> Second["Second look: the LLM argues both sides<br/>The score moves by at most 2 points"]
  Second -->|"same questions once more"| Final["FREEZE, WATCH or LEAVE"]
```

In the second look an argument counts only if it cites bank rows that the LLM was shown. Together the arguments are one more signal, and a suspicious one only if they raise the score.

Honest receivers are found earlier, while the money is followed. If a payment reaches an account with the verdict LEAVE and an honest signal of -3 or stronger, that money is not followed any further.

| Suspicious signal | Points |
|---|---|
| Half or more of the received money left within 60 minutes | +3 |
| The reported payment went straight to this account | +2 |
| A payer had never paid this account before | +2 |
| Another case already flagged this account | +2 |
| Two or more such first-time payers | +1 |
| A payment is above the bank's usual largest payment for this type of account | +1 |
| This month's income is 3 times the average of the earlier months, or more | +1 |
| The account is at most 90 days old | +1 |
| The SIM was changed in the last 72 hours | +1 |
| It passed the money on and kept 1% to 10% (agents excepted) | +1 |
| Cash was taken out within 60 minutes after the money came in | +1 |

| Honest signal | Points |
|---|---|
| Business with 5 or more full earlier months that stay within a factor of 3, or older than 365 days with a repeated partner | -5 |
| Agent with money coming in and going out in an earlier month | -4 |
| The payer had paid this account twice or more before | -3 |
| The bank is not connected and only says that the two dealt before | -2 |
| The payer paid about the same amount (within 5%) in an earlier month, like a salary or rent | -2 |

## 3. How the bank rule is chosen

This is City Notice 1 as code (`src/brain/policy.ts`), with the rules as data (`data/policies.json`). If evidence is missing, `src/brain/plan-freeze.ts` returns what is missing instead of a request.

```mermaid
flowchart TD
  All["All rules: data/policies.json<br/>and the rules changed during this run"] --> Own["Keep the rules of the account's own bank"]
  Own --> Valid["Drop withdrawn rules and<br/>rules that are not in force yet"]
  Valid --> Any{"Any rule left?"}
  Any -->|"no"| None["No rule, so no freeze request"]
  Any -->|"yes"| Latest["Take the latest effective date<br/>Same date: a circular beats a manual"]
  Latest --> BCB["Byte City Bank: BC-M04<br/>trace<br/>approval first above 100,000 Tk<br/>one request for each account"]
  Latest --> DOEL["Doel Wallet: DW-C11<br/>trace<br/>at most 50,000 Tk in one request<br/>more is split"]
  Latest --> NEON["Neon Bank: NB-C14<br/>trace and caller's statement<br/>lasts 30 minutes, then confirm<br/>police report above 25,000 Tk"]
  Latest --> OHB["Old Harbour Bank: OH-M05<br/>trace and account check<br/>NIGHT channel from 23:30 to 06:00 (OH-C07)"]
  Latest --> SKY["Skyline Bank: SK-M01<br/>trace and caller's statement<br/>no limit"]
```

The boxes show the rules in force today. `NB-M03`, Neon's older manual, is also in the file. It applies again if Neon withdraws `NB-C14`, and then the request itself needs the police report above 25,000 Tk. `FC-02` is not in the file, because its issuer may not make rules.

## 4. The database

Each play of a problem is one row in `runs` with an id of our own, because the city uses ids such as `R-1` again. Unique keys stop repeated work: `(run, n)` for events and `(case_id, purpose)` for actions. Both diagrams show the main columns of `db/schema.sql`.

Runs and cases:

```mermaid
erDiagram
  runs ||--o{ cases : "has"
  runs ||--o{ events : "received"
  run_banks }o--|| runs : "connected banks"
  run_policies }o--|| runs : "changed rules"
  steps }o--|| cases : "audit trail"
  actions }o--|| cases : "asked for"
  llm_calls }o--o| cases : "cost"
  cases ||--o{ case_banks : "who may look"
  cases |o--o{ case_messages : "is about"
  cases ||--o{ case_transfers : "money trail"
  cases |o--o{ freezes : "led to"
  cases ||--o{ case_links : "same account"

  runs {
    uuid id PK
    text city_url
    text run_id "id from the city"
    text status
  }
  run_banks {
    uuid run PK
    text bank PK
    text token
    boolean connected
  }
  run_policies {
    uuid run PK
    text document_id PK
    text bank
    text withdrawn
    jsonb policy
  }
  events {
    uuid run PK
    integer n PK
    text kind
    jsonb payload
    timestamptz processed_at
    text last_error
  }
  cases {
    uuid id PK
    uuid run FK
    text city_case_id
    text status
    text outcome
    text home_bank
    integer stolen_amount
    integer frozen_amount
    numeric confidence
    jsonb unsure
    jsonb state
  }
  steps {
    bigint id PK
    uuid case_id FK
    timestamptz city_at
    text kind
    text title
    text detail "the reason"
    text result
    text bank
    jsonb documents
    jsonb evidence
  }
  actions {
    uuid id PK
    uuid case_id FK
    text purpose
    text type
    text status
    jsonb request
    jsonb result
  }
  llm_calls {
    bigint id PK
    uuid case_id FK
    text purpose
    text model
    integer input_tokens
    integer output_tokens
    numeric cost_usd
  }
  case_banks {
    uuid case_id PK
    text bank PK
    text role PK
  }
  case_messages {
    uuid run PK
    text message_id PK
    uuid case_id FK
    jsonb payload
  }
  case_transfers {
    uuid case_id PK
    text ref PK
    text from_account
    text to_account
    integer amount
    integer stolen_part
    integer hop
  }
  freezes {
    uuid run PK
    text freeze_id PK
    uuid case_id FK
    text account_id
    integer amount
    text kind
    text status
    text basis
    timestamptz expires_at
  }
  case_links {
    uuid a PK
    uuid b PK
    text account_id PK
  }
```

`case_messages` and `freezes` also belong to a run. The id of an action is its `Idempotency-Key`. The `bank` of a step is the bank whose records it shows.

Portal accounts:

```mermaid
erDiagram
  banks |o--o{ users : "officers"
  banks ||--o{ notices : "writes"
  users ||--o{ sessions : "signed in"
  users |o--o{ notices : "changed by"

  banks {
    text id PK
    text name
  }
  users {
    uuid id PK
    text email
    text password_hash
    text role "ADMIN or OFFICER"
    text bank FK "empty for an admin"
    text status "PENDING, APPROVED or SUSPENDED"
  }
  sessions {
    text token_hash PK
    uuid user_id FK
    timestamptz expires_at
  }
  notices {
    uuid id PK
    text bank FK
    text title
    text body
    uuid updated_by FK
  }
```

## 5. The life of a temporary freeze

The case engine confirms as soon as the evidence is complete. Until then it renews the freeze well before it ends.

Only Neon Bank's rule `NB-C14` makes temporary freezes today. Such a freeze lasts 30 minutes. Asking again on the same case renews it, and confirming it in time makes it permanent. If a bank withdraws a rule, the freezes made under it come under review and must be confirmed again (City Notice 1, point 6).

```mermaid
stateDiagram-v2
  state "STARTING" as Starting
  state "ACTIVE, temporary" as Temporary
  state "ACTIVE, permanent" as Permanent
  state "UNDER_REVIEW" as Review
  state "LAPSED" as Lapsed
  state "RELEASED" as Released
  [*] --> Starting : request with trace and statement
  Starting --> Temporary : the bank freezes the amount
  Temporary --> Temporary : asked again in time
  Temporary --> Permanent : confirmed in time
  Temporary --> Lapsed : 30 minutes without a confirmation
  Temporary --> Review : the bank withdraws the rule
  Permanent --> Review : the bank withdraws the rule
  Review --> Permanent : confirmed under the new rule
  Temporary --> Released : the owner's explanation is true
  Permanent --> Released : the owner's explanation is true
  Lapsed --> [*]
  Released --> [*]
```

To confirm, Neon wants a trace, and above 25,000 Tk also the police report. `planConfirm` in `src/brain/plan-freeze.ts` accepts a report only if its amount and payment match the bank records.

An explanation counts as true only if nothing in the bank records disagrees and something supports it (`src/brain/release.ts`). The freeze also stays if the account itself is judged FREEZE, or if the frozen payment cannot be loaded.

## 6. Who sees what in the portal

A bank sees a case only if the caller is its customer (HOME) or the money passed through its accounts (HOLDER). The server removes the rest before it answers (`src/portal/access.ts`).

```mermaid
flowchart TD
  User["Request to the portal"] --> Approved{"Signed in<br/>and approved?"}
  Approved -->|"no"| Nothing["No bank data"]
  Approved -->|"admin"| Admin["ADMIN view<br/>every case in full"]
  Approved -->|"officer"| Part{"Is the officer's bank<br/>part of this case?"}
  Part -->|"no"| Hidden["404, case not found"]
  Part -->|"bank of the caller"| Home["HOME view<br/>the caller and the own bank in full"]
  Part -->|"money passed through"| Holder["HOLDER view<br/>the own bank in full, no caller"]
```

| Part of a case | ADMIN | HOME | HOLDER |
|---|---|---|---|
| Caller's name and id | yes | yes | "Customer of BCB" |
| Message to the caller, report to the bank | yes | yes, account ids are not masked | hidden |
| Steps with the records of the own bank | yes | yes | yes |
| Steps with the records of another bank | yes | bank, kind, time and result | bank, kind, time and result |
| Steps without bank records | yes | yes, with account ids of other banks masked in title and detail | the same, but without the caller's name, without `data`, and without the detail of UNDERSTAND and REPLY steps |
| Transfers | yes | account ids of other banks masked | account ids of other banks masked |
| Freezes at another bank | yes | bank, amount and status | bank, amount and status |
| Linked cases | all | those the bank may open, and a count of the rest | those the bank may open, and a count of the rest |
| LLM cost of the case | yes | yes | yes |
| Phone numbers in Latin digits | removed | removed | removed |
