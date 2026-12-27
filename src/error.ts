/**
 * An answer of the installation that says no, or a stream that broke.
 * `code` is a code of the specification, or '' when the answer has none. A `status` of 0 means that no whole
 * answer came; `details.reason` then says why.
 */
export class OdinError extends Error {
  override readonly name = 'OdinError';
  readonly code: string;
  readonly status: number;
  readonly requestId: string;
  readonly details: Record<string, unknown>;

  constructor(fields: { code: string; status: number; message: string; requestId: string; details: Record<string, unknown> }) {
    super(fields.message);
    this.code = fields.code;
    this.status = fields.status;
    this.requestId = fields.requestId;
    this.details = fields.details;
  }
}
