// Pure helpers: numbers, ordinals, spoken times and dates. No DOM.

const ONES = ["zero", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine",
  "ten", "eleven", "twelve", "thirteen", "fourteen", "fifteen", "sixteen", "seventeen",
  "eighteen", "nineteen"];
const TENS = ["", "", "twenty", "thirty", "forty", "fifty", "sixty", "seventy", "eighty", "ninety"];
const ORDINAL_FIX = { one: "first", two: "second", three: "third", five: "fifth",
  eight: "eighth", nine: "ninth", twelve: "twelfth" };
const WEEKDAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
const MONTH_NAMES = ["January", "February", "March", "April", "May", "June", "July",
  "August", "September", "October", "November", "December"];

/** Integer 0..999999 -> words ("forty-two"). */
export function numberToWords(n) {
  n = Math.trunc(n);
  if (n < 0) return `minus ${numberToWords(-n)}`;
  if (n < 20) return ONES[n];
  if (n < 100) return TENS[Math.floor(n / 10)] + (n % 10 ? `-${ONES[n % 10]}` : "");
  if (n < 1000) {
    const rest = n % 100;
    return `${ONES[Math.floor(n / 100)]} hundred${rest ? ` ${numberToWords(rest)}` : ""}`;
  }
  const rest = n % 1000;
  return `${numberToWords(Math.floor(n / 1000))} thousand${rest ? ` ${numberToWords(rest)}` : ""}`;
}

/** Integer -> ordinal words ("twenty-ninth"). */
export function ordinalWords(n) {
  const words = numberToWords(n);
  const match = words.match(/([a-z]+)$/);
  const last = match[1];
  let fixed = ORDINAL_FIX[last];
  if (!fixed) fixed = last.endsWith("y") ? `${last.slice(0, -1)}ieth` : `${last}th`;
  return words.slice(0, -last.length) + fixed;
}

/**
 * 24-hour clock -> "ten forty-three AM", "noon", "midnight", "two oh five PM".
 * No periods: voices treat "P.M." as a sentence end and pause after it.
 */
export function spokenTime(hours, minutes) {
  if (minutes === 0 && hours === 12) return "noon";
  if (minutes === 0 && (hours === 0 || hours === 24)) return "midnight";
  const suffix = hours % 24 < 12 ? "AM" : "PM";
  const h12 = hours % 12 === 0 ? 12 : hours % 12;
  let mins = "";
  if (minutes > 0 && minutes < 10) mins = ` oh ${ONES[minutes]}`;
  else if (minutes >= 10) mins = ` ${numberToWords(minutes)}`;
  return `${numberToWords(h12)}${mins} ${suffix}`;
}

/** "1043" + "AM" -> { hours: 10, minutes: 43 }. Also accepts "4" or "12". Null if invalid. */
export function parseClock(digits, meridiem) {
  const value = digits.length <= 2 ? Number(digits) * 100 : Number(digits);
  let hours = Math.floor(value / 100);
  const minutes = value % 100;
  if (hours < 1 || hours > 12 || minutes > 59) return null;
  const pm = meridiem.toUpperCase() === "PM";
  if (hours === 12) hours = pm ? 12 : 0;
  else if (pm) hours += 12;
  return { hours, minutes };
}

/** Date -> "Sunday November twenty-ninth". */
export function spokenDate(date) {
  return `${WEEKDAYS[date.getDay()]} ${MONTH_NAMES[date.getMonth()]} ${ordinalWords(date.getDate())}`;
}

/** ["A","B","C"] -> "A, B, and C". */
export function joinList(items) {
  if (items.length <= 1) return items.join("");
  if (items.length === 2) return `${items[0]} and ${items[1]}`;
  return `${items.slice(0, -1).join(", ")}, and ${items[items.length - 1]}`;
}

export const MONTH_INDEX = { Jan: 0, Feb: 1, Mar: 2, Apr: 3, May: 4, Jun: 5, Jul: 6,
  Aug: 7, Sep: 8, Oct: 9, Nov: 10, Dec: 11 };
