import { OpenAPI } from '@/client';

export type AuthRequestMethod =
    | 'DELETE'
    | 'GET'
    | 'HEAD'
    | 'OPTIONS'
    | 'PATCH'
    | 'POST'
    | 'PUT';

export interface RequestWithAuthOptions {
    method?: AuthRequestMethod;
    body?: unknown;
    enforceOkResponse?: boolean;
}

export interface FetchWithAuthOptions extends Omit<RequestInit, 'method' | 'body'> {
    method?: string;
    body?: unknown;
    enforceOkResponse?: boolean;
}

const HTTP_METHODS: readonly AuthRequestMethod[] = [
    'DELETE',
    'GET',
    'HEAD',
    'OPTIONS',
    'PATCH',
    'POST',
    'PUT',
] as const;

const normalizeMethod = (method?: string): AuthRequestMethod => {
    const candidate = method?.toUpperCase();
    if (candidate && HTTP_METHODS.includes(candidate as AuthRequestMethod)) {
        return candidate as AuthRequestMethod;
    }
    return 'GET';
};

const getPayloadMessage = (payload: unknown): string | null => {
    if (!payload || typeof payload !== 'object') return null;
    const candidate = payload as {
        detail?: unknown;
        reason?: unknown;
        error?: unknown;
        message?: unknown;
    };
    if (typeof candidate.detail === 'string' && candidate.detail.trim()) return candidate.detail;
    if (typeof candidate.reason === 'string' && candidate.reason.trim()) {
        return candidate.reason.replace(/_/g, ' ');
    }
    if (typeof candidate.error === 'string' && candidate.error.trim()) return candidate.error;
    if (typeof candidate.message === 'string' && candidate.message.trim()) return candidate.message;
    return null;
};

const parseJsonOrNull = async (response: Response): Promise<unknown | null> => {
    try {
        return await response.json();
    } catch {
        return null;
    }
};

const isFormData = (value: unknown): value is FormData =>
    typeof FormData !== 'undefined' && value instanceof FormData;

const isBodyInitLike = (value: unknown): value is BodyInit =>
    typeof value === 'string' ||
    (typeof Blob !== 'undefined' && value instanceof Blob) ||
    (typeof ArrayBuffer !== 'undefined' && value instanceof ArrayBuffer) ||
    (typeof ArrayBuffer !== 'undefined' && ArrayBuffer.isView(value)) ||
    (typeof URLSearchParams !== 'undefined' && value instanceof URLSearchParams) ||
    (typeof ReadableStream !== 'undefined' && value instanceof ReadableStream) ||
    (typeof FormData !== 'undefined' && value instanceof FormData);

export const fetchWithAuth = async <T,>(
    path: string,
    options: FetchWithAuthOptions = {},
): Promise<T> => {
    const method = normalizeMethod(options.method);
    const token =
        typeof OpenAPI.TOKEN === 'function'
            ? await OpenAPI.TOKEN({ method, url: path })
            : OpenAPI.TOKEN;

    const headers = new Headers(options.headers ?? undefined);
    if (!headers.has('Accept')) {
        headers.set('Accept', 'application/json');
    }
    if (token && !headers.has('Authorization')) {
        headers.set('Authorization', `Bearer ${token}`);
    }

    let body = options.body;
    if (body !== undefined && body !== null && !isFormData(body) && !isBodyInitLike(body)) {
        if (!headers.has('Content-Type')) {
            headers.set('Content-Type', 'application/json');
        }
        body = JSON.stringify(body);
    } else if (body !== undefined && body !== null && typeof body === 'string' && !headers.has('Content-Type')) {
        headers.set('Content-Type', 'application/json');
    }

    const response = await fetch(`${OpenAPI.BASE}${path}`, {
        ...options,
        method,
        headers,
        body: body as BodyInit | null | undefined,
    });

    if (!response.ok) {
        const payloadMessage = getPayloadMessage(await parseJsonOrNull(response));
        throw new Error(payloadMessage || `Request failed with ${response.status}`);
    }

    if (response.status === 204) {
        return undefined as T;
    }

    const payload = await parseJsonOrNull(response);

    if (options.enforceOkResponse && payload && typeof payload === 'object' && 'ok' in payload) {
        const maybeResult = payload as { ok?: boolean };
        if (maybeResult.ok === false) {
            const reason = getPayloadMessage(payload) || 'request failed';
            throw new Error(reason);
        }
    }

    return payload as T;
};

export const requestWithAuth = async <T,>(
    path: string,
    options: RequestWithAuthOptions = {},
): Promise<T> => {
    return fetchWithAuth<T>(path, {
        ...options,
        enforceOkResponse: options.enforceOkResponse ?? true,
    });
};
