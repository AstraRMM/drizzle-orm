import { PGlite } from '@electric-sql/pglite';
import { sql } from 'drizzle-orm';
import { index, integer, pgSequence, pgTable, text } from 'drizzle-orm/pg-core';
import { drizzle } from 'drizzle-orm/pglite';
import { pushSchema } from 'src/api';
import { expect, test } from 'vitest';

test('pushSchema leaves an index alone whose only difference is INCLUDE columns', async () => {
	const client = new PGlite();
	await client.exec(`
		CREATE TABLE "t" ("a" integer NOT NULL, "b" integer NOT NULL);
		CREATE INDEX "t_a_covering_idx" ON "t" ("a") INCLUDE ("b");
	`);
	const t = pgTable('t', { a: integer('a').notNull(), b: integer('b').notNull() }, (table) => [
		index('t_a_covering_idx').on(table.a),
	]);

	const { statementsToExecute } = await pushSchema({ t }, drizzle(client) as any);

	expect(statementsToExecute).toStrictEqual([]);
});

test('pushSchema keeps a declared sequence that a table outside the tables filter owns', async () => {
	const client = new PGlite();
	await client.exec(`
		CREATE TABLE "ledger" ("id" integer PRIMARY KEY);
		CREATE SEQUENCE "ledger_numbers" OWNED BY "ledger"."id";
	`);
	const ledgerNumbers = pgSequence('ledger_numbers');

	const { statementsToExecute } = await pushSchema({ ledgerNumbers }, drizzle(client) as any, undefined, [
		'!ledger',
	]);

	expect(statementsToExecute.filter((it) => /\bSEQUENCE\b/.test(it))).toStrictEqual([]);
});

test('pushSchema replaces only changed index expressions and predicates, then converges', async () => {
	const client = new PGlite();
	try {
		await client.exec(`
			CREATE TABLE events (name text NOT NULL, status text NOT NULL, id integer NOT NULL);
			CREATE INDEX by_hash ON events (substr(md5(name), 1, 16), id);
			CREATE INDEX by_status ON events (id) WHERE status = 'Open;--';
			CREATE INDEX by_state ON events (id) WHERE status IN ('queued', 'processing') AND name IS NOT NULL;
			CREATE INDEX by_group ON events (id) WHERE status = 'open' OR (status = 'done' AND id > 3);
		`);
		const events = pgTable('events', {
			name: text('name').notNull(),
			status: text('status').notNull(),
			id: integer('id').notNull(),
		}, (t) => [
			index('by_hash').on(sql`substr(md5(${t.name}), 1, 8)`, t.id),
			index('by_status').on(t.id).where(sql`${t.status} = 'open;--'`),
			index('by_state').on(t.id).where(sql`${t.status} in ('queued','processing') and ${t.name} is not null`),
			index('by_group').on(t.id).where(sql`(${t.status} = 'open' or ${t.status} = 'done') and ${t.id} > 3`),
		]);
		const db = drizzle(client) as any;
		const plan = await pushSchema({ events }, db);
		expect(plan.statementsToExecute).toHaveLength(6);
		for (const name of ['by_hash', 'by_status', 'by_group']) {
			expect(plan.statementsToExecute).toContain(`DROP INDEX "${name}";`);
			expect(plan.statementsToExecute.some((s) => s.startsWith(`CREATE INDEX "${name}"`))).toBe(true);
		}
		await plan.apply();
		expect((await pushSchema({ events }, db)).statementsToExecute).toStrictEqual([]);
	} finally {
		await client.close();
	}
});
