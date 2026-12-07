/**
 * The one shape every Ignav function shares: a table function that asks DuckDB
 * for the caller's `ignav` secret at bind, makes exactly one API request, and
 * streams the answer as a single Arrow batch.
 */

import {
  batchFromColumns,
  defineTableFunction,
  type FunctionExample,
  schema,
  type TableFunctionConfig,
  type VgiField,
  type VgiFunction,
} from "@query-farm/vgi";
import { requireApiKey, SECRET_TYPE } from "./api.ts";
import { toColumns } from "./rows.ts";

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
