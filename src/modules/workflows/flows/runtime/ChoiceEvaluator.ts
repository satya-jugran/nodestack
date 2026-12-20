import { ChoiceRule } from '../types';
import { FlowPathMapper } from '../utils/FlowPathMapper';

type ChoicePredicate = (rule: ChoiceRule, val: unknown, payload: any) => boolean;

function toComparableNumber(val: unknown): number | null {
  if (val === undefined || val === null) return null;
  const num = typeof val === 'number' ? val : Number(val);
  return Number.isNaN(num) ? null : num;
}

function toComparableBoolean(val: unknown): boolean | undefined {
  if (typeof val === 'boolean') return val;
  if (val === 'true') return true;
  if (val === 'false') return false;
  if (val === undefined || val === null) return undefined;
  return Boolean(val);
}

function compareNumeric(
  val: unknown,
  expected: number | undefined,
  comparator: (a: number, b: number) => boolean
): boolean {
  const numVal = toComparableNumber(val);
  if (numVal === null || expected === undefined || Number.isNaN(expected)) {
    return false;
  }
  return comparator(numVal, expected);
}

const CHOICE_OPERATOR_STRATEGIES: ReadonlyArray<{
  readonly key: keyof ChoiceRule;
  readonly check: ChoicePredicate;
}> = [
  {
    key: 'isPresent',
    check: (rule, val) => (val !== undefined && val !== null) === rule.isPresent,
  },
  {
    key: 'stringEquals',
    check: (rule, val) => val !== undefined && val !== null && String(val) === rule.stringEquals,
  },
  {
    key: 'numericEquals',
    check: (rule, val) => compareNumeric(val, rule.numericEquals, (a, b) => a === b),
  },
  {
    key: 'numericGreaterThan',
    check: (rule, val) => compareNumeric(val, rule.numericGreaterThan, (a, b) => a > b),
  },
  {
    key: 'numericLessThan',
    check: (rule, val) => compareNumeric(val, rule.numericLessThan, (a, b) => a < b),
  },
  {
    key: 'numericGreaterThanEquals',
    check: (rule, val) => compareNumeric(val, rule.numericGreaterThanEquals, (a, b) => a >= b),
  },
  {
    key: 'numericLessThanEquals',
    check: (rule, val) => compareNumeric(val, rule.numericLessThanEquals, (a, b) => a <= b),
  },
  {
    key: 'booleanEquals',
    check: (rule, val) => toComparableBoolean(val) === rule.booleanEquals,
  },
  {
    key: 'and',
    check: (rule, _val, payload) =>
      Array.isArray(rule.and) &&
      rule.and.length > 0 &&
      rule.and.every((subRule) => ChoiceEvaluator.evaluate(subRule, payload)),
  },
  {
    key: 'or',
    check: (rule, _val, payload) =>
      Array.isArray(rule.or) &&
      rule.or.length > 0 &&
      rule.or.some((subRule) => ChoiceEvaluator.evaluate(subRule, payload)),
  },
  {
    key: 'not',
    check: (rule, _val, payload) =>
      Boolean(rule.not && typeof rule.not === 'object') &&
      !ChoiceEvaluator.evaluate(rule.not!, payload),
  },
];

export class ChoiceEvaluator {
  public static evaluate(rule: ChoiceRule, payload: any): boolean {
    if (!rule || typeof rule !== 'object') {
      return false;
    }

    const val = rule.variable ? FlowPathMapper.get(payload, rule.variable) : undefined;
    let evaluatedAny = false;

    for (const strategy of CHOICE_OPERATOR_STRATEGIES) {
      if (rule[strategy.key] !== undefined) {
        evaluatedAny = true;
        if (!strategy.check(rule, val, payload)) {
          return false;
        }
      }
    }

    return evaluatedAny;
  }

  public static findNextState(
    choices: ChoiceRule[],
    defaultBranch: string | undefined,
    payload: any
  ): string | undefined {
    for (const choice of choices) {
      if (this.evaluate(choice, payload)) {
        return choice.next;
      }
    }
    return defaultBranch;
  }
}
