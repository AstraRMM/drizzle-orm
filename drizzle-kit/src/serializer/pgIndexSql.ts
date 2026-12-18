import type { Table } from './pgSchema';

const token = /'(?:[^']|'')*'|"(?:[^"]|"")*"|[a-zA-Z_][\w$]*|\d+(?:\.\d+)?|::|[+*/<>=~!@#%^&|?\x60-]+|\S/g;

function split(tokens: string[], separator: string): string[][] {
	const groups: string[][] = [[]];
	let depth = 0;
	for (const value of tokens) {
		if (value === '(' || value === '[') depth++;
		if (value === ')' || value === ']') depth--;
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

function comparableGroup(input: string[]): unknown {
	const tokens = unwrap(input);
	for (const operator of ['or', 'and']) {
		const groups = split(tokens, operator);
		if (groups.length > 1) return [operator, groups.map(comparableGroup)];
	}

	if (tokens[1] === '(' && tokens[tokens.length - 1] === ')' && unwrap(tokens.slice(1)).length < tokens.length - 1) {
		return [tokens[0], split(tokens.slice(2, -1), ',').map(comparableGroup)];
	}

	const [column, op, quantifier, open, array, bracket] = tokens;
	if (
		((op === '=' && quantifier === 'any') || (op === '<>' && quantifier === 'all'))
		&& open === '(' && array === 'array' && bracket === '['
		&& tokens[tokens.length - 2] === ']' && tokens[tokens.length - 1] === ')'
	) {
		const values = tokens.slice(6, -2);
		if (values.every((v, i) => i % 2 === 0 ? v.startsWith("'") : v === ',')) {
			return [column, ...op === '=' ? [] : ['not'], 'in', '(', ...values, ')'];
		}
	}
	return tokens;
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
			const name = value.slice(1, -1);
			result.push(/^[a-z_][a-z0-9_$]*$/.test(name) && Object.prototype.hasOwnProperty.call(table.columns, name) ? name : value);
		} else {
			result.push(value.toLowerCase());
		}
	}
	return comparableGroup(result);
}
