import { DatabaseSync } from "node:sqlite";
import { randomUUID } from "node:crypto";
import { slots, quota, valid, type Selection } from "./domain.ts";

export class Problem extends Error {
  status: number;
  constructor(status: number, reason: string) {
    super(reason);
    this.status = status;
  }
}

export function ledger(path = ":memory:", now = Date.now) {
  const db = new DatabaseSync(path);
  const version = Number(db.prepare("PRAGMA user_version").get()!.user_version);
  if (version > 1) {
    db.close();
    throw new Error(
      `Database schema version ${version} is newer than this app`,
    );
  }
  db.exec(`
 PRAGMA busy_timeout=3000;
 PRAGMA foreign_keys=ON;
 PRAGMA journal_mode=WAL;
 CREATE TABLE IF NOT EXISTS sessions(id TEXT PRIMARY KEY, expires INTEGER NOT NULL, generation TEXT NOT NULL);
 CREATE TABLE IF NOT EXISTS approvals(
 session TEXT REFERENCES sessions ON DELETE CASCADE, intent TEXT, slot TEXT NOT NULL,
 guests INTEGER NOT NULL CHECK(guests BETWEEN 1 AND 4), expires INTEGER NOT NULL,
 PRIMARY KEY(session,intent));
 CREATE TABLE IF NOT EXISTS reservations(
 receipt TEXT PRIMARY KEY,session TEXT,intent TEXT,slot TEXT,active INTEGER DEFAULT 1,
 UNIQUE(session,intent),FOREIGN KEY(session,intent) REFERENCES approvals ON DELETE CASCADE);
 CREATE UNIQUE INDEX IF NOT EXISTS occupied ON reservations(session,slot) WHERE active=1;
 CREATE TABLE IF NOT EXISTS units(receipt TEXT PRIMARY KEY REFERENCES reservations ON DELETE CASCADE);
 CREATE TABLE IF NOT EXISTS events(session TEXT REFERENCES sessions ON DELETE CASCADE,
 trace TEXT PRIMARY KEY, outcome TEXT,at INTEGER,ms REAL);
 CREATE INDEX IF NOT EXISTS recent ON events(session,at);
 `);
  const sessionColumns = db.prepare("PRAGMA table_info(sessions)").all() as {
    name: string;
  }[];
  if (!sessionColumns.some((column) => column.name === "generation")) {
    db.exec("ALTER TABLE sessions ADD COLUMN generation TEXT");
  }
  const legacySessions = db
    .prepare("SELECT id FROM sessions WHERE generation IS NULL")
    .all() as { id: string }[];
  const assignGeneration = db.prepare(
    "UPDATE sessions SET generation=? WHERE id=?",
  );
  for (const session of legacySessions)
    assignGeneration.run(randomUUID(), session.id);
  db.exec("PRAGMA user_version=1");
  function transaction<T>(work: () => T) {
    db.exec("BEGIN IMMEDIATE");
    try {
      const result = work();
      db.exec("COMMIT");
      return result;
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  }
  const alive = (session: string) =>
    !!db
      .prepare("SELECT 1 FROM sessions WHERE id=? AND expires>?")
      .get(session, now());
  function createSession() {
    const id = randomUUID();
    const generation = randomUUID();
    db.prepare(
      "INSERT INTO sessions(id,expires,generation) VALUES (?,?,?)",
    ).run(id, now() + 3600000, generation);
    return id;
  }
  function open() {
    db.prepare("DELETE FROM sessions WHERE expires<=?").run(now());
    return createSession();
  }
  function assertGeneration(session: string, expectedGeneration: string) {
    if (!alive(session))
      throw new Problem(401, "Session expired. Start a new sandbox.");
    const current = db
      .prepare("SELECT generation FROM sessions WHERE id=?")
      .get(session) as { generation: string } | undefined;
    if (!current || current.generation !== expectedGeneration)
      throw new Problem(
        409,
        "Sandbox changed. Review the current sandbox before continuing.",
      );
  }
  function reset(session: string, expectedGeneration: string) {
    return transaction(() => {
      assertGeneration(session, expectedGeneration);
      db.prepare("DELETE FROM sessions WHERE id=?").run(session);
      return createSession();
    });
  }
  function revoke(session: string) {
    db.prepare("DELETE FROM sessions WHERE id=?").run(session);
  }
  function approve(
    session: string,
    details: Selection,
    expectedGeneration: string,
  ) {
    return transaction(() => {
      assertGeneration(session, expectedGeneration);
      if (!valid(details))
        throw new Problem(400, "Invalid seating or party size");
      const intent = randomUUID();
      db.prepare("INSERT INTO approvals VALUES (?,?,?,?,?)").run(
        session,
        intent,
        details.slot,
        details.guests,
        now() + 120000,
      );
      return { intent };
    });
  }
  function usage(session: string) {
    return Number(
      db
        .prepare(
          "SELECT count(*) n FROM units JOIN reservations USING(receipt) WHERE session=?",
        )
        .get(session)!.n,
    );
  }
  function reserve(
    session: string,
    intent: string,
    expectedGeneration: string,
  ) {
    const start = performance.now(),
      trace = randomUUID();
    return transaction(() => {
      const record = (outcome: string, status: number, receipt?: string) => {
        db.prepare("INSERT INTO events VALUES(?,?,?,?,?)").run(
          session,
          trace,
          outcome,
          now(),
          performance.now() - start,
        );
        return { outcome, status, receipt, trace };
      };
      assertGeneration(session, expectedGeneration);
      // A committed intent is replayable while its owning session is authorized,
      // even after the short-lived approval itself has expired.
      const existing = db
        .prepare(
          "SELECT receipt,active FROM reservations WHERE session=? AND intent=?",
        )
        .get(session, intent);
      if (existing)
        return record(
          existing.active ? "replayed" : "cancelled",
          200,
          String(existing.receipt),
        );
      const approval = db
        .prepare("SELECT * FROM approvals WHERE session=? AND intent=?")
        .get(session, intent);
      if (!approval) throw new Problem(403, "Approval required");
      if (Number(approval.expires) <= now()) return record("expired", 410);
      if (usage(session) >= quota) return record("quota exhausted", 409);
      const receipt = randomUUID();
      const result = db
        .prepare(
          "INSERT INTO reservations(receipt,session,intent,slot) VALUES(?,?,?,?) ON CONFLICT(session,slot) WHERE active=1 DO NOTHING",
        )
        .run(receipt, session, intent, approval.slot);
      if (!result.changes) return record("occupied", 409);
      db.prepare("INSERT INTO units VALUES(?)").run(receipt);
      return record("created", 201, receipt);
    });
  }
  function cancel(
    session: string,
    receipt: string,
    expectedGeneration: string,
  ) {
    return transaction(() => {
      assertGeneration(session, expectedGeneration);
      const result = db
        .prepare(
          "UPDATE reservations SET active=0 WHERE session=? AND receipt=?",
        )
        .run(session, receipt);
      if (!result.changes) throw new Problem(404, "Unknown receipt");
      return { outcome: "cancelled" };
    });
  }
  function snapshot(session: string) {
    const identity = db
      .prepare("SELECT generation FROM sessions WHERE id=?")
      .get(session) as { generation: string } | undefined;
    const bookings = db
      .prepare(
        "SELECT receipt,intent,r.slot,guests,active FROM reservations r JOIN approvals USING(session,intent) WHERE session=? ORDER BY r.rowid DESC",
      )
      .all(session);
    const events = db
      .prepare(
        "SELECT outcome,trace,at,ms FROM events WHERE session=? ORDER BY rowid DESC LIMIT 12",
      )
      .all(session);
    const stats = db
      .prepare(
        "SELECT count(*) attempts,count(*) FILTER (WHERE outcome='replayed') replays FROM events WHERE session=?",
      )
      .get(session);
    return {
      bookings,
      events,
      ...stats,
      generation: identity?.generation,
      units: usage(session),
      available: slots.filter(
        (slot) => !bookings.some((b) => b.active && b.slot === slot),
      ),
    };
  }
  return {
    open,
    reset,
    revoke,
    alive,
    approve,
    reserve,
    cancel,
    snapshot,
    close: () => db.close(),
  };
}
