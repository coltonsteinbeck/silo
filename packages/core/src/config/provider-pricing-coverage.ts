export interface PricedModelRef {
  provider: string;
  model: string;
}

const PRICING_INSERT =
  /INSERT\s+INTO\s+(?:public\.)?provider_pricing\s*\(([\s\S]*?)\)\s*VALUES\s*([\s\S]*?)(?=\bON\s+CONFLICT\b|\bRETURNING\b|;)/gi;

export function findPricedModels(sql: string): PricedModelRef[] {
  const priced: PricedModelRef[] = [];

  for (const match of sql.matchAll(PRICING_INSERT)) {
    const columns = (match[1] ?? '')
      .split(',')
      .map(column => column.trim().replace(/"/g, '').toLowerCase())
      .filter(Boolean);
    const providerIndex = columns.indexOf('provider');
    const modelIndex = columns.indexOf('model');
    if (providerIndex < 0 || modelIndex < 0) {
      throw new Error(
        'provider_pricing insert must name provider and model columns. Cost lookup cannot use an unordered row.'
      );
    }

    for (const fields of parseSqlTuples(match[2] ?? '')) {
      const provider = sqlString(fields[providerIndex] ?? '');
      const model = sqlString(fields[modelIndex] ?? '');
      if (!provider || !model) {
        throw new Error(
          'provider_pricing insert has a row without literal provider and model values. Seed both as SQL strings so coverage can see them.'
        );
      }
      priced.push({ provider, model });
    }
  }

  return priced;
}

export function findMissingProviderPrices(
  sql: string,
  required: readonly PricedModelRef[]
): PricedModelRef[] {
  const priced = new Set(findPricedModels(sql).map(modelKey));
  return required.filter(model => !priced.has(modelKey(model)));
}

export function missingProviderPriceMessage(missing: readonly PricedModelRef[]): string {
  const ids = missing.map(model => `${model.provider}/${model.model}`).join(', ');
  return `Active models have no provider_pricing row (${ids}). Cost lookup matches provider and model exactly, including API snapshot ids. Add an insert migration for each missing id.`;
}

function modelKey(model: PricedModelRef): string {
  return `${model.provider}\0${model.model}`;
}

function parseSqlTuples(valuesSql: string): string[][] {
  const tuples: string[][] = [];
  let index = 0;

  while (index < valuesSql.length) {
    if (valuesSql[index] !== '(') {
      index += 1;
      continue;
    }

    index += 1;
    const fields: string[] = [];
    let field = '';
    let inString = false;

    while (index < valuesSql.length) {
      const character = valuesSql[index] ?? '';
      if (inString) {
        field += character;
        if (character === "'" && valuesSql[index + 1] === "'") {
          field += valuesSql[index + 1];
          index += 2;
          continue;
        }
        if (character === "'") inString = false;
        index += 1;
        continue;
      }

      if (character === "'") {
        inString = true;
        field += character;
        index += 1;
        continue;
      }
      if (character === ',') {
        fields.push(field.trim());
        field = '';
        index += 1;
        continue;
      }
      if (character === ')') {
        fields.push(field.trim());
        tuples.push(fields);
        index += 1;
        break;
      }
      field += character;
      index += 1;
    }
  }

  return tuples;
}

function sqlString(field: string): string | null {
  const match = field.match(/^'((?:[^']|'')*)'$/);
  return match?.[1]?.replace(/''/g, "'") ?? null;
}
