import { PGlite } from '@electric-sql/pglite';
import { sql } from 'drizzle-orm';
import {
	boolean,
	date,
	index,
	integer,
	jsonb,
	pgEnum,
	pgSchema,
	pgSequence,
	pgTable,
	text,
	varchar,
} from 'drizzle-orm/pg-core';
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

test('pushSchema distinguishes quoted keywords from constants and accepts PostgreSQL rewrites', async () => {
	const client = new PGlite();
	try {
		await client.exec(`
			CREATE TYPE state AS ENUM ('open', 'closed');
			CREATE TABLE items (id integer, "displayName" varchar(100), "true" boolean, state state, payload jsonb);
			CREATE INDEX by_display ON items ("displayName" DESC);
			CREATE INDEX by_fold ON items (lower("displayName")) WHERE "displayName" != 'closed';
			CREATE INDEX by_state ON items (id) WHERE state = 'open';
			CREATE INDEX by_flag ON items (id) WHERE "true";
			CREATE INDEX by_event ON items (coalesce(payload->>'event', '') desc);
			CREATE INDEX by_sequence ON items (coalesce(
				CASE WHEN jsonb_typeof(payload->'sequence') = 'number'
				THEN ((payload->>'sequence')::numeric)::bigint ELSE 0 END, 0) DESC);
			CREATE INDEX by_long_key ON items (md5(replace(lower("displayName"), chr(92), repeat(chr(92), 2))));
		`);
		const state = pgEnum('state', ['open', 'closed']);
		const items = pgTable('items', {
			id: integer('id'),
			display: varchar('displayName', { length: 100 }),
			flag: boolean('true'),
			state: state('state'),
			payload: jsonb('payload'),
		}, (t) => [
			index('by_display').on(sql`${t.display} desc`),
			index('by_fold').on(sql`lower(${t.display})`).where(sql`${t.display} != 'closed'`),
			index('by_state').on(t.id).where(sql`${t.state} = 'open'`),
			index('by_flag').on(t.id).where(sql`true`),
			index('by_event').on(sql`coalesce(${t.payload}->>'event', '') desc`),
			index('by_sequence').on(sql`coalesce((case when jsonb_typeof(${t.payload}->'sequence') = 'number'
				then ((${t.payload}->>'sequence')::numeric)::bigint else 0 end), 0) desc`),
			index('by_long_key').on(sql`md5(replace(lower(${t.display}), chr(92), repeat(chr(92), 2)))`),
		]);
		const db = drizzle(client) as any;
		const plan = await pushSchema({ items, state }, db);
		expect(plan.statementsToExecute).toEqual([
			'DROP INDEX "by_flag";',
			'CREATE INDEX "by_flag" ON "items" USING btree ("id") WHERE true;',
		]);
		await plan.apply();
		expect((await pushSchema({ items, state }, db)).statementsToExecute).toStrictEqual([]);
	} finally {
		await client.close();
	}
});

test('pushSchema matches qualified enum labels and preserves CASE result types independently of conditions', async () => {
	const client = new PGlite();
	try {
		await client.exec(`
			CREATE SCHEMA app;
			CREATE TYPE app.state AS ENUM ('open', 'closed', 'archived');
			CREATE TABLE app.tasks (id integer, state app.state, day date);
			CREATE INDEX by_day ON app.tasks (id) WHERE day >= '2026-01-01';
			CREATE INDEX by_open ON app.tasks (id) WHERE state = 'open';
			CREATE INDEX by_active ON app.tasks (id) WHERE state IN ('open', 'closed');
			CREATE INDEX by_score ON app.tasks ((CASE WHEN id::bigint > 0 THEN 1::bigint ELSE 0::bigint END));
		`);
		const app = pgSchema('app');
		const state = app.enum('state', ['open', 'closed', 'archived']);
		const tasks = app.table('tasks', { id: integer('id'), state: state('state'), day: date('day') }, (t) => [
			index('by_day').on(t.id).where(sql`${t.day} >= '2026-01-01'`),
			index('by_open').on(t.id).where(sql`${t.state} = 'open'`),
			index('by_active').on(t.id).where(sql`${t.state} in ('open', 'closed')`),
			index('by_score').on(sql`(case when ${t.id}::bigint > 0 then 1 else 0 end)`),
		]);
		const db = drizzle(client) as any;
		const plan = await pushSchema({ app, state, tasks }, db, ['app']);
		expect(plan.statementsToExecute).toHaveLength(2);
		expect(plan.statementsToExecute[0]).toBe('DROP INDEX "app"."by_score";');
		await plan.apply();
		expect((await pushSchema({ app, state, tasks }, db, ['app'])).statementsToExecute).toStrictEqual([]);
	} finally {
		await client.close();
	}
});
