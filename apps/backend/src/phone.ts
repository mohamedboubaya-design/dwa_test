// Same rules as validPhone/normalizePhone in the frontend.

const separators = /[\s.\-()]/g;

/** Algerian mobile: 05, 06 or 07 followed by 8 digits, or the +213 form. */
export function isAlgerianMobile(value: string): boolean {
  return /^(?:0|\+213)[567]\d{8}$/.test(value.replace(separators, ""));
}

/** Stored form: +213XXXXXXXXX. */
export function normalizePhone(value: string): string {
  const digits = value.replace(separators, "");
  return digits.startsWith("+213") ? digits : `+213${digits.slice(1)}`;
}
