/**
 * A sum of money: a number with a currency or a "thousands" word beside it.
 *
 * Not an accusation. People name prices, fines and salaries; this only says a
 * message is about something, however short it is. Bounded on every side, so the
 * cost stays linear in the length of the text.
 */
const UNIT = String.raw`(?:[кk]|тыс\p{L}{0,4}|тис\p{L}{0,4}|р|руб\p{L}{0,4}|грн|грив\p{L}{0,4}|` +
  String.raw`дол\p{L}{0,6}|[єе]вро|uah|usdt?|eur|rub|tl|z[lł]|\p{Sc})`
const SUM_REGEX = new RegExp(
  String.raw`(?<![\p{L}\p{N}])\d[\d\s.,]{0,12}${UNIT}(?![\p{L}\p{N}])|\p{Sc}\s?\d`, 'iu'
)

export const namesSum = (text: string): boolean => SUM_REGEX.test(text)
