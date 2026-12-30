/** Keep native formatting for ordinary JSON. Deep legacy data can still be written as compact JSON. */
export function stringifyJson(value: object, space?: number): string {
	try {
		return JSON.stringify(value, undefined, space);
	} catch (err) {
		if (!(err instanceof RangeError) || err.message !== "Maximum call stack size exceeded") throw err;
		return serialize(value, false);
	}
}

/** Stable JSON: object keys sorted, so equal arguments give equal keys. */
export function stableStringify(value: unknown): string {
	return serialize(value, true);
}

function jsonValue(value: unknown, key: string): unknown {
	if (value !== null && (typeof value === "object" || typeof value === "function" || typeof value === "bigint")) {
		const toJSON = (value as { toJSON?: unknown }).toJSON;
		if (typeof toJSON === "function") value = toJSON.call(value, key);
	}
	if (value instanceof Number || value instanceof String || value instanceof Boolean) return value.valueOf();
	return value;
}

function serialize(value: unknown, stable: boolean): string {
	type Frame = { index: number; length: number } & (
		| { value: unknown[]; keys?: undefined }
		| { value: Record<string, unknown>; keys: string[]; hasProperties: boolean }
	);
	const stack: Frame[] = [];
	const ancestors = new Set<object>();
	const parts: string[] = [];
	if (!stable) value = jsonValue(value, "");

	for (;;) {
		if (value !== null && typeof value === "object") {
			if (ancestors.has(value)) throw new TypeError("Converting circular structure to JSON");
			ancestors.add(value);
			if (Array.isArray(value)) {
				parts.push("[");
				stack.push({ value, index: 0, length: value.length });
			} else {
				const keys = Object.keys(value);
				if (stable) keys.sort();
				parts.push("{");
				stack.push({ value: value as Record<string, unknown>, keys, index: 0, length: keys.length, hasProperties: false });
			}
		} else {
			const serialized = JSON.stringify(value ?? null);
			const parent = stack[stack.length - 1];
			if (!parent) return serialized;
			// Preserve the established stable keys even for non-JSON values.
			parts.push(serialized ?? (stable ? (parent.keys ? "undefined" : "") : "null"));
		}

		// Find the next child, closing finished containers along the way.
		for (;;) {
			const frame = stack[stack.length - 1];
			if (!frame) return parts.join("");
			if (frame.index === frame.length) {
				parts.push(frame.keys ? "}" : "]");
				ancestors.delete(frame.value);
				stack.pop();
				continue;
			}

			const index = frame.index++;
			if (frame.keys) {
				const key = frame.keys[index];
				value = frame.value[key];
				if (!stable) {
					value = jsonValue(value, key);
					if (value === undefined || typeof value === "function" || typeof value === "symbol") continue;
				}
				if (frame.hasProperties) parts.push(",");
				parts.push(JSON.stringify(key), ":");
				frame.hasProperties = true;
			} else {
				if (index > 0) parts.push(",");
				if (stable && !(index in frame.value)) continue;
				value = frame.value[index];
				if (!stable) value = jsonValue(value, String(index));
			}
			break;
		}
	}
}
