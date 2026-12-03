import {
  type CompiledQuery,
  type DatabaseConnection,
  type DatabaseIntrospector,
  type DatabaseMetadata,
  type Dialect,
  type Driver,
  type QueryResult,
  type SchemaMetadata,
  SqliteAdapter,
  SqliteQueryCompiler,
  type TableMetadata,
} from "kysely";
import type { DocumentStore, StoreUnit } from "./engine.ts";

class StoreConnection implements DatabaseConnection {
  unit?: StoreUnit;

  constructor(private readonly store: DocumentStore) {}

  executeQuery<R>(compiledQuery: CompiledQuery): Promise<QueryResult<R>> {
    return this.store.execute(compiledQuery.query, this.unit) as Promise<
      QueryResult<R>
    >;
  }

  // biome-ignore lint/correctness/useYield: streaming is not supported.
  async *streamQuery<R>(): AsyncIterableIterator<QueryResult<R>> {
    throw new Error("The document store does not stream queries.");
  }
}

class StoreDriver implements Driver {
  constructor(private readonly store: DocumentStore) {}

  async init(): Promise<void> {}

  async acquireConnection(): Promise<DatabaseConnection> {
    return new StoreConnection(this.store);
  }

  async beginTransaction(connection: DatabaseConnection): Promise<void> {
    (connection as StoreConnection).unit = await this.store.begin();
  }

  async commitTransaction(connection: DatabaseConnection): Promise<void> {
    const store = connection as StoreConnection;
    const unit = store.unit;
    store.unit = undefined;
    if (unit) await this.store.commit(unit);
  }

  async rollbackTransaction(connection: DatabaseConnection): Promise<void> {
    const store = connection as StoreConnection;
    const unit = store.unit;
    store.unit = undefined;
    if (unit) this.store.rollback(unit);
  }

  async releaseConnection(): Promise<void> {}

  async destroy(): Promise<void> {}
}

class StoreIntrospector implements DatabaseIntrospector {
  constructor(private readonly store: DocumentStore) {}

  async getSchemas(): Promise<SchemaMetadata[]> {
    return [];
  }

  async getTables(): Promise<TableMetadata[]> {
    return this.store.tableSchemas().map((table) => ({
      name: table.name,
      isView: false,
      columns: table.columns.map((column) => ({
        name: column.name,
        dataType: column.type,
        isNullable: column.nullable === true,
        isAutoIncrementing: table.autoIncrement === column.name,
        hasDefaultValue: column.default !== undefined,
      })),
    }));
  }

  async getMetadata(): Promise<DatabaseMetadata> {
    return { tables: await this.getTables() };
  }
}

export class StoreDialect implements Dialect {
  constructor(private readonly store: DocumentStore) {}

  createAdapter() {
    return new SqliteAdapter();
  }

  createDriver() {
    return new StoreDriver(this.store);
  }

  createQueryCompiler() {
    return new SqliteQueryCompiler();
  }

  createIntrospector() {
    return new StoreIntrospector(this.store);
  }
}
