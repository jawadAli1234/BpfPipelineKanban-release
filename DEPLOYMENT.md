# Deployment Guide

## Part 1 — Installing the packaged solution

### Prerequisites
- A Dataverse environment with System Customizer or System Administrator access
- An existing, active Business Process Flow on the table you want this on
- The managed solution `.zip` from this repo's [Releases](../../releases) page

### Steps

1. [make.powerapps.com](https://make.powerapps.com) → **Solutions → Import solution** → select the zip
2. Go to the table's **Views**, open the view you want the board on
3. **Components** → **Add a component** → find **BPF Pipeline Kanban**
4. Set the properties:
   - `processName` (required) — the exact name of the active BPF, e.g. `Sales Process`
   - `valueField` (optional) — a currency/number column to total per column
   - `alwaysShowStageFields` (optional, Yes/No) — see the README
5. Enable for Web, **Save and publish**
6. Open the table's records, **Show As** → your control

## Part 2 — Verifying your BPF before you trust this control against it

This control reads your Business Process Flow's stage definitions from a semi-structured internal format, not a clean documented API. Before deploying, it's worth confirming your BPF's `clientdata` actually has the shape this control expects.

### Step 1 — Find your active BPF and its real workflow ID

```js
fetch(`/api/data/v9.2/workflows?$select=name,primaryentity,category&$filter=category eq 4 and statecode eq 1`, {
  headers: { "OData-MaxVersion": "4.0", "OData-Version": "4.0", Accept: "application/json" }
}).then(r => r.json()).then(d => console.log(JSON.stringify(d.value.map(w => ({name: w.name, primaryentity: w.primaryentity})), null, 2)));
```

Confirm your target process shows up with the right `primaryentity`. Tables can have more than one active BPF/task-flow — make sure you've got the actual pipeline one, not an unrelated checklist flow.

### Step 2 — Inspect the raw clientdata

```js
fetch(`/api/data/v9.2/workflows?$select=clientdata&$filter=name eq 'YOUR_PROCESS_NAME' and category eq 4 and statecode eq 1`, {
  headers: { "OData-MaxVersion": "4.0", "OData-Version": "4.0", Accept: "application/json" }
}).then(r => r.json()).then(d => console.log(d.value[0].clientdata));
```

Look for `"__class":"StageStep:..."` entries (your real stages, each with a `stepLabels.list[0].labelId` that should match a real `processstage` GUID) and nested `"__class":"StepStep:..."` entries with an `isProcessRequired` flag and a `dataFieldName` — that's what this control extracts as required fields.

### Step 3 — Confirm where stage progress is actually tracked

Some environments track BPF progress directly on the record (`stageid`, `processid`, `traversedpath` fields); others — notably tables with more than one active BPF — use a separate instance table instead. Confirm which applies to you:

```js
fetch(`/api/data/v9.2/YOUR_ENTITY_SET_NAME(SOME_RECORD_GUID)?$select=stageid,processid,traversedpath`, {
  headers: { "OData-MaxVersion": "4.0", "OData-Version": "4.0", Accept: "application/json" }
}).then(r => r.json()).then(d => console.log(JSON.stringify(d, null, 2)));
```

If these come back `null` even on a record you know has progressed through the BPF, your environment likely uses the separate instance-table pattern instead (e.g. `opportunitysalesprocesses` for the standard Opportunity Sales Process). This control is built against that pattern — if your table's instance table has a different name, the relevant logical name (currently hardcoded in `index.ts` as `"opportunitysalesprocess"` / `"opportunitysalesprocesses"`) needs to be updated to match.

### Step 4 — Confirm the instance table's real name if it's not Opportunity

Open a record's BPF network traffic directly: with DevTools open (Network tab, filtered to Fetch/XHR, the record's GUID in the search filter), click "Next Stage" on the real BPF bar and look for a `$batch` request containing a PATCH to a table other than your main entity — its `@odata.context` will name the real instance table.

## Part 3 — Building from source

### Prerequisites
- Node.js LTS, .NET SDK, Power Platform CLI
- `pac auth create --url https://yourorg.crm.dynamics.com`

### Scaffold and build

```
pac pcf init --namespace YourNamespace --name BpfPipelineKanban --template dataset --run-npm-install
```

Copy in `ControlManifest.Input.xml`, `index.ts`, and `css/BpfPipelineKanban.css` from this repo, overwriting the placeholders.

```
npm start
```

Confirms a clean compile.

```
pac pcf push --publisher-prefix yourprefix
```

### Package for distribution

Same as the sibling Pipeline Kanban project — create a solution containing the control, **Export → Managed**, attach that zip to a GitHub Release.

### Versioning reminder

Bump the `version` attribute in `ControlManifest.Input.xml` before every re-push — Dataverse uses it to decide whether to actually replace the compiled bundle. This control went through several real fixes in one evening where an unbumped version meant a "successful" push kept serving stale code; verify by checking the deployed `bundle.js` in the Network tab for a string unique to your latest change before trusting a fix has landed.

## Real bugs found building this (useful context if you extend it)

- **Lookup fields select differently than plain fields.** `$select=fieldname` returns nothing at all for a lookup — you need `$select=_fieldname_value`. This bit us twice across two different controls in this project.
- **A lookup's `@odata.bind` navigation property name can differ in casing from its logical field name** (confirmed live: field `nw_testbox` binds via `nw_TestBox`, not `nw_testbox`). Standard system lookups happen to match, which is why this went unnoticed until testing a custom one. Resolve it from `ManyToOneRelationships` metadata rather than assuming.
- **A naive pluralization heuristic for OData collection names is wrong for ~3.4% of tables** in a real, mostly-standard environment — including several with entirely custom collection names no pattern could derive. Resolve `EntitySetName` from metadata instead.
- **Boolean "required" fields need a type-aware emptiness check.** `false` is a real, present value — it satisfies a generic null/undefined/empty-string check, but for a checklist-style "mark complete" field, only `true` actually clears the requirement.
- **A field can show a red asterisk on the form without being BPF-stage-required.** Dataverse has two independent "required" concepts — table-level Business Required (blocks saving the record) and BPF stage-level "process required" (blocks advancing the stage). They don't imply each other.
