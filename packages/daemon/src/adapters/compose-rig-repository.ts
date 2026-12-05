import type Database from "better-sqlite3";
import { RigRepository } from "../domain/rig-repository.js";
import { SqliteRigRepositoryRecords } from "./sqlite-rig-repository-records.js";

/** A repository and the SQLite records instance it uses, constructed together. */
export class ComposedRigRepository {
  readonly #connection: SqliteRigRepositoryRecords;
  readonly repository: RigRepository;

  private constructor(db: Database.Database) {
    this.#connection = new SqliteRigRepositoryRecords(db);
    this.repository = new RigRepository(this.#connection);
  }

  static compose(db: Database.Database): ComposedRigRepository {
    return new ComposedRigRepository(db);
  }

  get connection(): SqliteRigRepositoryRecords {
    return this.#connection;
  }
}

export function composeRigRepository(db: Database.Database): ComposedRigRepository {
  return ComposedRigRepository.compose(db);
}
