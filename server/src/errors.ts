/**
 * Errors that are not about the data folder (those are `StoreError`s from the
 * platform code). Routes let them propagate; `app.ts` maps them to a status.
 */

/** The request itself is wrong: an illegal move, a bad FEN, a missing field. */
export class BadRequest extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'BadRequest';
  }
}

/** No engine could do the work: none installed, or the binary failed. */
export class EngineUnavailable extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'EngineUnavailable';
  }
}

/** The server is already doing as much of this as it allows at once. */
export class TooBusy extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'TooBusy';
  }
}
