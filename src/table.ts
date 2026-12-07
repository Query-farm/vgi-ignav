/**
 * The one shape every Ignav function shares: a table function that asks DuckDB
 * for the caller's `ignav` secret at bind, makes exactly one API request, and
 * streams the answer as a single Arrow batch.
 */

import {
  batchFromColumns,
  defineRowTransformFunction,
  defineTableFunction,
  type FunctionExample,
  parentRowsMetadata,
  schema,
  type TableFunctionConfig,
  type VgiBatch,
  type VgiDataType,
  type VgiField,
  type VgiFunction,
} from "@query-farm/vgi";
import { requireApiKey, SECRET_TYPE } from "./api.ts";
import { toColumns } from "./rows.ts";

/** The most input rows one worker call receives: bounds each call's latency (one request per distinct row). */
export const INPUT_ROWS_PER_CALL = 10;
/** Distinct input rows fetched at once within a call. */
export const FETCH_CONCURRENCY = 4;

/** Cursor: whether the single request has been made. Holds no secrets. */
interface OnceState {
  done: boolean;
}

export interface IgnavTableSpec<TArgs> {
  name: string;
  description: string;
  args: TableFunctionConfig<TArgs, OnceState>["args"];
  argDefaults?: Record<string, unknown>;
  argDocs: Record<string, string>;
  argConstraints?: TableFunctionConfig<TArgs, OnceState>["argConstraints"];
  fields: readonly VgiField[];
  tags: Record<string, string>;
  examples: FunctionExample[];
  /** False for functions that need no API key (none today; kept for health checks). */
  needsKey?: boolean;
  /** Fetch and convert: one request, rows in output order. */
  run: (args: TArgs, apiKey: string) => Promise<Record<string, unknown>[]>;
}

export function defineIgnavTable<TArgs>(spec: IgnavTableSpec<TArgs>): VgiFunction {
  const outputSchema = schema([...spec.fields]);
  const needsKey = spec.needsKey ?? true;
  return defineTableFunction<TArgs, OnceState>({
    name: spec.name,
    description: spec.description,
    args: spec.args,
    argDefaults: spec.argDefaults,
    argDocs: spec.argDocs,
    argConstraints: spec.argConstraints,
    // The first bind asks DuckDB for the caller's ignav secret; the second
    // receives it (or nothing, and the IGNAV_API_KEY fallback applies).
    onBind: (params) =>
      params.resolvedSecretsProvided || !needsKey
        ? { outputSchema }
        : { outputSchema, lookupSecretTypes: [SECRET_TYPE] },
    initialState: () => ({ done: false }),
    process: async (params, state, out) => {
      if (state.done) {
        out.finish();
        return;
      }
      const apiKey = needsKey ? requireApiKey(params.secrets) : "";
      const rows = await spec.run(params.args, apiKey);
      out.emit(batchFromColumns(toColumns(rows, spec.fields), params.outputSchema));
      state.done = true;
    },
    tags: {
      ...spec.tags,
      "vgi.result_columns_schema": resultColumnsSchema(spec.fields),
    },
    examples: spec.examples,
  });
}

export interface IgnavRowSpec<TArgs> {
  name: string;
  description: string;
  /** Per-row input columns (positional): a literal gives one row, a column one row per input row. */
  inputs: Record<string, VgiDataType>;
  /** Bind-time named arguments. */
  namedArgs: Record<string, VgiDataType>;
  argDefaults: Record<string, unknown>;
  argDocs: Record<string, string>;
  /** Constraints on named arguments (enforced at bind). Inputs are validated in `run`. */
  argConstraints?: Record<string, Record<string, unknown>>;
  fields: readonly VgiField[];
  tags: Record<string, string>;
  examples: FunctionExample[];
  /** One request for one input row; `args` holds the named arguments plus that row's inputs. */
  run: (args: TArgs, apiKey: string) => Promise<Record<string, unknown>[]>;
}

/** Read the input columns of row `i`; null when any is NULL (the row is skipped). */
function inputRow(batch: VgiBatch, names: string[], i: number): Record<string, unknown> | null {
  const row: Record<string, unknown> = {};
  for (const [k, name] of names.entries()) {
    const v = (batch.getChild(name) ?? batch.getChildAt(k))?.get(i);
    if (v === null || v === undefined) return null;
    row[name] = v;
  }
  return row;
}

/**
 * A row-transform ("blended" table in-out) Ignav function: its positional
 * arguments are per-row input columns, so the same function serves
 * `f('SFO', 'JFK', DATE '2027-02-10')` and `FROM t, LATERAL f('SFO', t.dest, t.day)`.
 * Each distinct input row in a batch is one billed request; NULL rows are skipped.
 */
export function defineIgnavRowFunction<TArgs>(spec: IgnavRowSpec<TArgs>): VgiFunction {
  const outputSchema = schema([...spec.fields]);
  const names = Object.keys(spec.inputs);
  return defineRowTransformFunction<Record<string, unknown>>({
    name: spec.name,
    description: spec.description,
    args: spec.inputs,
    namedArgs: spec.namedArgs,
    argDefaults: spec.argDefaults,
    argDocs: spec.argDocs,
    argConstraints: spec.argConstraints,
    requiredSecrets: [SECRET_TYPE],
    onBind: () => ({ outputSchema }),
    inputRowsPerCall: INPUT_ROWS_PER_CALL,
    process: async (params, batch, out) => {
      const key = requireApiKey(params.secrets);
      const inputs: (Record<string, unknown> | null)[] = [];
      for (let i = 0; i < batch.numRows; i++) inputs.push(inputRow(batch, names, i));
      // One request per distinct input row, a few at a time, results in input order.
      const keyOf = (r: Record<string, unknown>) => JSON.stringify(names.map((n) => String(r[n])));
      const distinct = new Map<string, Record<string, unknown>>();
      for (const r of inputs) if (r && !distinct.has(keyOf(r))) distinct.set(keyOf(r), r);
      const results = new Map<string, Record<string, unknown>[]>();
      const queue = [...distinct.entries()];
      await Promise.all(
        Array.from({ length: Math.min(FETCH_CONCURRENCY, queue.length) }, async () => {
          for (let next = queue.shift(); next; next = queue.shift()) {
            const [k, r] = next;
            results.set(k, await spec.run({ ...params.args, ...r } as TArgs, key));
          }
        }),
      );
      const rows: Record<string, unknown>[] = [];
      const parents: number[] = [];
      inputs.forEach((r, i) => {
        if (!r) return;
        for (const row of results.get(keyOf(r)) ?? []) {
          rows.push(row);
          parents.push(i);
        }
      });
      out.emit(
        batchFromColumns(toColumns(rows, spec.fields), params.outputSchema),
        parentRowsMetadata(parents, rows.length),
      );
    },
    tags: { ...spec.tags, "vgi.result_columns_schema": resultColumnsSchema(spec.fields) },
    examples: spec.examples,
  });
}

/** The `vgi.result_columns_schema` tag for a list of output fields. */
export function resultColumnsSchema(fields: readonly VgiField[]): string {
  return JSON.stringify(
    fields.map((f) => ({ name: f.name, type: duckdbType(f), description: f.metadata.get("comment") ?? "" })),
  );
}

/** DuckDB spelling of an output column's type, for vgi.result_columns_schema. */
export function duckdbType(f: VgiField): string {
  const t = f.type as {
    typeId: number;
    bitWidth?: number;
    timezone?: string | null;
    children?: readonly VgiField[];
  };
  switch (t.typeId) {
    case 2:
      return t.bitWidth === 64 ? "BIGINT" : "INTEGER";
    case 3:
      return "DOUBLE";
    case 5:
      return "VARCHAR";
    case 6:
      return "BOOLEAN";
    case 8:
      return "DATE";
    case 10:
      return t.timezone ? "TIMESTAMP WITH TIME ZONE" : "TIMESTAMP";
    case 12: {
      const child = t.children?.[0];
      return `${child ? duckdbType(child) : "VARCHAR"}[]`;
    }
    case 13:
      return `STRUCT(${(t.children ?? []).map((c) => `${c.name} ${duckdbType(c)}`).join(", ")})`;
    default:
      return "VARCHAR";
  }
}
