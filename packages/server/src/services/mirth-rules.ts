// What a Rule Builder rule of Mirth compares, as Mirth itself writes it in JavaScript.

export const RULE_BUILDER_CONDITION: Readonly<Record<string, string>> = {
  EXISTS: 'EXISTS', NOT_EXIST: 'NOT_EXISTS', EQUALS: 'EQUALS', NOT_EQUAL: 'NOT_EQUALS', CONTAINS: 'CONTAINS', NOT_CONTAIN: 'NOT_CONTAINS',
};

export interface RuleComparisons {
  readonly tests: readonly string[];
  readonly join: '&&' | '||';
}

/** As in `RuleBuilderRule.getScript`. */
export function ruleComparisons(field: string, condition: string, values: readonly string[]): RuleComparisons {
  const negated = condition.startsWith('NOT_');
  const join = negated ? '&&' : '||';
  if (condition === 'EXISTS' || condition === 'NOT_EXIST') return { tests: [`${field}.length ${negated ? '==' : '>'} 0`], join };
  const compared = values.length > 0 ? values : ['""'];
  if (condition === 'CONTAINS' || condition === 'NOT_CONTAIN') return { tests: compared.map((value) => `(${field}.indexOf(${value}) ${negated ? '==' : '!='} -1)`), join };
  return { tests: compared.map((value) => `${field} ${negated ? '!=' : '=='} ${value}`), join };
}
