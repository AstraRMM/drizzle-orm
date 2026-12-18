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

function comparableGroup(input: string[], table: Table): unknown {
	const compare = (part: string[]) => comparableGroup(part, table);
	const tokens = unwrap(input);
	for (const operator of ['or', 'and']) {
		const groups = split(tokens, operator);
		if (groups.length > 1) return [operator, groups.map(compare)];
	}

	const compareAlternative = (part: string[]) => {
		if (part.length === 5 && part[0] === '(' && /^\d+$/.test(part[1]) && part.slice(2).join('') === ')::bigint') {
			const otherBigint = tokens.some((v, i) => v === 'bigint' && tokens[i - 1] === '::' && !/^\d+$/.test(tokens[i - 3]));
			if (otherBigint) return [part[1]];
		}
		return compare(part);
	};

	if (tokens[0] === 'case' && tokens[tokens.length - 1] === 'end') {
		const parts = split(tokens.slice(1, -1), 'when');
		return ['case', parts.map((part) => {
			const [condition, result] = split(part, 'then');
			return [compare(condition), result && split(result, 'else').map(compareAlternative)];
		})];
	}

	if (tokens[1] === '(' && tokens[tokens.length - 1] === ')' && unwrap(tokens.slice(1)).length < tokens.length - 1) {
		const args = split(tokens.slice(2, -1), ',');
		return [tokens[0], args.map(tokens[0] === 'coalesce' ? compareAlternative : compare)];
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
	for (const operator of ['=', '<>', '>=', '<=', '<', '>']) {
		const parts = split(tokens, operator);
		if (parts.length !== 2) continue;
		const [lhs, rhs] = parts.map(unwrap);
		if (lhs.length === 1 && rhs.length === 3 && rhs[0].startsWith("'") && rhs[1] === '::') {
			const type = table.columns[unquote(lhs[0])]?.type;
			if (type === unquote(rhs[2])) return [operator, compare(lhs), [rhs[0]]];
		}
		return [operator, compare(lhs), compare(rhs)];
	}

	if (tokens[tokens.length - 2] === '::') {
		const type = tokens[tokens.length - 1];
		const operand = tokens.slice(0, -2);
		const bare = unwrap(operand);
		if (bare.length === 1 && type === 'text') {
			const columnType = table.columns[unquote(bare[0])]?.type;
			if (columnType && /^(?:varchar|character varying)(?:\(\d+\))?$/.test(columnType)) return bare;
		}
		if (bare.length !== operand.length) return ['cast', compare(bare), type];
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
