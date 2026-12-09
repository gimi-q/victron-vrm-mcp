/**
 * Files a tool returns next to its data: a handler wraps its DTO with withAttachments(dto, files)
 * and the registry appends each file as an MCP embedded resource block
 * ({ type: "resource", resource: { uri, mimeType, blob } }) after the text block. Files never
 * enter structuredContent, are not run through the text sanitiser (they are bytes, not prose),
 * and count against VRM_MAX_OUTPUT_BYTES with their base64 size.
 *
 * The DTO describes each file (name, mimeType, sizeBytes, uri) so the model can refer to it; the
 * uri ties the description to the block.
 *
 * Runtime-agnostic: no Node imports (base64 uses btoa).
 */

export interface Attachment {
  /** Stable, credential-free identifier, e.g. vrm-report://219742/vrm-219742-kwh-2026-12-06-2026-12-07.xlsx. */
  readonly uri: string;
  readonly mimeType: string;
  readonly bytes: Uint8Array;
}

const BRAND: unique symbol = Symbol("vrm.withAttachments");

export interface WithAttachments<T> {
  readonly [BRAND]: true;
  readonly value: T;
  readonly attachments: readonly Attachment[];
}

/**
 * scheme://authority/path with only unreserved characters: no query, fragment, user info or
 * percent escapes, so nothing secret or ambiguous can ride along.
 */
export const ATTACHMENT_URI = /^[a-z][a-z0-9+.-]*:\/\/[A-Za-z0-9._~-]+(?:\/[A-Za-z0-9._~-]+)*$/;
const MIME_TYPE = /^[a-z]+\/[A-Za-z0-9.+-]+$/;

export class AttachmentError extends Error {
  override readonly name = "AttachmentError";
}

/** Wraps a handler's DTO with files. Throws AttachmentError on an invalid uri or MIME type. */
export function withAttachments<T>(value: T, attachments: readonly Attachment[]): WithAttachments<T> {
  for (const attachment of attachments) {
    if (!ATTACHMENT_URI.test(attachment.uri))
      throw new AttachmentError(`invalid attachment uri ${JSON.stringify(attachment.uri.slice(0, 80))}`);
    if (!MIME_TYPE.test(attachment.mimeType))
      throw new AttachmentError(`invalid attachment MIME type ${JSON.stringify(attachment.mimeType.slice(0, 80))}`);
  }
  return { [BRAND]: true, value, attachments };
}

/** Separates a handler result into the DTO and its files (none for a plain DTO). */
export function splitAttachments(result: unknown): {
  readonly value: unknown;
  readonly attachments: readonly Attachment[];
} {
  if (result !== null && typeof result === "object" && BRAND in result) {
    const wrapped = result as WithAttachments<unknown>;
    return { value: wrapped.value, attachments: wrapped.attachments };
  }
  return { value: result, attachments: [] };
}

/** Base64 without Node's Buffer, in chunks so large files do not overflow the argument list. */
export function toBase64(bytes: Uint8Array): string {
  const CHUNK = 0x8000;
  let binary = "";
  for (let offset = 0; offset < bytes.length; offset += CHUNK) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + CHUNK));
  }
  return btoa(binary);
}

/** Size of the base64 text for n bytes (what the client receives). */
export const base64Length = (bytes: number): number => 4 * Math.ceil(bytes / 3);

export interface ResourceBlock {
  readonly type: "resource";
  readonly resource: { readonly uri: string; readonly mimeType: string; readonly blob: string };
}

export function toResourceBlock(attachment: Attachment): ResourceBlock {
  return {
    type: "resource",
    resource: { uri: attachment.uri, mimeType: attachment.mimeType, blob: toBase64(attachment.bytes) }
  };
}
