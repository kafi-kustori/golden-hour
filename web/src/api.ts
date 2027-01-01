import type {
  AdminBank,
  Bank,
  CaseDetail,
  CaseSummary,
  Correction,
  Failures,
  Freeze,
  LibraryDocument,
  Live,
  Notice,
  Officer,
  Overview,
  Run,
  User,
  UserStatus,
  Verdict,
} from './types.ts';

export class ApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
    this.name = 'ApiError';
  }
}

async function request<T>(method: string, path: string, body?: unknown): Promise<T> {
  const headers: Record<string, string> = { Accept: 'application/json' };
  if (body !== undefined) headers['Content-Type'] = 'application/json';

  let response: Response;
  try {
    response = await fetch(path, {
      method,
      credentials: 'same-origin',
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  } catch {
    throw new ApiError('Could not reach the server. Check your connection and try again.', 0);
  }

  const text = await response.text();
  let payload: unknown = null;
  if (text) {
    try {
      payload = JSON.parse(text);
    } catch {
      payload = null;
    }
  }

  if (!response.ok) {
    const message =
      payload && typeof payload === 'object' && typeof (payload as { error?: unknown }).error === 'string'
        ? (payload as { error: string }).error
        : `Request failed (${response.status}).`;
    throw new ApiError(message, response.status);
  }
  return payload as T;
}

export const api = {
  me: () => request<{ user: User }>('GET', '/api/me'),
  signin: (email: string, password: string) => request<{ user: User }>('POST', '/api/auth/signin', { email, password }),
  signup: (input: { name: string; email: string; password: string; bank: string }) =>
    request<{ user: User }>('POST', '/api/auth/signup', input),
  signout: () => request<{ ok: boolean }>('POST', '/api/auth/signout'),
  banks: () => request<Bank[]>('GET', '/api/banks'),

  runs: () => request<Run[]>('GET', '/api/runs'),
  cases: (query: string) => request<CaseSummary[]>('GET', `/api/cases${query ? `?${query}` : ''}`),
  caseDetail: (id: string) => request<CaseDetail>('GET', `/api/cases/${encodeURIComponent(id)}`),
  addCorrection: (caseId: string, input: { account_id: string; should_be: Verdict; reason: string }) =>
    request<Correction>('POST', `/api/cases/${encodeURIComponent(caseId)}/corrections`, input),
  removeCorrection: (id: string) => request<{ ok: boolean }>('DELETE', `/api/corrections/${encodeURIComponent(id)}`),
  freezes: (query: string) => request<Freeze[]>('GET', `/api/freezes${query ? `?${query}` : ''}`),

  notices: () => request<Notice[]>('GET', '/api/notices'),
  createNotice: (input: { title: string; body: string }) => request<Notice>('POST', '/api/notices', input),
  updateNotice: (id: string, input: { title: string; body: string }) =>
    request<Notice>('PUT', `/api/notices/${encodeURIComponent(id)}`, input),
  deleteNotice: (id: string) => request<{ ok: boolean }>('DELETE', `/api/notices/${encodeURIComponent(id)}`),

  documents: () => request<LibraryDocument[]>('GET', '/api/documents'),

  adminOverview: () => request<Overview>('GET', '/api/admin/overview'),
  adminOfficers: () => request<Officer[]>('GET', '/api/admin/officers'),
  setOfficerStatus: (id: string, status: Extract<UserStatus, 'APPROVED' | 'SUSPENDED'>) =>
    request<Officer>('POST', `/api/admin/officers/${encodeURIComponent(id)}/status`, { status }),
  adminBanks: () => request<AdminBank[]>('GET', '/api/admin/banks'),
  setBankStatus: (id: string, status: AdminBank['status']) =>
    request<{ id: string; name: string; status: AdminBank['status'] }>(
      'POST',
      `/api/admin/banks/${encodeURIComponent(id)}/status`,
      { status },
    ),
  adminFailures: () => request<Failures>('GET', '/api/admin/failures'),
  adminLive: () => request<Live>('GET', '/api/admin/live'),
};
