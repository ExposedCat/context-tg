// An in-process document store that executes Kysely query trees.
//
// The bot is the only writer, so small tables live in memory and every write
// reaches the persistence layer (OpenSearch in production) before the query
// returns. Large tables are read from persistence by primary key on demand.
// Writes are serialized; a transaction holds the write lock until it commits
// and undoes its in-memory changes if persisting them fails.

import type {
  AggregateFunctionNode,
  AliasNode,
  BinaryOperationNode,
  ColumnUpdateNode,
  DeleteQueryNode,
  InsertQueryNode,
  OperationNode,
  OrderByItemNode,
  QueryResult,
  RawNode,
  ReferenceNode,
  SelectionNode,
  SelectQueryNode,
  TableNode,
  UnaryOperationNode,
  UpdateQueryNode,
  ValuesNode,
} from "kysely";
import {
  type ColumnSchema,
  getRowId,
  STORE_TABLES,
  type TableSchema,
} from "./schema.ts";

export type Row = Record<string, unknown>;

export type StoreChange = { table: string; id: string; row: Row | null };

export interface StorePersistence {
  /** Reads lazy tables row by row instead of caching them. */
  readonly lazy?: boolean;
  /** Creates storage for a table if needed. */
  ensure?(table: TableSchema): Promise<void>;
  /** Every row of a cached table. */
  load(table: TableSchema): Promise<Row[]>;
  /** The rows of a lazy table with these ids that exist. */
  fetch(table: TableSchema, ids: readonly string[]): Promise<Row[]>;
  /** Stores rows (or deletes them for `null`) durably before resolving. */
  write(changes: readonly StoreChange[]): Promise<void>;
}

export class StoreConstraintError extends Error {}

export type StoreUnit = {
  changes: Map<string, StoreChange>;
  undo: (() => void)[];
  /** Pending rows of lazy tables, visible to later statements of the unit. */
  lazy: Map<string, Map<string, Row | null>>;
  release: () => void;
};

type Scope = {
  table: StoreTable;
  names: readonly string[];
  row: Row;
  parent?: Scope;
};

type Context = {
  unit?: StoreUnit;
  views: Map<string, Map<string, Row>>;
};

class StoreTable {
  readonly rows = new Map<string, Row>();
  readonly columns: Map<string, ColumnSchema>;
  lastId = 0;

  constructor(readonly schema: TableSchema) {
    this.columns = new Map(
      schema.columns.map((column) => [column.name, column]),
    );
  }
}

const LOCK_WARNING_MS = 60_000;

export class DocumentStore {
  private readonly tables = new Map<string, StoreTable>();
  private lockTail: Promise<void> = Promise.resolve();

  constructor(private readonly persistence?: StorePersistence) {
    for (const schema of STORE_TABLES)
      this.tables.set(schema.name, new StoreTable(schema));
  }

  /** Loads cached tables from persistence. */
  async load(): Promise<void> {
    if (!this.persistence) return;
    for (const table of this.tables.values()) {
      await this.persistence.ensure?.(table.schema);
      if (this.isLazy(table)) continue;
      table.rows.clear();
      for (const stored of await this.persistence.load(table.schema)) {
        const row = completeRow(table, stored);
        table.rows.set(getRowId(table.schema, row), row);
        trackAutoIncrement(table, row);
      }
    }
  }

  tableSchemas(): TableSchema[] {
    return [...this.tables.values()].map(({ schema }) => schema);
  }

  async begin(): Promise<StoreUnit> {
    const release = await this.acquire();
    return { changes: new Map(), undo: [], lazy: new Map(), release };
  }

  async commit(unit: StoreUnit): Promise<void> {
    try {
      await this.flush(unit);
    } finally {
      unit.release();
    }
  }

  rollback(unit: StoreUnit): void {
    try {
      undo(unit);
    } finally {
      unit.release();
    }
  }

  async execute(
    node: OperationNode,
    unit?: StoreUnit,
  ): Promise<QueryResult<Row>> {
    if (node.kind === "SelectQueryNode") {
      const context = await this.prepare(node, unit);
      return { rows: this.select(node as SelectQueryNode, undefined, context) };
    }
    if (
      node.kind !== "InsertQueryNode" &&
      node.kind !== "UpdateQueryNode" &&
      node.kind !== "DeleteQueryNode"
    )
      throw new Error(`The document store cannot run ${describe(node)}.`);

    if (unit) {
      const context = await this.prepare(node, unit);
      return this.write(node, context);
    }
    const own = await this.begin();
    try {
      const context = await this.prepare(node, own);
      const result = this.write(node, context);
      await this.flush(own);
      return result;
    } catch (error) {
      undo(own);
      throw error;
    } finally {
      own.release();
    }
  }

  private async acquire(): Promise<() => void> {
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const previous = this.lockTail;
    this.lockTail = previous.then(() => held);
    let waiting = true;
    void previous.then(() => {
      waiting = false;
    });
    // Only a contended lock arms the warning.
    await Promise.resolve();
    const warning = waiting
      ? setTimeout(
          () =>
            console.warn(
              "Document store writes have waited over a minute; a transaction may be waiting on itself.",
            ),
          LOCK_WARNING_MS,
        )
      : undefined;
    (warning as { unref?: () => void } | undefined)?.unref?.();
    await previous;
    clearTimeout(warning);
    return release;
  }

  private async flush(unit: StoreUnit): Promise<void> {
    if (unit.changes.size === 0) return;
    if (this.persistence) {
      try {
        await this.persistence.write([...unit.changes.values()]);
      } catch (error) {
        undo(unit);
        throw error;
      }
    }
    unit.changes.clear();
    unit.undo.length = 0;
    unit.lazy.clear();
  }

  /** Loads lazy-table rows the query addresses. */
  private async prepare(
    node: OperationNode,
    unit?: StoreUnit,
  ): Promise<Context> {
    const context: Context = { unit, views: new Map() };
    if (!this.persistence?.lazy) return context;
    for (const { table, ids } of this.lazyTargets(node)) {
      const pending = unit?.lazy.get(table.schema.name);
      const view = new Map<string, Row>();
      const missing = ids.filter((id) => !pending?.has(id));
      for (const stored of await this.persistence.fetch(
        table.schema,
        missing,
      )) {
        const row = completeRow(table, stored);
        view.set(getRowId(table.schema, row), row);
      }
      for (const id of ids) {
        const row = pending?.get(id);
        if (row) view.set(id, row);
      }
      context.views.set(table.schema.name, view);
    }
    return context;
  }

  private lazyTargets(
    node: OperationNode,
  ): { table: StoreTable; ids: string[] }[] {
    const targets: { table: StoreTable; ids: string[] }[] = [];
    const visit = (query: OperationNode) => {
      const name = getQueryTableName(query);
      const table = name === undefined ? undefined : this.tables.get(name);
      if (table && this.isLazy(table)) {
        const ids =
          query.kind === "InsertQueryNode"
            ? this.insertedIds(table, query as InsertQueryNode)
            : primaryKeyIds(
                table,
                (query as SelectQueryNode | UpdateQueryNode | DeleteQueryNode)
                  .where?.where,
              );
        if (!ids)
          throw new Error(
            `Queries on ${table.schema.name} must select rows by primary key.`,
          );
        targets.push({ table, ids });
      }
    };
    visit(node);
    return targets;
  }

  private insertedIds(table: StoreTable, node: InsertQueryNode): string[] {
    const columns = (node.columns ?? []).map((column) => column.column.name);
    return valueTuples(node).map((tuple) => {
      const row: Row = {};
      tuple.forEach((value, index) => {
        const column = columns[index];
        if (column)
          row[column] = coerce(
            table.columns.get(column),
            evaluateLiteral(value),
          );
      });
      return getRowId(table.schema, row);
    });
  }

  private isLazy(table: StoreTable): boolean {
    return table.schema.lazy === true && this.persistence?.lazy === true;
  }

  private table(name: string): StoreTable {
    const table = this.tables.get(name);
    if (!table) throw new Error(`Unknown table ${name}.`);
    return table;
  }

  private rows(table: StoreTable, context: Context): Map<string, Row> {
    return context.views.get(table.schema.name) ?? table.rows;
  }

  private setRow(
    table: StoreTable,
    id: string,
    row: Row | null,
    context: Context,
  ): void {
    const unit = context.unit;
    if (!unit) throw new Error("Writes need a unit of work.");
    const rows = this.rows(table, context);
    const lazy = this.isLazy(table);
    if (!lazy) {
      const previous = rows.get(id);
      unit.undo.push(() => {
        if (previous) rows.set(id, previous);
        else rows.delete(id);
      });
    } else {
      let pending = unit.lazy.get(table.schema.name);
      if (!pending) {
        pending = new Map();
        unit.lazy.set(table.schema.name, pending);
      }
      pending.set(id, row);
    }
    if (row) rows.set(id, row);
    else rows.delete(id);
    unit.changes.set(`${table.schema.name}\0${id}`, {
      table: table.schema.name,
      id,
      row: row && { ...row },
    });
  }

  private write(node: OperationNode, context: Context): QueryResult<Row> {
    switch (node.kind) {
      case "InsertQueryNode":
        return this.insert(node as InsertQueryNode, context);
      case "UpdateQueryNode":
        return this.update(node as UpdateQueryNode, context);
      default:
        return this.delete(node as DeleteQueryNode, context);
    }
  }

  // ---- SELECT ----

  private select(
    node: SelectQueryNode,
    outer: Scope | undefined,
    context: Context,
  ): Row[] {
    unsupported(node, [
      "joins",
      "groupBy",
      "having",
      "with",
      "setOperations",
      "distinctOn",
    ]);
    const source = this.source(node.from?.froms);
    let scopes: Scope[] = source
      ? [...this.rows(source.table, context).values()].map((row) => ({
          table: source.table,
          names: source.names,
          row,
          parent: outer,
        }))
      : [{ table: undefined as never, names: [], row: {}, parent: outer }];
    const where = node.where?.where;
    if (where)
      scopes = scopes.filter((scope) =>
        isTrue(this.evaluate(where, scope, context)),
      );

    const selections = node.selections ?? [];
    if (selections.some((selection) => isAggregate(selection.selection))) {
      const row: Row = {};
      for (const selection of selections)
        row[selectionName(selection)] = this.aggregate(
          unalias(selection.selection),
          scopes,
          context,
        );
      return [row];
    }

    if (node.orderBy) scopes = this.order(scopes, node.orderBy.items, context);
    let rows = scopes.map((scope) => this.project(selections, scope, context));
    if (
      node.frontModifiers?.some((modifier) => modifier.modifier === "Distinct")
    ) {
      const seen = new Set<string>();
      rows = rows.filter((row) => {
        const key = JSON.stringify(row);
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
      });
    }
    const offset = node.offset
      ? Number(this.evaluate(node.offset.offset, outer, context))
      : 0;
    const limit = node.limit
      ? Number(this.evaluate(node.limit.limit, outer, context))
      : undefined;
    return rows.slice(offset, limit === undefined ? undefined : offset + limit);
  }

  private source(froms: readonly OperationNode[] | undefined) {
    if (!froms || froms.length === 0) return undefined;
    if (froms.length > 1)
      throw new Error("The document store cannot join tables.");
    const [from] = froms as [OperationNode];
    if (from.kind === "AliasNode") {
      const alias = from as AliasNode;
      const table = this.table(tableName(alias.node));
      return { table, names: [table.schema.name, identifier(alias.alias)] };
    }
    const table = this.table(tableName(from));
    return { table, names: [table.schema.name] };
  }

  private order(
    scopes: Scope[],
    items: readonly OrderByItemNode[],
    context: Context,
  ): Scope[] {
    const keyed = scopes.map((scope) => ({
      scope,
      keys: items.map((item) => this.evaluate(item.orderBy, scope, context)),
    }));
    keyed.sort((left, right) => {
      for (const [index, item] of items.entries()) {
        const direction =
          rawSql(item.direction)?.trim().toLowerCase() === "desc" ? -1 : 1;
        const order = sortCompare(left.keys[index], right.keys[index]);
        if (order !== 0) return order * direction;
      }
      return 0;
    });
    return keyed.map(({ scope }) => scope);
  }

  private project(
    selections: readonly SelectionNode[],
    scope: Scope,
    context: Context,
  ): Row {
    if (selections.length === 0) return { ...scope.row };
    const row: Row = {};
    for (const selection of selections) {
      const node = selection.selection;
      if (
        node.kind === "SelectAllNode" ||
        (node.kind === "ReferenceNode" &&
          (node as ReferenceNode).column.kind === "SelectAllNode")
      ) {
        Object.assign(row, scope.row);
        continue;
      }
      row[selectionName(selection)] = this.evaluate(
        unalias(node),
        scope,
        context,
      );
    }
    return row;
  }

  private aggregate(
    node: OperationNode,
    scopes: Scope[],
    context: Context,
  ): unknown {
    if (node.kind !== "AggregateFunctionNode")
      throw new Error("Aggregate and plain selections cannot be mixed.");
    const aggregate = node as AggregateFunctionNode;
    const wrapped = aggregate.aggregated[0];
    const argument =
      wrapped?.kind === "SelectionNode"
        ? ((wrapped as SelectionNode).selection as OperationNode)
        : wrapped;
    const values =
      !argument || argument.kind === "SelectAllNode"
        ? scopes.map(() => 1)
        : scopes
            .map((scope) => this.evaluate(argument, scope, context))
            .filter((value) => value !== null);
    const distinct = aggregate.distinct ? [...new Set(values)] : values;
    switch (aggregate.func.toLowerCase()) {
      case "count":
        return distinct.length;
      case "max":
        return distinct.length
          ? distinct.reduce((a, b) => (sortCompare(a, b) >= 0 ? a : b))
          : null;
      case "min":
        return distinct.length
          ? distinct.reduce((a, b) => (sortCompare(a, b) <= 0 ? a : b))
          : null;
      case "sum":
        return distinct.length
          ? distinct.reduce<number>((sum, value) => sum + Number(value), 0)
          : null;
      default:
        throw new Error(`The document store cannot run ${aggregate.func}().`);
    }
  }

  // ---- INSERT ----

  private insert(node: InsertQueryNode, context: Context): QueryResult<Row> {
    unsupported(node, [
      "with",
      "onDuplicateKey",
      "replace",
      "defaultValues",
      "top",
      "output",
    ]);
    if (!node.into) throw new Error("INSERT needs a table.");
    const table = this.table(tableName(node.into));
    const rows = this.rows(table, context);
    const columns = (node.columns ?? []).map((column) => column.column.name);
    const action =
      node.orAction?.action.toLowerCase() ??
      (node.ignore ? "ignore" : undefined);
    const returned: Row[] = [];
    let affected = 0;
    let insertId: bigint | undefined;

    for (const tuple of valueTuples(node)) {
      const candidate: Row = {};
      tuple.forEach((value, index) => {
        const column = columns[index];
        if (column === undefined) return;
        if (!table.columns.has(column))
          throw new Error(
            `Table ${table.schema.name} has no column ${column}.`,
          );
        candidate[column] = this.evaluate(value, undefined, context);
      });
      const row = completeRow(table, candidate);
      const autoIncrement = table.schema.autoIncrement;
      if (autoIncrement && row[autoIncrement] === null)
        row[autoIncrement] = table.lastId + 1;
      checkNotNull(table, row);
      const id = getRowId(table.schema, row);
      const conflict = rows.get(id) ?? findUniqueConflict(table, rows, row, id);

      if (conflict) {
        if (action === "ignore" || node.onConflict?.doNothing) continue;
        if (action === "replace") {
          this.setRow(table, getRowId(table.schema, conflict), null, context);
        } else if (node.onConflict?.updates) {
          const existingScope: Scope = {
            table,
            names: [table.schema.name],
            row: conflict,
            parent: { table, names: ["excluded"], row },
          };
          const condition = node.onConflict.updateWhere?.where;
          if (
            condition &&
            !isTrue(this.evaluate(condition, existingScope, context))
          )
            continue;
          const updated = this.applyUpdates(
            table,
            conflict,
            node.onConflict.updates,
            existingScope,
            context,
          );
          this.replaceRow(table, rows, conflict, updated, context);
          affected++;
          if (node.returning)
            returned.push(
              this.project(
                node.returning.selections,
                { ...existingScope, row: updated },
                context,
              ),
            );
          continue;
        } else {
          throw new StoreConstraintError(
            `UNIQUE constraint failed: ${table.schema.name} (${table.schema.primaryKey.join(", ")})`,
          );
        }
      }

      this.setRow(table, id, row, context);
      trackAutoIncrement(table, row);
      if (autoIncrement) insertId = BigInt(row[autoIncrement] as number);
      affected++;
      if (node.returning)
        returned.push(
          this.project(
            node.returning.selections,
            { table, names: [table.schema.name], row },
            context,
          ),
        );
    }
    return {
      rows: returned,
      numAffectedRows: BigInt(affected),
      ...(insertId !== undefined && { insertId }),
    };
  }

  // ---- UPDATE ----

  private update(node: UpdateQueryNode, context: Context): QueryResult<Row> {
    unsupported(node, [
      "from",
      "joins",
      "with",
      "limit",
      "orderBy",
      "top",
      "output",
    ]);
    const source = this.source(node.table ? [node.table] : undefined);
    if (!source) throw new Error("UPDATE needs a table.");
    const { table, names } = source;
    const rows = this.rows(table, context);
    const where = node.where?.where;
    const matched = [...rows.values()].filter(
      (row) =>
        !where || isTrue(this.evaluate(where, { table, names, row }, context)),
    );
    const returned: Row[] = [];
    for (const row of matched) {
      const scope: Scope = { table, names, row };
      const updated = this.applyUpdates(
        table,
        row,
        node.updates ?? [],
        scope,
        context,
      );
      this.replaceRow(table, rows, row, updated, context);
      if (node.returning)
        returned.push(
          this.project(
            node.returning.selections,
            { ...scope, row: updated },
            context,
          ),
        );
    }
    return {
      rows: returned,
      numAffectedRows: BigInt(matched.length),
      numChangedRows: BigInt(matched.length),
    };
  }

  private applyUpdates(
    table: StoreTable,
    row: Row,
    updates: readonly ColumnUpdateNode[],
    scope: Scope,
    context: Context,
  ): Row {
    const updated = { ...row };
    for (const update of updates) {
      const column = columnName(update.column);
      if (!table.columns.has(column))
        throw new Error(`Table ${table.schema.name} has no column ${column}.`);
      // Every expression sees the row as it was before the update.
      updated[column] = coerce(
        table.columns.get(column),
        this.evaluate(update.value, scope, context),
      );
    }
    checkNotNull(table, updated);
    return updated;
  }

  private replaceRow(
    table: StoreTable,
    rows: Map<string, Row>,
    previous: Row,
    next: Row,
    context: Context,
  ): void {
    const previousId = getRowId(table.schema, previous);
    const nextId = getRowId(table.schema, next);
    if (nextId !== previousId && rows.has(nextId))
      throw new StoreConstraintError(
        `UNIQUE constraint failed: ${table.schema.name}`,
      );
    if (findUniqueConflict(table, rows, next, previousId))
      throw new StoreConstraintError(
        `UNIQUE constraint failed: ${table.schema.name}`,
      );
    if (nextId !== previousId) this.setRow(table, previousId, null, context);
    this.setRow(table, nextId, next, context);
    trackAutoIncrement(table, next);
  }

  // ---- DELETE ----

  private delete(node: DeleteQueryNode, context: Context): QueryResult<Row> {
    unsupported(node, [
      "joins",
      "using",
      "with",
      "limit",
      "orderBy",
      "top",
      "output",
    ]);
    const source = this.source(node.from.froms);
    if (!source) throw new Error("DELETE needs a table.");
    const { table, names } = source;
    const rows = this.rows(table, context);
    const where = node.where?.where;
    const matched = [...rows.values()].filter(
      (row) =>
        !where || isTrue(this.evaluate(where, { table, names, row }, context)),
    );
    const returned: Row[] = [];
    for (const row of matched) {
      this.setRow(table, getRowId(table.schema, row), null, context);
      if (node.returning)
        returned.push(
          this.project(
            node.returning.selections,
            { table, names, row },
            context,
          ),
        );
    }
    return { rows: returned, numAffectedRows: BigInt(matched.length) };
  }

  // ---- Expressions ----

  private evaluate(
    node: OperationNode,
    scope: Scope | undefined,
    context: Context,
  ): unknown {
    switch (node.kind) {
      case "ValueNode":
        return normalize((node as unknown as { value: unknown }).value);
      case "CastNode": {
        const cast = node as unknown as {
          expression: OperationNode;
          dataType: OperationNode;
        };
        const value = this.evaluate(cast.expression, scope, context);
        const type = String(
          (cast.dataType as unknown as { dataType?: string }).dataType,
        ).toLowerCase();
        if (value === null) return null;
        if (type === "text") return String(value);
        if (type === "integer") return Math.trunc(toNumber(value));
        throw new Error(`The document store cannot cast to ${type}.`);
      }
      case "ReferenceNode":
      case "ColumnNode":
        return resolve(node, scope).value;
      case "ParensNode":
        return this.evaluate(
          (node as unknown as { node: OperationNode }).node,
          scope,
          context,
        );
      case "AliasNode":
        return this.evaluate((node as AliasNode).node, scope, context);
      case "AndNode": {
        const { left, right } = node as unknown as {
          left: OperationNode;
          right: OperationNode;
        };
        const a = truth(this.evaluate(left, scope, context));
        if (a === 0) return 0;
        const b = truth(this.evaluate(right, scope, context));
        if (b === 0) return 0;
        return a === null || b === null ? null : 1;
      }
      case "OrNode": {
        const { left, right } = node as unknown as {
          left: OperationNode;
          right: OperationNode;
        };
        const a = truth(this.evaluate(left, scope, context));
        if (a === 1) return 1;
        const b = truth(this.evaluate(right, scope, context));
        if (b === 1) return 1;
        return a === null || b === null ? null : 0;
      }
      case "UnaryOperationNode":
        return this.unary(node as UnaryOperationNode, scope, context);
      case "BinaryOperationNode":
        return this.binary(node as BinaryOperationNode, scope, context);
      case "ValueListNode":
      case "TupleNode":
        return (node as unknown as { values: OperationNode[] }).values.map(
          (value) => this.evaluate(value, scope, context),
        );
      case "PrimitiveValueListNode":
        return (node as unknown as { values: unknown[] }).values.map(normalize);
      case "SelectQueryNode": {
        const rows = this.select(node as SelectQueryNode, scope, context);
        const first = rows[0];
        return first ? (Object.values(first)[0] ?? null) : null;
      }
      default:
        throw new Error(
          `The document store cannot evaluate ${describe(node)}.`,
        );
    }
  }

  private unary(
    node: UnaryOperationNode,
    scope: Scope | undefined,
    context: Context,
  ): unknown {
    const operator = (node.operator as unknown as { operator: string })
      .operator;
    if (operator === "exists" || operator === "not exists") {
      if (node.operand.kind !== "SelectQueryNode")
        throw new Error("EXISTS needs a subquery.");
      const found =
        this.select(node.operand as SelectQueryNode, scope, context).length > 0;
      return (operator === "exists") === found ? 1 : 0;
    }
    const value = this.evaluate(node.operand, scope, context);
    if (operator === "not") {
      const truthValue = truth(value);
      return truthValue === null ? null : truthValue ? 0 : 1;
    }
    if (operator === "-") return value === null ? null : -Number(value);
    throw new Error(`The document store cannot run unary ${operator}.`);
  }

  private binary(
    node: BinaryOperationNode,
    scope: Scope | undefined,
    context: Context,
  ): unknown {
    const operator = (
      node.operator as unknown as { operator: string }
    ).operator.toLowerCase();
    const leftColumn = columnOf(node.leftOperand, scope);
    const rightColumn = columnOf(node.rightOperand, scope);

    if (operator === "in" || operator === "not in") {
      const left = this.evaluate(node.leftOperand, scope, context);
      const list =
        node.rightOperand.kind === "SelectQueryNode"
          ? this.select(
              node.rightOperand as SelectQueryNode,
              scope,
              context,
            ).map((row) => Object.values(row)[0] ?? null)
          : (this.evaluate(node.rightOperand, scope, context) as unknown[]);
      if (left === null) return null;
      let sawNull = false;
      for (const item of list) {
        if (item === null) {
          sawNull = true;
          continue;
        }
        const [a, b] = applyAffinity(left, item, leftColumn, undefined);
        if (compareValues(a, b) === 0) return operator === "in" ? 1 : 0;
      }
      if (sawNull) return null;
      return operator === "in" ? 0 : 1;
    }

    const rawLeft = this.evaluate(node.leftOperand, scope, context);
    const rawRight = this.evaluate(node.rightOperand, scope, context);
    const [left, right] = applyAffinity(
      rawLeft,
      rawRight,
      leftColumn,
      rightColumn,
    );
    switch (operator) {
      case "=":
      case "==":
        return nullable(left, right, (a, b) =>
          compareValues(a, b) === 0 ? 1 : 0,
        );
      case "!=":
      case "<>":
        return nullable(left, right, (a, b) =>
          compareValues(a, b) !== 0 ? 1 : 0,
        );
      case "<":
        return nullable(left, right, (a, b) =>
          compareValues(a, b) < 0 ? 1 : 0,
        );
      case "<=":
        return nullable(left, right, (a, b) =>
          compareValues(a, b) <= 0 ? 1 : 0,
        );
      case ">":
        return nullable(left, right, (a, b) =>
          compareValues(a, b) > 0 ? 1 : 0,
        );
      case ">=":
        return nullable(left, right, (a, b) =>
          compareValues(a, b) >= 0 ? 1 : 0,
        );
      case "is":
        return left === null || right === null
          ? left === right
            ? 1
            : 0
          : compareValues(left, right) === 0
            ? 1
            : 0;
      case "is not":
        return left === null || right === null
          ? left === right
            ? 0
            : 1
          : compareValues(left, right) !== 0
            ? 1
            : 0;
      case "like":
      case "not like":
        return nullable(left, right, (a, b) =>
          likePattern(String(b)).test(String(a)) === (operator === "like")
            ? 1
            : 0,
        );
      case "+":
        return nullable(left, right, (a, b) => toNumber(a) + toNumber(b));
      case "-":
        return nullable(left, right, (a, b) => toNumber(a) - toNumber(b));
      case "*":
        return nullable(left, right, (a, b) => toNumber(a) * toNumber(b));
      case "/":
        return nullable(left, right, (a, b) => {
          const divisor = toNumber(b);
          if (divisor === 0) return null;
          const result = toNumber(a) / divisor;
          return Number.isInteger(toNumber(a)) && Number.isInteger(divisor)
            ? Math.trunc(result)
            : result;
        });
      case "%":
        return nullable(left, right, (a, b) => toNumber(a) % toNumber(b));
      case "||":
        return nullable(left, right, (a, b) => `${a}${b}`);
      default:
        throw new Error(`The document store cannot run operator ${operator}.`);
    }
  }
}

// ---- Helpers ----

function describe(node: OperationNode): string {
  if (node.kind === "RawNode")
    return `raw SQL (${(node as RawNode).sqlFragments.join("?").trim().slice(0, 80)})`;
  return node.kind;
}

function unsupported(node: object, keys: string[]): void {
  for (const key of keys) {
    const value = (node as Record<string, unknown>)[key];
    if (
      value !== undefined &&
      value !== false &&
      !(Array.isArray(value) && value.length === 0)
    )
      throw new Error(`The document store does not support ${key} in queries.`);
  }
}

function identifier(node: OperationNode): string {
  if (node.kind === "IdentifierNode")
    return (node as unknown as { name: string }).name;
  throw new Error(`Expected an identifier, got ${node.kind}.`);
}

function tableName(node: OperationNode): string {
  if (node.kind !== "TableNode")
    throw new Error(`Expected a table, got ${node.kind}.`);
  return identifier((node as TableNode).table.identifier);
}

function columnName(node: OperationNode): string {
  if (node.kind === "ColumnNode")
    return identifier((node as unknown as { column: OperationNode }).column);
  if (node.kind === "ReferenceNode")
    return columnName((node as ReferenceNode).column);
  throw new Error(`Expected a column, got ${node.kind}.`);
}

function getQueryTableName(node: OperationNode): string | undefined {
  switch (node.kind) {
    case "SelectQueryNode": {
      const from = (node as SelectQueryNode).from?.froms[0];
      if (!from) return undefined;
      return tableName(
        from.kind === "AliasNode" ? (from as AliasNode).node : from,
      );
    }
    case "InsertQueryNode":
      return (
        (node as InsertQueryNode).into &&
        tableName((node as InsertQueryNode).into as TableNode)
      );
    case "UpdateQueryNode": {
      const target = (node as UpdateQueryNode).table;
      if (!target) return undefined;
      return tableName(
        target.kind === "AliasNode" ? (target as AliasNode).node : target,
      );
    }
    case "DeleteQueryNode": {
      const from = (node as DeleteQueryNode).from.froms[0];
      if (!from) return undefined;
      return tableName(
        from.kind === "AliasNode" ? (from as AliasNode).node : from,
      );
    }
    default:
      return undefined;
  }
}

function valueTuples(node: InsertQueryNode): (readonly OperationNode[])[] {
  const values = node.values as ValuesNode | undefined;
  if (!values || values.kind !== "ValuesNode")
    throw new Error("The document store only inserts literal values.");
  return values.values.map((item) =>
    item.kind === "PrimitiveValueListNode"
      ? (item as unknown as { values: unknown[] }).values.map(
          (value) => ({ kind: "ValueNode", value }) as OperationNode,
        )
      : (item as unknown as { values: OperationNode[] }).values,
  );
}

function evaluateLiteral(node: OperationNode): unknown {
  if (node.kind === "ValueNode")
    return normalize((node as unknown as { value: unknown }).value);
  throw new Error("Lazy tables only accept literal primary keys.");
}

/** Ids of single-column primary keys required by `pk = x` or `pk in (...)`. */
function primaryKeyIds(
  table: StoreTable,
  where: OperationNode | undefined,
): string[] | undefined {
  const [key] = table.schema.primaryKey;
  if (!where || table.schema.primaryKey.length !== 1 || !key) return undefined;
  const find = (node: OperationNode): unknown[] | undefined => {
    if (node.kind === "ParensNode")
      return find((node as unknown as { node: OperationNode }).node);
    if (node.kind === "AndNode") {
      const { left, right } = node as unknown as {
        left: OperationNode;
        right: OperationNode;
      };
      return find(left) ?? find(right);
    }
    if (node.kind !== "BinaryOperationNode") return undefined;
    const binary = node as BinaryOperationNode;
    const operator = (binary.operator as unknown as { operator: string })
      .operator;
    if (!["ReferenceNode", "ColumnNode"].includes(binary.leftOperand.kind))
      return undefined;
    if (columnName(binary.leftOperand) !== key) return undefined;
    if (operator === "=" && binary.rightOperand.kind === "ValueNode")
      return [evaluateLiteral(binary.rightOperand)];
    if (operator === "in") {
      const list = binary.rightOperand as unknown as {
        kind: string;
        values: unknown[];
      };
      if (list.kind === "PrimitiveValueListNode")
        return list.values.map(normalize);
      if (list.kind === "ValueListNode")
        return (list.values as OperationNode[]).map(evaluateLiteral);
    }
    return undefined;
  };
  const values = find(where);
  return values?.map((value) =>
    getRowId(table.schema, { [key]: coerce(table.columns.get(key), value) }),
  );
}

function resolve(
  node: OperationNode,
  scope: Scope | undefined,
): { value: unknown; column?: ColumnSchema } {
  const column = columnName(node);
  const qualifier =
    node.kind === "ReferenceNode" && (node as ReferenceNode).table
      ? tableName((node as ReferenceNode).table as TableNode)
      : undefined;
  for (let current = scope; current; current = current.parent) {
    if (qualifier !== undefined && !current.names.includes(qualifier)) continue;
    const schema = current.table?.columns.get(column);
    if (schema || (qualifier !== undefined && column in current.row))
      return { value: current.row[column] ?? null, column: schema };
  }
  throw new Error(
    `Unknown column ${qualifier ? `${qualifier}.` : ""}${column}.`,
  );
}

function columnOf(
  node: OperationNode,
  scope: Scope | undefined,
): ColumnSchema | undefined {
  if (node.kind !== "ReferenceNode" && node.kind !== "ColumnNode")
    return undefined;
  return resolve(node, scope).column;
}

function selectionName(selection: SelectionNode): string {
  const node = selection.selection as OperationNode;
  if (node.kind === "AliasNode") return identifier((node as AliasNode).alias);
  if (node.kind === "ReferenceNode" || node.kind === "ColumnNode")
    return columnName(node);
  if (node.kind === "AggregateFunctionNode")
    return (node as AggregateFunctionNode).func;
  throw new Error(`Name the selection ${node.kind} with an alias.`);
}

function unalias(node: OperationNode): OperationNode {
  return node.kind === "AliasNode" ? (node as AliasNode).node : node;
}

function isAggregate(node: OperationNode): boolean {
  return unalias(node).kind === "AggregateFunctionNode";
}

function rawSql(node: OperationNode | undefined): string | undefined {
  return node?.kind === "RawNode"
    ? (node as RawNode).sqlFragments.join("")
    : undefined;
}

function normalize(value: unknown): unknown {
  if (value === undefined) return null;
  if (typeof value === "boolean") return value ? 1 : 0;
  if (typeof value === "bigint") return Number(value);
  if (value instanceof Date) return value.toISOString();
  return value;
}

const NUMERIC_TEXT = /^\s*[+-]?(\d+(\.\d*)?|\.\d+)([eE][+-]?\d+)?\s*$/;

/** Stores a value the way SQLite's column affinity would. */
function coerce(column: ColumnSchema | undefined, value: unknown): unknown {
  const normalized = normalize(value);
  if (!column || normalized === null) return normalized;
  if (
    column.type === "integer" &&
    typeof normalized === "string" &&
    NUMERIC_TEXT.test(normalized)
  ) {
    const number = Number(normalized);
    return Number.isFinite(number) ? number : normalized;
  }
  if (column.type === "text" && typeof normalized === "number")
    return String(normalized);
  return normalized;
}

function applyAffinity(
  left: unknown,
  right: unknown,
  leftColumn: ColumnSchema | undefined,
  rightColumn: ColumnSchema | undefined,
): [unknown, unknown] {
  if (leftColumn?.type === "integer" && rightColumn?.type !== "integer")
    return [left, coerce(leftColumn, right)];
  if (rightColumn?.type === "integer" && leftColumn?.type !== "integer")
    return [coerce(rightColumn, left), right];
  if (leftColumn?.type === "text" && !rightColumn)
    return [left, coerce(leftColumn, right)];
  if (rightColumn?.type === "text" && !leftColumn)
    return [coerce(rightColumn, left), right];
  return [left, right];
}

function typeRank(value: unknown): number {
  return typeof value === "number" ? 1 : typeof value === "string" ? 2 : 3;
}

function compareValues(left: unknown, right: unknown): number {
  const rank = typeRank(left) - typeRank(right);
  if (rank !== 0) return rank;
  if (typeof left === "number" && typeof right === "number")
    return left - right;
  const a = String(left);
  const b = String(right);
  return a < b ? -1 : a > b ? 1 : 0;
}

/** ORDER BY puts NULLs first, like SQLite. */
function sortCompare(left: unknown, right: unknown): number {
  if (left === null || left === undefined)
    return right === null || right === undefined ? 0 : -1;
  if (right === null || right === undefined) return 1;
  return compareValues(left, right);
}

function nullable(
  left: unknown,
  right: unknown,
  operation: (left: unknown, right: unknown) => unknown,
): unknown {
  return left === null || right === null ? null : operation(left, right);
}

function toNumber(value: unknown): number {
  if (typeof value === "number") return value;
  const number = Number.parseFloat(String(value));
  return Number.isFinite(number) ? number : 0;
}

function truth(value: unknown): 0 | 1 | null {
  if (value === null || value === undefined) return null;
  return toNumber(value) !== 0 ? 1 : 0;
}

function isTrue(value: unknown): boolean {
  return truth(value) === 1;
}

function likePattern(pattern: string): RegExp {
  const source = pattern
    .split("")
    .map((char) =>
      char === "%"
        ? "[\\s\\S]*"
        : char === "_"
          ? "[\\s\\S]"
          : char.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&"),
    )
    .join("");
  return new RegExp(`^${source}$`, "i");
}

/** Fills defaults and applies column affinity to a stored or inserted row. */
function completeRow(table: StoreTable, values: Row): Row {
  const row: Row = {};
  for (const column of table.schema.columns) {
    const value =
      column.name in values ? values[column.name] : (column.default ?? null);
    row[column.name] = coerce(column, value);
  }
  return row;
}

function checkNotNull(table: StoreTable, row: Row): void {
  for (const column of table.schema.columns)
    if (!column.nullable && row[column.name] === null)
      throw new StoreConstraintError(
        `NOT NULL constraint failed: ${table.schema.name}.${column.name}`,
      );
}

function findUniqueConflict(
  table: StoreTable,
  rows: Map<string, Row>,
  row: Row,
  ownId: string,
): Row | undefined {
  for (const constraint of table.schema.unique ?? []) {
    if (constraint.where && !constraint.where(row)) continue;
    const values = constraint.columns.map((column) => row[column]);
    if (values.some((value) => value === null)) continue;
    for (const [id, other] of rows) {
      if (id === ownId) continue;
      if (constraint.where && !constraint.where(other)) continue;
      if (
        constraint.columns.every(
          (column, index) => compareValues(other[column], values[index]) === 0,
        )
      )
        return other;
    }
  }
  return undefined;
}

function trackAutoIncrement(table: StoreTable, row: Row): void {
  const column = table.schema.autoIncrement;
  const value = column ? row[column] : undefined;
  if (typeof value === "number" && value > table.lastId) table.lastId = value;
}

function undo(unit: StoreUnit): void {
  for (const step of unit.undo.reverse()) step();
  unit.undo.length = 0;
  unit.changes.clear();
  unit.lazy.clear();
}
