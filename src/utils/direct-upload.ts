import { LIMITS } from '../config/limits';
import { Env } from '../types';
import { errorResponse } from './response';

export type DirectUploadStreamErrorCode = 'too_large' | 'size_mismatch';

export class DirectUploadStreamError extends Error {
  readonly code: DirectUploadStreamErrorCode;
  readonly status: 400 | 413;

  constructor(code: DirectUploadStreamErrorCode, status: 400 | 413, message: string) {
    super(message);
    this.name = 'DirectUploadStreamError';
    this.code = code;
    this.status = status;
  }
}

export interface DirectUploadPayload {
  body: ReadableStream;
  contentType: string;
  size: number;
  getStreamError?: () => DirectUploadStreamError | null;
}

interface ParseDirectUploadOptions {
  expectedSize?: number | null;
  expectedFileName?: string | null;
  maxFileSize: number;
  tooLargeMessage: string;
  missingBodyMessage?: string;
  contentLengthRequiredMessage?: string;
  sizeMismatchMessage?: string;
  fileNameMismatchMessage?: string;
}

interface ParseBoundedMultipartOptions {
  maxFileSize: number;
  tooLargeMessage: string;
  invalidFormDataMessage?: string;
}

const MULTIPART_FORMDATA_OVERHEAD_BYTES = 256 * 1024;

function toUint8Array(chunk: unknown): Uint8Array {
  if (chunk instanceof Uint8Array) return chunk;
  if (ArrayBuffer.isView(chunk)) {
    return new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength);
  }
  if (chunk instanceof ArrayBuffer) {
    return new Uint8Array(chunk);
  }
  throw new TypeError('Unexpected stream chunk type');
}

function createBoundedUploadStream(
  source: ReadableStream,
  options: {
    maxBytes: number;
    expectedBytes?: number | null;
    tooLargeMessage: string;
    sizeMismatchMessage: string;
  }
): {
  stream: ReadableStream<Uint8Array>;
  getStreamError: () => DirectUploadStreamError | null;
} {
  const { maxBytes, expectedBytes = null, tooLargeMessage, sizeMismatchMessage } = options;
  let totalBytes = 0;
  let streamError: DirectUploadStreamError | null = null;

  const fail = (
    controller: TransformStreamDefaultController<Uint8Array>,
    code: DirectUploadStreamErrorCode,
    status: 400 | 413,
    message: string
  ) => {
    const error = new DirectUploadStreamError(code, status, message);
    streamError = error;
    controller.error(error);
  };

  const transform = new TransformStream<unknown, Uint8Array>({
    transform(chunk, controller) {
      const bytes = toUint8Array(chunk);
      totalBytes += bytes.byteLength;
      if (totalBytes > maxBytes) {
        fail(controller, 'too_large', 413, tooLargeMessage);
        return;
      }
      if (expectedBytes !== null && totalBytes > expectedBytes) {
        fail(controller, 'size_mismatch', 400, sizeMismatchMessage);
        return;
      }
      controller.enqueue(bytes);
    },
    flush(controller) {
      if (expectedBytes !== null && totalBytes !== expectedBytes) {
        fail(controller, 'size_mismatch', 400, sizeMismatchMessage);
      }
    },
  });

  return {
    stream: source.pipeThrough(transform),
    getStreamError: () => streamError,
  };
}

export function buildDirectUploadUrl(request: Request, path: string, token: string): string {
  const version = '2023-11-03';
  const expiresAt = '2099-12-31T23:59:59Z';
  const origin = new URL(request.url).origin;
  return `${origin}${path}?sv=${encodeURIComponent(version)}&se=${encodeURIComponent(expiresAt)}&token=${encodeURIComponent(token)}`;
}

export function getSafeJwtSecret(env: Env): string | null {
  const secret = (env.JWT_SECRET || '').trim();
  if (!secret || secret.length < LIMITS.auth.jwtSecretMinLength) {
    return null;
  }
  return secret;
}

export function getMultipartRequestMaxBytes(maxFileSize: number): number {
  return maxFileSize + MULTIPART_FORMDATA_OVERHEAD_BYTES;
}

function parseContentLength(request: Request): number | null {
  const raw = request.headers.get('content-length');
  if (!raw) return null;
  const value = Number(raw);
  if (!Number.isFinite(value) || value < 0) return null;
  return Math.floor(value);
}

export async function parseBoundedMultipartFormData(
  request: Request,
  options: ParseBoundedMultipartOptions
): Promise<FormData | Response> {
  const {
    maxFileSize,
    tooLargeMessage,
    invalidFormDataMessage = 'Content-Type must be multipart/form-data',
  } = options;
  const maxRequestBytes = getMultipartRequestMaxBytes(maxFileSize);
  const declaredSize = parseContentLength(request);
  if (declaredSize !== null && declaredSize > maxRequestBytes) {
    return errorResponse(tooLargeMessage, 413);
  }

  if (!request.body) {
    return errorResponse(invalidFormDataMessage, 400);
  }

  const contentType = request.headers.get('content-type') || '';
  const { stream, getStreamError } = createBoundedUploadStream(request.body, {
    maxBytes: maxRequestBytes,
    tooLargeMessage,
    sizeMismatchMessage: invalidFormDataMessage,
  });

  try {
    const boundedResponse = new Response(stream, {
      headers: { 'Content-Type': contentType },
    });
    const formData = await boundedResponse.formData();
    const streamError = getStreamError();
    if (streamError) {
      return errorResponse(streamError.message, streamError.status);
    }
    return formData;
  } catch (error) {
    const streamError = getStreamError() ?? (error instanceof DirectUploadStreamError ? error : null);
    if (streamError) {
      return errorResponse(streamError.message, streamError.status);
    }
    return errorResponse(invalidFormDataMessage, 400);
  }
}

export async function parseDirectUploadPayload(
  request: Request,
  options: ParseDirectUploadOptions
): Promise<DirectUploadPayload | Response> {
  const {
    expectedSize = null,
    expectedFileName = null,
    maxFileSize,
    tooLargeMessage,
    missingBodyMessage = 'No file uploaded',
    contentLengthRequiredMessage = 'Content-Length is required for direct uploads',
    sizeMismatchMessage,
    fileNameMismatchMessage,
  } = options;
  const contentType = request.headers.get('content-type') || '';
  const resolvedSizeMismatchMessage = sizeMismatchMessage || 'File size does not match.';

  if (contentType.includes('multipart/form-data')) {
    const formData = await parseBoundedMultipartFormData(request, {
      maxFileSize,
      tooLargeMessage,
      invalidFormDataMessage: missingBodyMessage,
    });
    if (formData instanceof Response) {
      return formData;
    }
    const file = formData.get('data') as File | null;
    if (!file) {
      return errorResponse(missingBodyMessage, 400);
    }
    if (file.size > maxFileSize) {
      return errorResponse(tooLargeMessage, 413);
    }
    if (expectedFileName && file.name !== expectedFileName) {
      return errorResponse(fileNameMismatchMessage || 'File name does not match.', 400);
    }
    if (expectedSize !== null && expectedSize !== undefined && file.size !== expectedSize) {
      return errorResponse(resolvedSizeMismatchMessage, 400);
    }
    return {
      body: file.stream(),
      contentType: file.type || 'application/octet-stream',
      size: file.size,
    };
  }

  if (!request.body) {
    return errorResponse(missingBodyMessage, 400);
  }

  const declaredSize = parseContentLength(request);
  const uploadSize = declaredSize ?? (expectedSize && expectedSize > 0 ? expectedSize : null);
  if (uploadSize === null) {
    return errorResponse(contentLengthRequiredMessage, 400);
  }
  if (uploadSize > maxFileSize) {
    return errorResponse(tooLargeMessage, 413);
  }
  if (expectedSize !== null && expectedSize !== undefined && uploadSize !== expectedSize) {
    return errorResponse(resolvedSizeMismatchMessage, 400);
  }

  const { stream, getStreamError } = createBoundedUploadStream(request.body, {
    maxBytes: maxFileSize,
    expectedBytes: expectedSize !== null && expectedSize !== undefined ? expectedSize : declaredSize,
    tooLargeMessage,
    sizeMismatchMessage: resolvedSizeMismatchMessage,
  });

  return {
    body: stream,
    contentType: contentType || 'application/octet-stream',
    size: uploadSize,
    getStreamError,
  };
}
