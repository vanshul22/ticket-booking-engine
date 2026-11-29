export class AppError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export const seatUnavailable = (message = 'One or more seats are no longer available') =>
  new AppError(409, 'seat_unavailable', message);

/** Postgres SQLSTATE codes that mean "someone else got there first". */
export const PG_LOCK_NOT_AVAILABLE = '55P03';
export const PG_DEADLOCK_DETECTED = '40P01';

export function pgCode(err: unknown): string | undefined {
  return typeof err === 'object' && err !== null && 'code' in err
    ? String((err as { code: unknown }).code)
    : undefined;
}
