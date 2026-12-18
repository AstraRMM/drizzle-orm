import type { Table } from './pgSchema';

const token =
	/\$([a-zA-Z_]\w*|)\$[\s\S]*?\$\1\$|[eE]'(?:[^'\\]|\\.|'')*'|'(?:[^']|'')*'|"(?:[^"]|"")*"|[a-zA-Z_][\w$]*|\d+(?:\.\d+)?|::|[+*/<>=~!@#%^&|?\x60-]+|\S/g;

function split(tokens: string[], separator: string): string[][] {
	const groups: string[][] = [[]];
	let depth = 0;
	for (const value of tokens) {
		if (value === '(' || value === '[' || value === 'case') depth++;
		if (value === ')' || value === ']' || value === 'end') depth--;
		if (depth === 0 && value === separator) groups.push([]);
		else groups[groups.length - 1].push(value);
	}
	return groups;
}

function unwrap(tokens: string[]): string[] {
	while (tokens[0] === '(' && tokens[tokens.length - 1] === ')') {
		let depth = 0;
		for (let i = 0; i < tokens.length - 1; i++) {
			if (tokens[i] === '(') depth++;
			if (tokens[i] === ')' && --depth === 0) return tokens;
		}
		tokens = tokens.slice(1, -1);
	}
	return tokens;
}

function caseArms(tokens: string[]) {
	return split(tokens.slice(1, -1), 'when').map((part) => {
		const [condition, result] = split(part, 'then');
		return { condition, values: result ? split(result, 'else') : [] };
	});
}

function hasBigintResult(input: string[]): boolean {
	const tokens = unwrap(input);
	if (tokens[0] === 'case' && tokens[tokens.length - 1] === 'end') {
		return caseArms(tokens).some(({ values }) => values.some(hasBigintResult));
	}
	if (tokens[tokens.length - 2] !== '::' || tokens[tokens.length - 1] !== 'bigint') return false;
	const operand = tokens.slice(0, -2);
	const bare = unwrap(operand);
	return bare.length === 1 ? !/^\d+$/.test(bare[0]) : bare.length < operand.length;
}

function columnLiteral(values: string[], column: string, table: Table): string[] {
	if (!values[0]?.startsWith("'") || values[1] !== '::') return values;
	const declared = table.columns[unquote(column)];
	if (!declared?.typeSchema || declared.type !== unquote(values[values.length - 1])) return values;
	if (values.length === 3 || (values.length === 5 && values[3] === '.' && declared.typeSchema === unquote(values[2]))) {
		return [values[0]];
	}
	return values;
}

function comparableGroup(input: string[], table: Table): unknown {
	const compare = (part: string[]) => comparableGroup(part, table);
	const tokens = unwrap(input);
	for (const operator of ['or', 'and']) {
		const groups = split(tokens, operator);
		if (groups.length > 1) return [operator, groups.map(compare)];
	}

	const compareAlternative = (part: string[], bigint: boolean) => {
		if (
			bigint && part.length === 5 && part[0] === '(' && /^\d+$/.test(part[1]) && part.slice(2).join('') === ')::bigint'
		) {
			return [part[1]];
		}
		return compare(part);
	};

	if (tokens[0] === 'case' && tokens[tokens.length - 1] === 'end') {
		const arms = caseArms(tokens);
		const bigint = arms.some(({ values }) => values.some(hasBigintResult));
		return [
			'case',
			arms.map(({ condition, values }) => [
				compare(condition),
				values.map((part) => compareAlternative(part, bigint)),
			]),
		];
	}

	if (tokens[1] === '(' && tokens[tokens.length - 1] === ')' && unwrap(tokens.slice(1)).length < tokens.length - 1) {
		const args = split(tokens.slice(2, -1), ',');
		const bigint = tokens[0] === 'coalesce' && args.some(hasBigintResult);
		return [tokens[0], args.map((part) => compareAlternative(part, bigint))];
	}

	const [column, op, quantifier, open, array, bracket] = tokens;
	if (
		((op === '=' && quantifier === 'any') || (op === '<>' && quantifier === 'all'))
		&& open === '(' && array === 'array' && bracket === '['
		&& tokens[tokens.length - 2] === ']' && tokens[tokens.length - 1] === ')'
	) {
		const values = split(tokens.slice(6, -2), ',').map((part) => columnLiteral(part, column, table));
		if (values.every((part) => part.length === 1 && part[0].startsWith("'"))) {
			return [column, op === '=' ? 'in' : 'not in', values];
		}
	}
	if ((op === 'in' || (op === 'not' && quantifier === 'in')) && tokens[tokens.length - 1] === ')') {
		const list = tokens.slice(op === 'in' ? 2 : 3);
		if (unwrap(list).length < list.length) {
			const values = split(list.slice(1, -1), ',').map((part) => columnLiteral(part, column, table));
			return [column, op === 'in' ? 'in' : 'not in', values];
		}
	}
	for (const operator of ['=', '<>', '>=', '<=', '<', '>']) {
		const parts = split(tokens, operator);
		if (parts.length !== 2) continue;
		const [lhs, rhs] = parts.map(unwrap);
		return [operator, compare(lhs), compare(lhs.length === 1 ? columnLiteral(rhs, lhs[0], table) : rhs)];
	}

	if (tokens[tokens.length - 2] === '::') {
		const type = tokens[tokens.length - 1];
		const operand = tokens.slice(0, -2);
		const bare = unwrap(operand);
		if (bare.length === 1 && type === 'text') {
			const columnType = table.columns[unquote(bare[0])]?.type;
			if (columnType && /^(?:varchar|character varying)(?:\(\d+\))?$/.test(columnType)) return bare;
		}
		if (bare.length === 1 || bare.length !== operand.length) return ['cast', compare(bare), type];
	}
	return tokens;
}

function unquote(name: string): string {
	return name.startsWith('"') ? name.slice(1, -1).replaceAll('""', '"') : name;
}

export function comparableColumn(name: string): string {
	if (/^[a-z_][a-z0-9_$]*$/.test(name) && !/^(true|false|null|and|or|case|end|then|else|when|not|is|in)$/.test(name)) {
		return name;
	}
	return '"' + name.replaceAll('"', '""') + '"';
}

export function comparableIndexSql(sql: string, table: Table): unknown {
	const tokens = sql.match(token) ?? [];
	const result: string[] = [];
	const quoted = (name: string) => '"' + name.replaceAll('"', '""') + '"';
	for (let i = 0; i < tokens.length; i++) {
		const value = tokens[i];
		if (value === quoted(table.schema || 'public') && tokens[i + 1] === '.' && tokens[i + 2] === quoted(table.name)) {
			i++;
			continue;
		}
		if (value === quoted(table.name) && tokens[i + 1] === '.' && tokens[i + 2]?.startsWith('"')) {
			i++;
			continue;
		}
		if (value.startsWith("'")) {
			result.push(value);
			if (tokens[i + 1] === '::' && tokens[i + 2] === 'text') i += 2;
		} else if (value.startsWith('"')) {
			const name = unquote(value);
			result.push(Object.prototype.hasOwnProperty.call(table.columns, name) ? comparableColumn(name) : value);
		} else if (value.startsWith('$') || /^[eE]'/.test(value)) {
			result.push(value);
		} else {
			result.push(value === '!=' ? '<>' : value.toLowerCase());
		}
	}
	return comparableGroup(result, table);
}
