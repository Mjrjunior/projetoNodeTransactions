/**
 * Monetary domain helpers using exact integer cents.
 *
 * Documented range limits:
 * - Precision: exact integer cents (at most 2 effective decimal places).
 *   Equivalent decimal notations (e.g. 1.2300, 1e-2) are accepted when exact;
 *   sub-cent values (e.g. 1e-3, 9999999999999.991, 0.100000000000000001) are
 *   rejected explicitly and never rounded.
 * - Maximum representable magnitude: 9,999,999,999,999.99 (999,999,999,999,999 cents).
 *   Within [-MAX_AMOUNT_CENTS, +MAX_AMOUNT_CENTS], every cent value fits safely in
 *   JS Number.MAX_SAFE_INTEGER and signed 64-bit SQL integers, and maps bijectively
 *   to a distinct IEEE-754 double (ULP <= 2^-9 < 0.005) with exact JSON output.
 * - Creation requires strictly positive amounts in [0.01, MAX_AMOUNT].
 * - Totals or stored values outside [-MAX_AMOUNT_CENTS, +MAX_AMOUNT_CENTS] raise
 *   MonetaryOverflowError (HTTP 422) instead of losing precision silently.
 */

export const CENTS_PER_UNIT = 100
export const MAX_AMOUNT_CENTS = 999_999_999_999_999
export const MAX_AMOUNT_CENTS_BIGINT = BigInt(MAX_AMOUNT_CENTS)
export const MIN_AMOUNT_CENTS_BIGINT = -MAX_AMOUNT_CENTS_BIGINT
export const MAX_AMOUNT = MAX_AMOUNT_CENTS / CENTS_PER_UNIT
export const MIN_POSITIVE_AMOUNT = 0.01

// Original schema used decimal(10, 2) -> max +/- 99,999,999.99.
export const LEGACY_DECIMAL_10_2_MAX_CENTS_BIGINT = BigInt('9999999999')

const MAX_AMOUNT_CENTS_DIGIT_COUNT = BigInt(String(MAX_AMOUNT_CENTS).length)
const DECIMAL_SCIENTIFIC_REGEX = /^([+-])?(\d+)(?:\.(\d+))?(?:[eE]([+-]?\d+))?$/
const INTEGER_STRING_REGEX = /^[+-]?\d+$/

export class InvalidMonetaryAmountError extends Error {
  readonly statusCode = 400
  readonly code = 'INVALID_MONETARY_AMOUNT'

  constructor(message: string) {
    super(message)
    this.name = 'InvalidMonetaryAmountError'
  }
}

export class MonetaryOverflowError extends Error {
  readonly statusCode = 422
  readonly code = 'MONETARY_OVERFLOW'

  constructor(message: string) {
    super(message)
    this.name = 'MonetaryOverflowError'
  }
}

export interface ParseAmountOptions {
  requirePositive?: boolean
}

export function parseAmountToCents(
  value: number | string,
  options: ParseAmountOptions = {},
): number {
  const { requirePositive = false } = options
  let raw: string

  if (typeof value === 'number') {
    if (!Number.isFinite(value)) {
      throw new InvalidMonetaryAmountError('Amount must be a finite number.')
    }

    raw = Object.is(value, -0) ? '0' : String(value)
  } else if (typeof value === 'string') {
    raw = value.trim()
  } else {
    throw new InvalidMonetaryAmountError(
      'Amount must be a valid decimal number.',
    )
  }

  const match = DECIMAL_SCIENTIFIC_REGEX.exec(raw)

  if (!match) {
    throw new InvalidMonetaryAmountError(
      `Invalid monetary amount "${raw}": expected a decimal number with at most 2 decimal places.`,
    )
  }

  const [
    ,
    signSymbol,
    integerDigits,
    fractionalDigits = '',
    exponentDigits = '0',
  ] = match
  const sign = signSymbol === '-' ? BigInt(-1) : BigInt(1)
  const significantDigits = (integerDigits + fractionalDigits).replace(
    /^0+/,
    '',
  )

  let cents: bigint

  if (significantDigits.length === 0) {
    cents = BigInt(0)
  } else {
    let trimmedDigits = significantDigits
    let trailingZeros = 0

    while (trimmedDigits.endsWith('0')) {
      trimmedDigits = trimmedDigits.slice(0, -1)
      trailingZeros += 1
    }

    const scaleShift =
      BigInt(exponentDigits) -
      BigInt(fractionalDigits.length) +
      BigInt(2) +
      BigInt(trailingZeros)

    if (scaleShift < BigInt(0)) {
      throw new InvalidMonetaryAmountError(
        `Invalid monetary amount "${raw}": precision exceeds 2 decimal places.`,
      )
    }

    if (
      BigInt(trimmedDigits.length) + scaleShift >
      MAX_AMOUNT_CENTS_DIGIT_COUNT
    ) {
      if (requirePositive) {
        if (sign < BigInt(0)) {
          throw new InvalidMonetaryAmountError(
            'Amount must be strictly greater than zero.',
          )
        }

        throw new InvalidMonetaryAmountError(
          `Amount "${raw}" exceeds maximum supported value of ${MAX_AMOUNT}.`,
        )
      }

      throw new MonetaryOverflowError(
        `Monetary amount "${raw}" exceeds supported range [-${MAX_AMOUNT}, ${MAX_AMOUNT}].`,
      )
    }

    cents = sign * BigInt(`${trimmedDigits}${'0'.repeat(Number(scaleShift))}`)
  }

  if (requirePositive && cents <= BigInt(0)) {
    throw new InvalidMonetaryAmountError(
      'Amount must be strictly greater than zero.',
    )
  }

  if (cents < MIN_AMOUNT_CENTS_BIGINT || cents > MAX_AMOUNT_CENTS_BIGINT) {
    if (requirePositive) {
      throw new InvalidMonetaryAmountError(
        `Amount "${raw}" exceeds maximum supported value of ${MAX_AMOUNT}.`,
      )
    }

    throw new MonetaryOverflowError(
      `Monetary amount "${raw}" exceeds supported range [-${MAX_AMOUNT}, ${MAX_AMOUNT}].`,
    )
  }

  return Number(cents)
}

export function parseCentsToBigInt(rawCents: number | string | bigint): bigint {
  if (typeof rawCents === 'bigint') {
    return rawCents
  }

  if (typeof rawCents === 'number') {
    if (!Number.isFinite(rawCents) || !Number.isInteger(rawCents)) {
      throw new Error(
        `Stored cents value "${String(rawCents)}" is not a valid integer.`,
      )
    }

    if (!Number.isSafeInteger(rawCents)) {
      throw new MonetaryOverflowError(
        `Stored cents value "${String(
          rawCents,
        )}" exceeds safe integer precision.`,
      )
    }

    return BigInt(rawCents)
  }

  if (typeof rawCents === 'string') {
    const trimmed = rawCents.trim()

    if (!INTEGER_STRING_REGEX.test(trimmed)) {
      throw new Error(
        `Stored cents value "${rawCents}" is not a valid integer.`,
      )
    }

    return BigInt(trimmed)
  }

  throw new Error('Stored cents value is invalid.')
}

export function centsToAmount(rawCents: number | string | bigint): number {
  const cents = parseCentsToBigInt(rawCents)

  if (cents < MIN_AMOUNT_CENTS_BIGINT || cents > MAX_AMOUNT_CENTS_BIGINT) {
    throw new MonetaryOverflowError(
      `Monetary total (${cents.toString()} cents) exceeds supported numeric range [-${MAX_AMOUNT}, ${MAX_AMOUNT}].`,
    )
  }

  const amount = Number(cents) / CENTS_PER_UNIT

  return amount === 0 ? 0 : amount
}

export function centsToDecimalString(
  rawCents: number | string | bigint,
): string {
  const cents = parseCentsToBigInt(rawCents)
  const sign = cents < BigInt(0) ? '-' : ''
  const abs = cents < BigInt(0) ? -cents : cents
  const integerPart = abs / BigInt(CENTS_PER_UNIT)
  const fractionalPart = (abs % BigInt(CENTS_PER_UNIT))
    .toString()
    .padStart(2, '0')

  return `${sign}${integerPart.toString()}.${fractionalPart}`
}

export function isDatabaseIntegerOverflowError(error: unknown): boolean {
  if (!error || typeof error !== 'object') {
    return false
  }

  const err = error as { code?: unknown; message?: unknown }
  const code = typeof err.code === 'string' ? err.code : ''
  const message = typeof err.message === 'string' ? err.message : ''

  return (
    code === '22003' ||
    /integer overflow/i.test(message) ||
    /numeric field overflow/i.test(message) ||
    /out of range for type bigint/i.test(message)
  )
}
