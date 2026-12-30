const ZERO = 48;

// Compare decimal values without rounding away digits or expanding exponents.
function exactDecimal(literal: string): string | undefined {
  const decimal = /^0[xob]/i.test(literal) ? BigInt(literal).toString() : literal;
  const match = /^([+-]?)(\d*)(?:\.(\d*))?(?:e([+-]?\d+))?$/i.exec(decimal);
  if (match === null) return undefined;
  const [, sign, whole = "", fraction = "", exponent = "0"] = match;
  const digits = whole + fraction;
  let start = 0;
  while (start < digits.length && digits.charCodeAt(start) === ZERO) start += 1;
  if (start === digits.length) return "0";
  let end = digits.length;
  while (digits.charCodeAt(end - 1) === ZERO) end -= 1;
  const scale = Number(exponent) - fraction.length + (digits.length - end);
  return `${sign === "-" ? "-" : ""}${digits.slice(start, end)}e${scale}`;
}

export function parseElicitationNumber(answer: unknown, integer: boolean): number | undefined {
  const literal = typeof answer === "string" ? answer.trim() : undefined;
  const parsed =
    typeof answer === "number"
      ? answer
      : literal !== undefined && literal.length > 0
        ? Number(literal)
        : Number.NaN;
  if (!Number.isFinite(parsed)) return undefined;
  if (!integer) return parsed;
  if (!Number.isInteger(parsed)) return undefined;
  // An integer past 2^53 can round to a different value when sent as JSON.
  return literal === undefined || exactDecimal(literal) === exactDecimal(JSON.stringify(parsed))
    ? parsed
    : undefined;
}
