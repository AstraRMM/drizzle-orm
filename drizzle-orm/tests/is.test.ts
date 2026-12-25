import { describe, test } from 'vitest';
import { Column, is, SQL, sql } from '~/index.ts';
import { jsonb, PgArray, PgColumn, PgDialect, PgSerial, pgTable, serial } from '~/pg-core/index.ts';
import { drizzle } from '~/pg-proxy/index.ts';

const pgExampleTable = pgTable('test', {
	a: serial('a').array(),
});

describe.concurrent('is', () => {
	test('Column', ({ expect }) => {
		expect(is(pgExampleTable.a, Column)).toBe(true);
		expect(is(pgExampleTable.a, PgColumn)).toBe(true);
		expect(is(pgExampleTable.a, PgArray)).toBe(true);
		expect(is(pgExampleTable.a, PgSerial)).toBe(false);
	});
});

describe.concurrent('values without a prototype', () => {
	const document = () => Object.assign(Object.create(null) as Record<string, unknown>, { a: 1 });
	const documents = pgTable('documents', { id: serial('id'), body: jsonb('body') });
	const db = drizzle(async () => ({ rows: [] }));

	test('are not entities', ({ expect }) => {
		expect(is(document(), SQL)).toBe(false);
		expect(is(document(), Column)).toBe(false);
	});

	test('can be bound in a template', ({ expect }) => {
		const value = document();
		expect(new PgDialect().sqlToQuery(sql`select ${value}`)).toMatchObject({ sql: 'select $1', params: [value] });
	});

	test('can be inserted and updated', ({ expect }) => {
		expect(db.insert(documents).values({ body: document() }).toSQL().params).toEqual(['{"a":1}']);
		expect(db.update(documents).set({ body: document() }).toSQL().params).toEqual(['{"a":1}']);
	});
});
