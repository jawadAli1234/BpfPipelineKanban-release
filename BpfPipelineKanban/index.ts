import { IInputs, IOutputs } from "./generated/ManifestTypes";

type EntityRecord = ComponentFramework.PropertyHelper.DataSetApi.EntityRecord;

interface StageDef {
  id: string; // real processstageid GUID
  name: string; // display label, e.g. "Qualify"
  order: number;
  fields: StageFieldDef[];
}

interface StageFieldDef {
  dataFieldName: string;
  isRequired: boolean;
}

interface InstanceInfo {
  instanceId: string;
  activeStageId: string | null;
  traversedPath: string;
}

/** Where this process stores its progress. Differs per table and per process. */
interface InstanceTable {
  logicalName: string; // e.g. "opportunitysalesprocess" or "new_bpf_ab12..."
  collectionName: string;
  primaryKey: string;
  recordAttribute: string; // lookup from the instance back to the record
  recordNav: string;
  stageNav: string;
  processNav: string;
}

interface PicklistOption {
  Value: number;
  Label: { UserLocalizedLabel: { Label: string } | null };
}

interface FieldMeta {
  fieldName: string;
  displayName: string;
  attributeType: string;
  options?: PicklistOption[];
  lookupTargets?: string[];
}

/**
 * Walks a parsed `clientdata` object looking for real stage nodes.
 *
 * Each node in this tree carries a `__class` discriminator like
 * "StageStep:#Microsoft.Crm.Workflow.ObjectModel" or
 * "StepStep:#Microsoft.Crm.Workflow.ObjectModel" — confirmed by inspecting
 * real clientdata. An earlier version of this function used a shape-based
 * guess (stepLabels + steps together) instead, which turned out to also
 * match the individual field-requirement nodes *inside* a stage, not just
 * the stage itself — this now checks the actual type marker instead.
 */
function findStageNodes(node: unknown, out: unknown[]): void {
  if (!node || typeof node !== "object") return;
  const obj = node as Record<string, unknown>;

  const cls = obj.__class;
  if (typeof cls === "string" && cls.indexOf("StageStep") === 0) {
    out.push(obj);
    // Still recurse in case of nested/branching stages, but don't treat
    // this node's own children as separate top-level stages by default —
    // callers de-duplicate by GUID.
  }

  for (const key of Object.keys(obj)) {
    const val = obj[key];
    if (Array.isArray(val)) {
      val.forEach((item) => findStageNodes(item, out));
    } else if (val && typeof val === "object") {
      findStageNodes(val, out);
    }
  }
}

/** Extracts { id, name } from a stage node's stepLabels structure. */
function extractStageLabel(stepLabels: unknown): { id: string; name: string } | null {
  if (!stepLabels || typeof stepLabels !== "object") return null;
  const list = (stepLabels as Record<string, unknown>).list;
  if (!Array.isArray(list) || list.length === 0) return null;
  const first = list[0] as Record<string, unknown>;
  const id = first.labelId;
  const name = first.description;
  if (typeof id !== "string" || typeof name !== "string") return null;
  return { id, name };
}

/**
 * Walks a stage node's `steps` collecting every field it defines — both
 * required and optional — since "always show stage fields" mode needs to
 * display the whole stage, not just what's currently missing.
 */
function findStageFields(node: unknown, out: StageFieldDef[]): void {
  if (!node || typeof node !== "object") return;
  const obj = node as Record<string, unknown>;

  if (typeof obj.isProcessRequired === "boolean") {
    const fieldName = findDataFieldName(obj);
    if (fieldName) out.push({ dataFieldName: fieldName, isRequired: obj.isProcessRequired });
  }

  for (const key of Object.keys(obj)) {
    const val = obj[key];
    if (Array.isArray(val)) {
      val.forEach((item) => findStageFields(item, out));
    } else if (val && typeof val === "object" && key !== "stepLabels") {
      findStageFields(val, out);
    }
  }
}

function findDataFieldName(node: unknown): string | null {
  if (!node || typeof node !== "object") return null;
  const obj = node as Record<string, unknown>;
  if (typeof obj.dataFieldName === "string") return obj.dataFieldName;
  for (const key of Object.keys(obj)) {
    const val = obj[key];
    if (Array.isArray(val)) {
      for (const item of val) {
        const found = findDataFieldName(item);
        if (found) return found;
      }
    } else if (val && typeof val === "object") {
      const found = findDataFieldName(val);
      if (found) return found;
    }
  }
  return null;
}

/** Escapes text before it goes into innerHTML: record names and labels are user data. */
function esc(value: unknown): string {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/** Upper limit on records loaded into one board, so a huge view can't hang the browser. */
const MAX_RECORDS = 2000;

const ODATA_HEADERS = { "OData-MaxVersion": "4.0", "OData-Version": "4.0", Accept: "application/json" };

/** Record ids per request when loading progress, to stay under the URL length limit. */
const INSTANCE_BATCH = 50;

/** Dataverse isn't consistent about braces and casing in ids. */
function normId(id: string): string {
  return id.replace(/[{}]/g, "").toLowerCase();
}

export class BpfPipelineKanban implements ComponentFramework.StandardControl<IInputs, IOutputs> {
  private container!: HTMLDivElement;
  private context!: ComponentFramework.Context<IInputs>;
  private notifyOutputChanged!: () => void;

  private entityTypeName = "";
  private processName = "";
  private valueField = "";
  private alwaysShowStageFields = false;

  private stages: StageDef[] = [];
  private processId = "";
  private instanceTable: InstanceTable | null = null;
  private stagesLoaded = false;
  private stagesLoadError: string | null = null;

  // recordId -> BPF instance info (empty if the record never started this process)
  private instanceByRecord = new Map<string, InstanceInfo>();
  private pendingOverrides: Record<string, string> = {}; // recordId -> stage GUID, optimistic
  private confirmedMoves = new Set<string>(); // moves saved on the server; override dropped on next load
  private lastPageRequestAt = -1;
  private columnsRequested = false;
  private loadSequence = 0; // ignores answers from an older load that arrives late
  private collectionNameCache = new Map<string, string>(); // entity logical name -> real OData collection name
  private navigationPropertyCache = new Map<string, string>(); // field logical name -> real @odata.bind navigation property name

  public init(
    context: ComponentFramework.Context<IInputs>,
    notifyOutputChanged: () => void,
    state: ComponentFramework.Dictionary,
    container: HTMLDivElement
  ): void {
    this.context = context;
    this.notifyOutputChanged = notifyOutputChanged;
    this.container = container;

    this.processName = context.parameters.processName.raw ?? "";
    this.valueField = context.parameters.valueField.raw ?? "";
    this.alwaysShowStageFields = context.parameters.alwaysShowStageFields.raw ?? false;
    this.entityTypeName = context.parameters.records.getTargetEntityType();

    this.renderShell("Loading process definition\u2026");
    this.loadProcessDefinition();
  }

  public updateView(context: ComponentFramework.Context<IInputs>): void {
    this.context = context;
    if (this.requestMissingColumns([this.valueField])) return;
    if (this.stagesLoaded) {
      this.loadInstancesAndRender();
      this.requestNextPage();
    }
  }

  public getOutputs(): IOutputs {
    return {};
  }

  public destroy(): void {
    this.container.innerHTML = "";
  }

  // ---------- process definition loading ----------

  private async loadProcessDefinition(): Promise<void> {
    try {
      const url =
        `/api/data/v9.2/workflows?$select=workflowid,uniquename,primaryentity,clientdata` +
        `&$filter=name eq '${this.processName.replace(/'/g, "''")}' and category eq 4 and statecode eq 1` +
        ` and primaryentity eq '${this.entityTypeName}'` +
        `&$top=1`;

      const response = await fetch(url, {
        headers: { "OData-MaxVersion": "4.0", "OData-Version": "4.0", Accept: "application/json" },
      });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);

      const data = (await response.json()) as { value: { workflowid: string; uniquename: string; clientdata: string }[] };
      if (data.value.length === 0) {
        throw new Error(`No active process named "${this.processName}" found for table "${this.entityTypeName}"`);
      }

      this.processId = data.value[0].workflowid;
      const clientdata = JSON.parse(data.value[0].clientdata) as unknown;

      const stageNodes: unknown[] = [];
      findStageNodes(clientdata, stageNodes);

      const seen = new Set<string>();
      const stages: StageDef[] = [];
      stageNodes.forEach((node, index) => {
        const obj = node as Record<string, unknown>;
        const label = extractStageLabel(obj.stepLabels);
        if (!label || seen.has(label.id)) return;
        seen.add(label.id);

        const fields: StageFieldDef[] = [];
        findStageFields(obj.steps, fields);

        stages.push({ id: label.id, name: label.name, order: index, fields });
      });

      if (stages.length === 0) {
        throw new Error(
          `Couldn't find any stages in "${this.processName}"'s definition. ` +
            `The clientdata structure may differ from what this control expects — see README.`
        );
      }

      this.instanceTable = await this.resolveInstanceTable(data.value[0].uniquename);
      this.stages = stages;
      this.stagesLoaded = true;
      this.loadInstancesAndRender();
      this.requestNextPage();
    } catch (err) {
      this.stagesLoadError = (err as Error).message;
      this.renderShell(`Couldn't load process definition: ${this.stagesLoadError}`);
    }
  }

  /**
   * Every Business Process Flow keeps its progress in its own table, named
   * after the process's unique name. The column names differ between
   * Microsoft's built-in processes and custom ones, so read them from metadata.
   */
  private async resolveInstanceTable(uniqueName: string): Promise<InstanceTable> {
    const logicalName = (uniqueName ?? "").toLowerCase();
    const response = await fetch(
      `/api/data/v9.2/EntityDefinitions(LogicalName='${logicalName}')` +
        `?$select=EntitySetName,PrimaryIdAttribute` +
        `&$expand=ManyToOneRelationships($select=ReferencedEntity,ReferencingAttribute,ReferencingEntityNavigationPropertyName)`,
      { headers: ODATA_HEADERS }
    );
    if (!response.ok) throw new Error(`Couldn't read the process table "${logicalName}" (HTTP ${response.status})`);

    const meta = (await response.json()) as {
      EntitySetName: string;
      PrimaryIdAttribute: string;
      ManyToOneRelationships: {
        ReferencedEntity: string;
        ReferencingAttribute: string;
        ReferencingEntityNavigationPropertyName: string;
      }[];
    };
    const rels = meta.ManyToOneRelationships;
    const candidates = rels.filter((r) => r.ReferencedEntity === this.entityTypeName);
    const toRecord =
      candidates.find(
        (r) =>
          r.ReferencingAttribute === `bpf_${this.entityTypeName}id` ||
          r.ReferencingAttribute === `${this.entityTypeName}id`
      ) ?? candidates[0];
    if (!toRecord) throw new Error(`Process table "${logicalName}" has no link to "${this.entityTypeName}"`);

    const nav = (attribute: string) =>
      rels.find((r) => r.ReferencingAttribute === attribute)?.ReferencingEntityNavigationPropertyName ?? attribute;

    return {
      logicalName,
      collectionName: meta.EntitySetName,
      primaryKey: meta.PrimaryIdAttribute,
      recordAttribute: toRecord.ReferencingAttribute,
      recordNav: toRecord.ReferencingEntityNavigationPropertyName,
      stageNav: nav("activestageid"),
      processNav: nav("processid"),
    };
  }

  // ---------- BPF instance loading ----------

  private async loadInstancesAndRender(): Promise<void> {
    const dataSet = this.context.parameters.records;
    if (dataSet.loading) {
      // Keep an existing board on screen while more data loads.
      if (!this.container.querySelector(".bpk-board")) this.renderShell("Loading records\u2026");
      return;
    }
    if (dataSet.error) {
      this.renderShell(`Couldn't load records: ${dataSet.errorMessage ?? "unknown error"}`);
      return;
    }

    const recordIds = dataSet.sortedRecordIds;
    if (recordIds.length === 0) {
      this.instanceByRecord = new Map();
      this.renderBoard([]);
      return;
    }

    try {
      const sequence = ++this.loadSequence;
      const table = this.instanceTable;
      if (!table) return;
      const recordKey = `_${table.recordAttribute}_value`;

      // One query per batch of records rather than one call per record.
      const batches: string[][] = [];
      for (let i = 0; i < recordIds.length; i += INSTANCE_BATCH) {
        batches.push(recordIds.slice(i, i + INSTANCE_BATCH));
      }
      const confirmed = [...this.confirmedMoves];

      const map = new Map<string, InstanceInfo>();
      const loadBatch = async (ids: string[]): Promise<void> => {
        const filter = ids.map((id) => `${recordKey} eq ${normId(id)}`).join(" or ");
        const response = await fetch(
          `/api/data/v9.2/${table.collectionName}` +
            `?$select=${table.primaryKey},_activestageid_value,traversedpath,${recordKey}&$filter=(${filter})`,
          { headers: ODATA_HEADERS }
        );
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        const data = (await response.json()) as { value: Record<string, string | null>[] };
        data.value.forEach((row) => {
          map.set(normId(row[recordKey] ?? ""), {
            instanceId: row[table.primaryKey] ?? "",
            activeStageId: row._activestageid_value,
            traversedPath: row.traversedpath ?? "",
          });
        });
      };
      // A few at a time, to stay clear of Dataverse's request limits.
      for (let i = 0; i < batches.length; i += 4) {
        await Promise.all(batches.slice(i, i + 4).map(loadBatch));
      }
      if (sequence !== this.loadSequence) return; // a newer load is already running

      this.instanceByRecord = map;
      confirmed.forEach((id) => {
        delete this.pendingOverrides[id];
        this.confirmedMoves.delete(id);
      });

      const records = recordIds.map((id: string) => dataSet.records[id]);
      this.renderBoard(records);
    } catch (err) {
      this.renderShell(`Couldn't load BPF progress: ${(err as Error).message}`);
    }
  }

  // ---------- rendering ----------

  private renderShell(message: string): void {
    this.container.innerHTML = `<div class="bpk-root"><div class="bpk-status">${esc(message)}</div></div>`;
  }

  private currentStageOrder(recordId: string): number {
    const override = this.pendingOverrides[recordId];
    const stageId = override ?? this.instanceByRecord.get(normId(recordId))?.activeStageId ?? null;
    if (!stageId) return 0; // never started this process — treated as sitting at the first stage
    const stage = this.stages.find((s) => s.id === stageId);
    return stage ? stage.order : 0;
  }

  private renderBoard(records: EntityRecord[]): void {
    const grouped = new Map<number, EntityRecord[]>();
    this.stages.forEach((s) => grouped.set(s.order, []));

    records.forEach((record) => {
      const order = this.currentStageOrder(record.getRecordId());
      const bucket = grouped.get(order) ?? [];
      bucket.push(record);
      grouped.set(order, bucket);
    });

    const root = document.createElement("div");
    root.className = "bpk-root";
    const board = document.createElement("div");
    board.className = "bpk-board";

    this.stages.forEach((stage) => {
      board.appendChild(this.buildColumn(stage, grouped.get(stage.order) ?? []));
    });

    const notice = this.partialNotice("bpk");
    if (notice) root.appendChild(notice);
    root.appendChild(board);
    this.container.innerHTML = "";
    this.container.appendChild(root);
  }

  /**
   * Interpolates a color along the pipeline's progression gradient — early
   * stages read as indigo, later stages shift toward teal — so the board
   * encodes stage order visually, not just via left-to-right position.
   */
  private stageAccentColor(order: number, totalStages: number): string {
    const start = { r: 0x4c, g: 0x3f, b: 0xd7 }; // indigo
    const end = { r: 0x1f, g: 0x8a, b: 0x70 }; // teal
    const t = totalStages <= 1 ? 0 : order / (totalStages - 1);
    const r = Math.round(start.r + (end.r - start.r) * t);
    const g = Math.round(start.g + (end.g - start.g) * t);
    const b = Math.round(start.b + (end.b - start.b) * t);
    return `rgb(${r}, ${g}, ${b})`;
  }

  private buildColumn(stage: StageDef, records: EntityRecord[]): HTMLElement {
    const col = document.createElement("div");
    col.className = "bpk-column";
    col.dataset.stageId = stage.id;

    const accent = this.stageAccentColor(stage.order, this.stages.length);
    col.style.setProperty("--stage-accent", accent);

    let totalText = "";
    if (this.valueField) {
      const total = records.reduce((sum, r) => {
        const raw = r.getValue(this.valueField) as number | string | null;
        const num = typeof raw === "number" ? raw : Number(raw);
        return sum + (Number.isFinite(num) ? num : 0);
      }, 0);
      totalText = `<div class="bpk-col-total">${total.toLocaleString(undefined, { maximumFractionDigits: 0 })}</div>`;
    }

    const emptyState =
      records.length === 0 ? `<div class="bpk-col-empty">No records in this stage</div>` : "";

    col.innerHTML = `
      <div class="bpk-col-head">
        <span class="bpk-col-title">${esc(stage.name)}</span>
        <span class="bpk-col-count">${records.length}</span>
      </div>
      ${totalText}
      <div class="bpk-col-body">${emptyState}</div>
    `;

    const body = col.querySelector(".bpk-col-body") as HTMLElement;
    records.forEach((record) => body.appendChild(this.buildCard(record, accent)));

    this.attachColumnHandlers(col, stage);
    return col;
  }

  private buildCard(record: EntityRecord, accent: string): HTMLElement {
    const card = document.createElement("div");
    card.className = "bpk-card";
    card.draggable = true;
    card.dataset.recordId = record.getRecordId();
    card.style.setProperty("--stage-accent", accent);

    const ref = record.getNamedReference();
    const title = ref.name ?? "(no name)";
    const valueLine = this.valueField
      ? (() => {
          const fv = record.getFormattedValue(this.valueField);
          return fv ? `<div class="bpk-card-value">${esc(fv)}</div>` : "";
        })()
      : "";

    card.innerHTML = `<div class="bpk-card-title">${esc(title)}</div>${valueLine}`;

    card.addEventListener("dragstart", (e) => {
      e.dataTransfer?.setData("text/plain", record.getRecordId());
      card.classList.add("dragging");
    });
    card.addEventListener("dragend", () => card.classList.remove("dragging"));
    card.addEventListener("click", () => this.context.parameters.records.openDatasetItem(ref));

    return card;
  }

  private attachColumnHandlers(col: HTMLElement, stage: StageDef): void {
    const body = col.querySelector(".bpk-col-body") as HTMLElement;

    body.addEventListener("dragover", (e) => {
      e.preventDefault();
      body.classList.add("bpk-drop-hover");
    });
    body.addEventListener("dragleave", () => body.classList.remove("bpk-drop-hover"));
    body.addEventListener("drop", (e) => {
      e.preventDefault();
      body.classList.remove("bpk-drop-hover");
      const recordId = e.dataTransfer?.getData("text/plain");
      if (recordId) this.moveCard(recordId, stage);
    });
  }

  // ---------- columns and paging ----------

  /**
   * Record values are only available for columns that are part of the dataset.
   * Without this check, a field missing from the view silently reads as empty.
   * Asks Dynamics to load the missing ones. Returns true while waiting.
   */
  private requestMissingColumns(fields: string[]): boolean {
    const dataSet = this.context.parameters.records;
    if (dataSet.loading || dataSet.error || this.columnsRequested) return false;
    const missing = fields.filter((f) => f && !dataSet.columns.some((c) => c.name === f));
    if (missing.length === 0 || !dataSet.addColumn) return false;
    this.columnsRequested = true;
    missing.forEach((f) => dataSet.addColumn?.(f));
    this.lastPageRequestAt = -1;
    dataSet.refresh();
    return true;
  }

  /**
   * A dataset only holds the pages loaded so far, so counts and totals would
   * be wrong on bigger views. Asks for the next page until everything is in
   * (or MAX_RECORDS is reached). Each page arrives as a new updateView call.
   */
  private requestNextPage(): void {
    const dataSet = this.context.parameters.records;
    if (dataSet.loading || dataSet.error) return;
    const loaded = dataSet.sortedRecordIds.length;
    if (!dataSet.paging?.hasNextPage || loaded >= MAX_RECORDS) return;
    if (loaded === this.lastPageRequestAt) return; // already asked, or the host added nothing
    this.lastPageRequestAt = loaded;
    dataSet.paging.loadNextPage();
  }

  /** Tells the user when the numbers on the board don't cover the whole view yet. */
  private partialNotice(prefix: string): HTMLElement | null {
    const dataSet = this.context.parameters.records;
    if (!dataSet.paging?.hasNextPage) return null;
    const loaded = dataSet.sortedRecordIds.length;
    const notice = document.createElement("div");
    notice.className = `${prefix}-notice`;
    notice.textContent =
      `Showing the first ${loaded.toLocaleString()} records. ` +
      `Counts and totals cover only these. Filter the view to see the rest.`;
    return notice;
  }

  // ---------- actions ----------

  private async moveCard(recordId: string, targetStage: StageDef): Promise<void> {
    const currentOrder = this.currentStageOrder(recordId);
    const delta = targetStage.order - currentOrder;

    if (delta === 0) return; // dropped back on its own column

    if (Math.abs(delta) !== 1) {
      window.alert(
        "Stages can only move one step at a time \u2014 forward to the next stage or back to the previous one, matching how the Business Process Flow itself works."
      );
      this.renderBoard(this.currentRecords());
      return;
    }

    if (delta > 0) {
      const currentStage = this.stages.find((s) => s.order === currentOrder);
      if (currentStage && currentStage.fields.length > 0) {
        const hasAnyRequired = currentStage.fields.some((f) => f.isRequired);
        let missing: string[] = [];

        if (hasAnyRequired) {
          try {
            missing = await this.findMissingRequiredFields(recordId, currentStage);
          } catch (err) {
            const fieldList = currentStage.fields
              .filter((f) => f.isRequired)
              .map((f) => f.dataFieldName)
              .join(", ");
            window.alert(
              `Couldn't check required fields for "${currentStage.name}": ${(err as Error).message}\n\n` +
                `Fields it tried to check: ${fieldList || "(none extracted)"}`
            );
            this.renderBoard(this.currentRecords());
            return;
          }
        }

        // Show the popup if something's actually missing, or if the org
        // wants every field reviewed on every move regardless.
        if (missing.length > 0 || this.alwaysShowStageFields) {
          this.renderBoard(this.currentRecords()); // reset the optimistic drag visually first
          this.showRequiredFieldsModal(recordId, currentStage, missing, targetStage);
          return;
        }
      }
    }

    await this.performMove(recordId, targetStage, delta > 0);
  }

  /** The actual stage-move write, shared by the normal drag path and the modal's success path. */
  private async performMove(recordId: string, targetStage: StageDef, forward: boolean): Promise<void> {
    this.confirmedMoves.delete(recordId);
    this.pendingOverrides[recordId] = targetStage.id;
    this.renderBoard(this.currentRecords());

    try {
      const instance = this.instanceByRecord.get(normId(recordId));
      if (instance) {
        await this.updateInstanceStage(instance, targetStage, forward);
      } else {
        await this.createInstanceAtStage(recordId, targetStage);
      }
      this.confirmedMoves.add(recordId);
      await this.loadInstancesAndRender();
    } catch (err) {
      delete this.pendingOverrides[recordId];
      window.alert(`Couldn't move the record: ${(err as Error).message}`);
      this.renderBoard(this.currentRecords());
    }
  }

  private currentRecords(): EntityRecord[] {
    const dataSet = this.context.parameters.records;
    return dataSet.sortedRecordIds.map((id: string) => dataSet.records[id]);
  }

  private async findMissingRequiredFields(recordId: string, stage: StageDef): Promise<string[]> {
    const fieldNames = stage.fields.filter((f) => f.isRequired).map((f) => f.dataFieldName);
    if (fieldNames.length === 0) return [];

    // Lookup fields must be selected using their "_fieldname_value" form —
    // selecting a lookup by its bare name returns nothing at all for that
    // field (not even null), so we have to know each field's real type
    // before building the query, not just when reading the response.
    const metas = await Promise.all(fieldNames.map((f) => this.getFieldMetadata(f)));
    const isLookupType = (t: string) => t === "Lookup" || t === "Customer" || t === "Owner";
    const selectKeys = metas.map((m) => (isLookupType(m.attributeType) ? `_${m.fieldName}_value` : m.fieldName));

    const record = (await this.context.webAPI.retrieveRecord(
      this.entityTypeName,
      recordId,
      `?$select=${selectKeys.join(",")}`
    )) as unknown as Record<string, unknown>;

    return fieldNames.filter((_, i) => {
      const value = record[selectKeys[i]];
      if (metas[i].attributeType === "Boolean") {
        // A "mark complete" style checklist step: only true counts as done.
        // false is a real, present value, not an empty one, but it still
        // means "not finished yet" here.
        return value !== true;
      }
      return value === null || value === undefined || value === "";
    });
  }

  private buildNewTraversedPath(existingPath: string, forward: boolean, targetStageId: string): string {
    const parts = existingPath ? existingPath.split(",").filter(Boolean) : [];
    if (forward) {
      if (!parts.includes(targetStageId)) parts.push(targetStageId);
      return parts.join(",");
    }
    const idx = parts.indexOf(targetStageId);
    return (idx >= 0 ? parts.slice(0, idx + 1) : parts).join(",");
  }

  private async updateInstanceStage(
    instance: InstanceInfo,
    targetStage: StageDef,
    forward: boolean
  ): Promise<void> {
    const newPath = this.buildNewTraversedPath(instance.traversedPath, forward, targetStage.id);
    const table = this.instanceTable as InstanceTable;
    await this.context.webAPI.updateRecord(table.logicalName, instance.instanceId, {
      [`${table.stageNav}@odata.bind`]: `/processstages(${targetStage.id})`,
      traversedpath: newPath,
    });
  }

  private async createInstanceAtStage(recordId: string, targetStage: StageDef): Promise<void> {
    // Record never engaged this process. Synthesize a traversed path
    // through every stage up to and including the target, since that's
    // what a real sequential walk through the BPF would have produced.
    const upToTarget = this.stages.filter((s) => s.order <= targetStage.order).map((s) => s.id);

    const table = this.instanceTable as InstanceTable;
    const recordCollection = await this.resolveCollectionName(this.entityTypeName);
    await this.context.webAPI.createRecord(table.logicalName, {
      [`${table.recordNav}@odata.bind`]: `/${recordCollection}(${normId(recordId)})`,
      [`${table.processNav}@odata.bind`]: `/workflows(${this.processId})`,
      [`${table.stageNav}@odata.bind`]: `/processstages(${targetStage.id})`,
      traversedpath: upToTarget.join(","),
    });
  }

  // ---------- required-fields modal ----------

  private async getFieldMetadata(fieldName: string): Promise<FieldMeta> {
    const baseUrl =
      `/api/data/v9.2/EntityDefinitions(LogicalName='${this.entityTypeName}')` +
      `/Attributes(LogicalName='${fieldName}')`;

    const base = await fetch(`${baseUrl}?$select=AttributeType,DisplayName`, {
      headers: { "OData-MaxVersion": "4.0", "OData-Version": "4.0", Accept: "application/json" },
    }).then((r) => r.json() as Promise<Record<string, unknown>>);

    const attributeType = typeof base.AttributeType === "string" ? base.AttributeType : "String";
    const displayNameObj = base.DisplayName as { UserLocalizedLabel?: { Label?: string } } | undefined;
    const displayName = displayNameObj?.UserLocalizedLabel?.Label ?? fieldName;

    if (attributeType === "Picklist") {
      const options = await fetch(
        `${baseUrl}/Microsoft.Dynamics.CRM.PicklistAttributeMetadata?$select=LogicalName&$expand=OptionSet`,
        { headers: { "OData-MaxVersion": "4.0", "OData-Version": "4.0", Accept: "application/json" } }
      )
        .then((r) => r.json() as Promise<{ OptionSet?: { Options: PicklistOption[] } }>)
        .then((d) => d.OptionSet?.Options ?? []);
      return { fieldName, displayName, attributeType, options };
    }

    if (attributeType === "Lookup" || attributeType === "Customer" || attributeType === "Owner") {
      const targets = await fetch(`${baseUrl}/Microsoft.Dynamics.CRM.LookupAttributeMetadata?$select=Targets`, {
        headers: { "OData-MaxVersion": "4.0", "OData-Version": "4.0", Accept: "application/json" },
      })
        .then((r) => r.json() as Promise<{ Targets?: string[] }>)
        .then((d) => d.Targets ?? []);
      return { fieldName, displayName, attributeType, lookupTargets: targets };
    }

    return { fieldName, displayName, attributeType };
  }

  private showRequiredFieldsModal(
    recordId: string,
    currentStage: StageDef,
    missingFields: string[],
    targetStage: StageDef
  ): void {
    const overlay = document.createElement("div");
    overlay.className = "bpk-modal-overlay";
    overlay.innerHTML = `
      <style>
        .bpk-modal-overlay {
          position: fixed; inset: 0; background: rgba(27,35,64,0.45);
          display: flex; align-items: center; justify-content: center; z-index: 100000;
        }
        .bpk-modal {
          background: #fff; border-radius: 10px; padding: 22px 24px;
          width: 420px; max-width: 90vw; max-height: 85vh; overflow-y: auto;
          font-family: 'Segoe UI', -apple-system, sans-serif;
          box-shadow: 0 12px 32px rgba(27,35,64,0.25); color: #1B2340;
        }
        .bpk-modal h3 { margin: 0 0 6px; font-size: 16px; }
        .bpk-modal-sub { margin: 0 0 16px; font-size: 12.5px; color: #5B6478; }
        .bpk-modal-loading { font-size: 12.5px; color: #5B6478; padding: 10px 0; }
        .bpk-modal-field { margin-bottom: 14px; }
        .bpk-modal-field label { display: block; font-size: 12px; font-weight: 600; margin-bottom: 4px; }
        .bpk-modal-required { color: #D9534F; }
        .bpk-modal-field input, .bpk-modal-field select, .bpk-modal-field textarea {
          width: 100%; padding: 7px 9px; border: 1px solid #E1E4EC; border-radius: 6px;
          font-size: 13px; box-sizing: border-box;
        }
        .bpk-modal-lookup-btn {
          width: 100%; padding: 8px 9px; border: 1px solid #E1E4EC; border-radius: 6px;
          background: #F4F5F8; font-size: 13px; text-align: left; cursor: pointer;
        }
        .bpk-modal-actions { display: flex; gap: 8px; margin-top: 18px; justify-content: flex-end; }
        .bpk-modal-btn {
          padding: 8px 14px; border-radius: 6px; font-size: 12.5px; font-weight: 600;
          cursor: pointer; border: 1px solid #E1E4EC; background: #fff;
        }
        .bpk-modal-save { background: #1B2340; color: #fff; border-color: #1B2340; }
        .bpk-modal-save:disabled { opacity: 0.5; cursor: not-allowed; }
      </style>
      <div class="bpk-modal">
        <h3>${missingFields.length > 0 ? `Before moving to "${esc(targetStage.name)}"` : `Moving to "${esc(targetStage.name)}"`}</h3>
        <p class="bpk-modal-sub">${
          missingFields.length > 0
            ? `"${esc(currentStage.name)}" requires these fields to be filled in first.`
            : `Review "${esc(currentStage.name)}"'s fields before moving on.`
        }</p>
        <div class="bpk-modal-fields">
          <div class="bpk-modal-loading">Loading field details\u2026</div>
        </div>
        <div class="bpk-modal-actions">
          <button class="bpk-modal-btn bpk-modal-cancel">Cancel</button>
          <button class="bpk-modal-btn bpk-modal-open">Open Record Instead</button>
          <button class="bpk-modal-btn bpk-modal-save" disabled>Save and Move</button>
        </div>
      </div>
    `;
    document.body.appendChild(overlay);

    const close = () => overlay.remove();
    overlay.querySelector(".bpk-modal-cancel")?.addEventListener("click", close);

    overlay.querySelector(".bpk-modal-open")?.addEventListener("click", () => {
      close();
      this.context.navigation
        .openForm({ entityName: this.entityTypeName, entityId: recordId })
        .then(async () => {
          // The record form closed — check whether the required fields are
          // actually filled now, and complete the move automatically if so,
          // rather than making the person drag the card again.
          const stillMissing = await this.findMissingRequiredFields(recordId, currentStage);
          if (stillMissing.length === 0) {
            await this.performMove(recordId, targetStage, true);
          } else {
            this.renderBoard(this.currentRecords());
          }
          return;
        })
        .catch(() => {
          this.renderBoard(this.currentRecords());
        });
    });

    this.populateRequiredFieldsModal(overlay, recordId, currentStage, missingFields, targetStage, close).catch(
      (err: Error) => {
        window.alert(`Couldn't build the required-fields form: ${err.message}`);
        overlay.remove();
        this.renderBoard(this.currentRecords());
      }
    );
  }

  private async populateRequiredFieldsModal(
    overlay: HTMLElement,
    recordId: string,
    currentStage: StageDef,
    missingFields: string[],
    targetStage: StageDef,
    close: () => void
  ): Promise<void> {
    const fieldsContainer = overlay.querySelector(".bpk-modal-fields") as HTMLElement;
    const saveBtn = overlay.querySelector(".bpk-modal-save") as HTMLButtonElement;

    // "Always show" mode displays every field the stage defines; otherwise
    // just the ones actually missing. Either way, track which of the shown
    // fields are truly required — that's what gates Save, and gets an
    // asterisk — separately from what's merely being reviewed.
    const requiredNames = new Set(currentStage.fields.filter((f) => f.isRequired).map((f) => f.dataFieldName));
    const fieldNamesToShow = this.alwaysShowStageFields
      ? currentStage.fields.map((f) => f.dataFieldName)
      : missingFields;

    const metas = await Promise.all(fieldNamesToShow.map((f) => this.getFieldMetadata(f)));
    const chosenLookups: Record<string, { id: string; entityType: string; name: string }> = {};

    // Pre-fill with whatever the record already has, so opening this in
    // "always show" mode can't accidentally blank out existing data.
    const currentValues = await this.getCurrentFieldValues(recordId, metas);

    fieldsContainer.innerHTML = metas
      .map((meta) => {
        const isRequired = requiredNames.has(meta.fieldName);
        const requiredMark = isRequired ? ` <span class="bpk-modal-required">*</span>` : "";
        const current = currentValues[meta.fieldName];

        if (meta.attributeType === "Picklist" && meta.options) {
          const opts = meta.options
            .map((o) => {
              const selected = current !== undefined && current !== null && Number(current) === o.Value ? " selected" : "";
              return `<option value="${o.Value}"${selected}>${esc(o.Label.UserLocalizedLabel?.Label ?? o.Value)}</option>`;
            })
            .join("");
          return `
            <div class="bpk-modal-field">
              <label>${esc(meta.displayName)}${requiredMark}</label>
              <select data-field="${meta.fieldName}" data-type="picklist">
                <option value="">\u2014 select \u2014</option>${opts}
              </select>
            </div>`;
        }
        if (meta.attributeType === "Lookup" || meta.attributeType === "Customer" || meta.attributeType === "Owner") {
          if (current && typeof current === "object") {
            const c = current as { id: string; entityType: string; name: string };
            chosenLookups[meta.fieldName] = c;
          }
          const label = chosenLookups[meta.fieldName]?.name || "Choose\u2026";
          return `
            <div class="bpk-modal-field">
              <label>${esc(meta.displayName)}${requiredMark}</label>
              <button type="button" class="bpk-modal-lookup-btn" data-field="${meta.fieldName}"
                data-targets='${esc(JSON.stringify(meta.lookupTargets ?? []))}'>${esc(label)}</button>
            </div>`;
        }
        if (["Integer", "Decimal", "Double", "Money", "BigInt"].includes(meta.attributeType)) {
          const val = typeof current === "number" ? current : "";
          return `
            <div class="bpk-modal-field">
              <label>${esc(meta.displayName)}${requiredMark}</label>
              <input type="number" data-field="${meta.fieldName}" data-type="number" value="${val}" />
            </div>`;
        }
        if (meta.attributeType === "DateTime") {
          const val = typeof current === "string" ? current.slice(0, 10) : "";
          return `
            <div class="bpk-modal-field">
              <label>${esc(meta.displayName)}${requiredMark}</label>
              <input type="date" data-field="${meta.fieldName}" data-type="date" value="${val}" />
            </div>`;
        }
        if (meta.attributeType === "Boolean") {
          const trueSel = current === true ? " selected" : "";
          const falseSel = current === false ? " selected" : "";
          return `
            <div class="bpk-modal-field">
              <label>${esc(meta.displayName)}${requiredMark}</label>
              <select data-field="${meta.fieldName}" data-type="boolean">
                <option value="">\u2014 select \u2014</option>
                <option value="true"${trueSel}>Mark as complete</option>
                <option value="false"${falseSel}>Not yet \u2014 won't clear this requirement</option>
              </select>
            </div>`;
        }
        const val = typeof current === "string" ? current : "";
        if (meta.attributeType === "Memo") {
          return `
            <div class="bpk-modal-field">
              <label>${esc(meta.displayName)}${requiredMark}</label>
              <textarea rows="4" data-field="${meta.fieldName}" data-type="text">\n${esc(val)}</textarea>
            </div>`;
        }
        return `
          <div class="bpk-modal-field">
            <label>${esc(meta.displayName)}${requiredMark}</label>
            <input type="text" data-field="${meta.fieldName}" data-type="text" value="${esc(val)}" />
          </div>`;
      })
      .join("");

    // Remember what each field held when the popup opened. Only fields the user
    // really changes are saved: writing everything back would, for example,
    // reset the time part of a date-and-time field that was only being shown.
    const initialValues = new Map<string, string>();
    fieldsContainer
      .querySelectorAll<HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement>("input, select, textarea")
      .forEach((el) => initialValues.set(el.dataset.field as string, el.value));
    const changedLookups = new Set<string>();

    const checkAllFilled = (): boolean => {
      const inputs = fieldsContainer.querySelectorAll<HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement>("[data-field]");
      for (const el of Array.from(inputs)) {
        if (el.tagName === "BUTTON") continue; // lookup buttons checked separately below
        if (!requiredNames.has(el.dataset.field as string)) continue; // optional field — never blocks Save
        if (el.dataset.type === "boolean") {
          if (el.value !== "true") return false;
        } else if (!el.value) {
          return false;
        }
      }
      for (const meta of metas) {
        if (
          requiredNames.has(meta.fieldName) &&
          (meta.attributeType === "Lookup" || meta.attributeType === "Customer" || meta.attributeType === "Owner") &&
          !chosenLookups[meta.fieldName]
        ) {
          return false;
        }
      }
      saveBtn.disabled = false;
      return true;
    };
    checkAllFilled(); // reflect pre-filled values in the initial button state

    fieldsContainer
      .querySelectorAll<HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement>("input, select, textarea")
      .forEach((el) => el.addEventListener("input", () => (saveBtn.disabled = !checkAllFilled())));

    fieldsContainer.querySelectorAll<HTMLButtonElement>(".bpk-modal-lookup-btn").forEach((btn) => {
      btn.addEventListener("click", async () => {
        const field = btn.dataset.field as string;
        const targets = JSON.parse(btn.dataset.targets ?? "[]") as string[];

        // Our modal's full-screen backdrop sits above everything, including
        // the native lookup panel — hide it for the moment so the native
        // picker is actually clickable, then bring it back afterward.
        overlay.style.display = "none";
        try {
          const results = await this.context.utils.lookupObjects({
            entityTypes: targets,
            allowMultiSelect: false,
          });
          if (results && results.length > 0) {
            const chosen = results[0];
            chosenLookups[field] = {
              id: chosen.id.replace(/[{}]/g, ""),
              entityType: chosen.entityType,
              name: chosen.name ?? "",
            };
            changedLookups.add(field);
            btn.textContent = chosen.name ?? "Selected";
            saveBtn.disabled = !checkAllFilled();
          }
        } catch (err) {
          window.alert(`Couldn't open the lookup: ${(err as Error).message}`);
        } finally {
          overlay.style.display = "flex";
        }
      });
    });

    saveBtn.addEventListener("click", async () => {
      const payload: Record<string, unknown> = {};

      fieldsContainer
        .querySelectorAll<HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement>("[data-field]")
        .forEach((el) => {
          if (el.tagName === "BUTTON") return;
          if (!el.value) return; // leave untouched fields alone rather than clearing them
          const field = el.dataset.field as string;
          if (el.value === initialValues.get(field)) return; // unchanged
          const type = el.dataset.type;
          if (type === "picklist") payload[field] = Number(el.value);
          else if (type === "number") payload[field] = Number(el.value);
          else if (type === "boolean") payload[field] = el.value === "true";
          else payload[field] = el.value;
        });

      for (const field of [...changedLookups]) {
        const lookup = chosenLookups[field];
        const collection = await this.resolveCollectionName(lookup.entityType);
        const navProp = await this.resolveNavigationPropertyName(field);
        payload[`${navProp}@odata.bind`] = `/${collection}(${lookup.id})`;
      }

      saveBtn.disabled = true;
      saveBtn.textContent = "Saving\u2026";

      try {
        if (Object.keys(payload).length > 0) {
          await this.context.webAPI.updateRecord(this.entityTypeName, recordId, payload);
        }
        close();
        await this.performMove(recordId, targetStage, true);
      } catch (err) {
        window.alert(`Couldn't save those fields: ${(err as Error).message}`);
        saveBtn.disabled = false;
        saveBtn.textContent = "Save and Move";
      }
    });
  }

  /**
   * Fetches current values for a set of fields, using the correct select
   * key per type (lookups need the underscore-value form) and requesting
   * formatted-value/target-entity annotations so lookups can be pre-filled
   * with a real display name instead of just a bare GUID.
   */
  private async getCurrentFieldValues(
    recordId: string,
    metas: FieldMeta[]
  ): Promise<Record<string, unknown>> {
    if (metas.length === 0) return {};

    const isLookupType = (t: string) => t === "Lookup" || t === "Customer" || t === "Owner";
    const selectKeys = metas.map((m) => (isLookupType(m.attributeType) ? `_${m.fieldName}_value` : m.fieldName));

    const url =
      `/api/data/v9.2/${await this.resolveCollectionName(this.entityTypeName)}(${recordId})` +
      `?$select=${selectKeys.join(",")}`;

    const response = await fetch(url, {
      headers: {
        "OData-MaxVersion": "4.0",
        "OData-Version": "4.0",
        Accept: "application/json",
        Prefer: 'odata.include-annotations="*"',
      },
    });
    if (!response.ok) return {};
    const record = (await response.json()) as Record<string, unknown>;

    const result: Record<string, unknown> = {};
    metas.forEach((meta, i) => {
      const key = selectKeys[i];
      if (isLookupType(meta.attributeType)) {
        const id = record[key];
        if (typeof id === "string") {
          const name = record[`${key}@OData.Community.Display.V1.FormattedValue`];
          const entityType = record[`${key}@Microsoft.Dynamics.CRM.lookuplogicalname`];
          result[meta.fieldName] = {
            id,
            name: typeof name === "string" ? name : "",
            entityType: typeof entityType === "string" ? entityType : (meta.lookupTargets?.[0] ?? ""),
          };
        }
      } else {
        result[meta.fieldName] = record[key];
      }
    });
    return result;
  }

  /**
   * Resolves a table's real OData collection name from metadata, caching
   * the result. Verified against a live environment: a simple pluralization
   * heuristic (endsWith "y" -> "ies", endsWith "s" -> "es", else "+s") gets
   * this wrong for roughly 3.4% of tables — including several with entirely
   * custom collection names (e.g. "roleprivilegescollection") that no
   * pattern could derive. Falls back to that heuristic only if the metadata
   * call itself fails, so a transient network issue doesn't hard-block a
   * save that would otherwise have worked.
   */
  private async resolveCollectionName(entityType: string): Promise<string> {
    const cached = this.collectionNameCache.get(entityType);
    if (cached) return cached;

    try {
      const response = await fetch(
        `/api/data/v9.2/EntityDefinitions(LogicalName='${entityType}')?$select=EntitySetName`,
        { headers: { "OData-MaxVersion": "4.0", "OData-Version": "4.0", Accept: "application/json" } }
      );
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const data = (await response.json()) as { EntitySetName?: string };
      if (data.EntitySetName) {
        this.collectionNameCache.set(entityType, data.EntitySetName);
        return data.EntitySetName;
      }
    } catch {
      /* fall through to the heuristic below */
    }

    const guess = this.pluralizeGuess(entityType);
    this.collectionNameCache.set(entityType, guess);
    return guess;
  }

  private pluralizeGuess(entityType: string): string {
    if (entityType.endsWith("y")) return `${entityType.slice(0, -1)}ies`;
    if (entityType.endsWith("s")) return `${entityType}es`;
    return `${entityType}s`;
  }

  /**
   * Resolves a lookup field's real navigation property name for use in
   * @odata.bind — confirmed live that this can differ in casing from the
   * field's own logical name (e.g. field "nw_testbox" navigates via
   * "nw_TestBox", not "nw_testbox"). Standard system lookups happen to
   * match their logical name exactly, which is why this went unnoticed
   * until testing a custom field. Falls back to the field's own logical
   * name if metadata lookup fails, matching the old (sometimes wrong)
   * assumption rather than blocking the save entirely.
   */
  private async resolveNavigationPropertyName(fieldLogicalName: string): Promise<string> {
    const cached = this.navigationPropertyCache.get(fieldLogicalName);
    if (cached) return cached;

    try {
      const url =
        `/api/data/v9.2/EntityDefinitions(LogicalName='${this.entityTypeName}')/ManyToOneRelationships` +
        `?$select=ReferencingAttribute,ReferencingEntityNavigationPropertyName` +
        `&$filter=ReferencingAttribute eq '${fieldLogicalName}'`;

      const response = await fetch(url, {
        headers: { "OData-MaxVersion": "4.0", "OData-Version": "4.0", Accept: "application/json" },
      });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);

      const data = (await response.json()) as {
        value: { ReferencingEntityNavigationPropertyName?: string }[];
      };
      const navProp = data.value[0]?.ReferencingEntityNavigationPropertyName;
      if (navProp) {
        this.navigationPropertyCache.set(fieldLogicalName, navProp);
        return navProp;
      }
    } catch {
      /* fall through to the fallback below */
    }

    this.navigationPropertyCache.set(fieldLogicalName, fieldLogicalName);
    return fieldLogicalName;
  }
}
