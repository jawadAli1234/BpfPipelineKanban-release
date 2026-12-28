# BPF Pipeline Kanban

A Power Apps component framework (PCF) dataset control for Dynamics 365 / Dataverse — a drag-and-drop Kanban board driven by a real **Business Process Flow**, with sequential-only stage movement and real required-field validation, including automatic instance creation for records that haven't engaged the process yet.

![BPF Pipeline Kanban board](screenshots/hero-board.png)

## Why this exists

[Pipeline Kanban](https://github.com/jawadAli1234/pipeline-kanban) (a sibling project) groups records by any Choice column — simple and safe, but it can't drive an actual Business Process Flow, since BPF stage tracking lives in a separate instance table with its own validation rules, not a plain field on the record. This control does that properly: it reads your BPF's real stage definitions directly from Dataverse, enforces the same "one stage at a time" rule the native BPF bar enforces, and validates required fields before letting a card advance — with a popup to fix what's missing, right from the board.

## What it does

- **Reads your real BPF stage definitions** — names, order, and required fields — directly from the process's own configuration, not a hardcoded list
- **Sequential-only movement** — forward one stage or back one stage, matching how the native BPF bar behaves. Attempting to skip stages is rejected with a clear message
- **Required-field validation before advancing** — checks the actual field values on the record, correctly handling Lookups, Option Sets, Booleans, dates, and numbers
- **A real popup, not a dead end** — when something's missing, choose to either fill it right there (with the correct input type per field — including a native record picker for lookups) or open the full record to edit it, with the move completing automatically once it's filled in
- **"Always show stage fields" mode** — an optional setting that pops up every stage's full field list (required and optional) on every move, for teams that want a review step regardless of whether anything's strictly missing. Existing values are pre-filled, so nothing gets accidentally blanked out
- **Handles records that haven't started the process yet** — creates the BPF instance record automatically the first time a fresh record is dragged forward
- **Works on any table with a Business Process Flow** — built-in or custom; the table that stores the progress is looked up from the process itself
- **Per-column value totals** and a stage-progression color gradient across columns, so pipeline order reads visually left to right

![Required-fields popup](screenshots/required-fields-modal.png)

## Installation

### Option A — Install the packaged solution (recommended)

1. Download the latest managed solution `.zip` from this repo's [Releases](../../releases) page
2. In [make.powerapps.com](https://make.powerapps.com), **Solutions → Import solution**, select the zip
3. Open the view you want this on (e.g. an Opportunity view) → **Components** → add **BPF Pipeline Kanban**
4. Set the properties:
   - `processName` — the exact name of your active Business Process Flow, e.g. `Sales Process`
   - `valueField` — optional, a currency/number column to total per column, e.g. `estimatedvalue`
   - `alwaysShowStageFields` — optional, Yes/No, see above
5. Save and publish, then switch the view to this control via **Show As**

Full step-by-step: see [DEPLOYMENT.md](DEPLOYMENT.md).

### Option B — Build from source

```
pac pcf init --namespace YourNamespace --name BpfPipelineKanban --template dataset --run-npm-install
```

Copy this repo's `BpfPipelineKanban/` files into the generated project, overwriting the placeholders.

## How it actually reads your BPF (worth understanding before you rely on this)

Getting a BPF's real stage order and required fields isn't exposed through a clean, officially documented API — the reliable source is the `clientdata` JSON blob on the process's underlying `workflow` record, which is the same semi-structured format the BPF designer itself reads and writes. This control parses that generically (looking for the `__class` type markers Dataverse embeds on each node — `StageStep`, `StepStep`, `ControlStep`) rather than assuming one fixed schema, but it was built and verified against one real "Sales Process" BPF, not the full space of possible BPF configurations. See [DEPLOYMENT.md](DEPLOYMENT.md) for how to inspect your own process's `clientdata` before trusting this against it.

## Known limitations

- **Totals don't convert currencies** — if records use different currencies, use a base-currency column such as `estimatedvalue_base` as the value field
- **2,000 records per board** — all pages of the view load automatically up to that limit; above it, the board says that counts and totals cover only the loaded records
- **One table per process** — stages that belong to a different table (for example a Lead-to-Opportunity process) aren't supported

- **No support for BPF branching/conditional paths** — assumes a simple linear stage list
- **Related-record-count style requirements aren't supported** — if a BPF step requires "at least one related X exists" rather than a field value, this control has no way to detect that (we confirmed one real case that looked like this was actually a Boolean checklist flag underneath, not a true related-record check — but a genuine one could exist elsewhere and would currently be silently missed)
- **`processName` requires an exact string match** against the active workflow's name
- **One card at a time** — no multi-select drag

## License

MIT — see [LICENSE](LICENSE).
