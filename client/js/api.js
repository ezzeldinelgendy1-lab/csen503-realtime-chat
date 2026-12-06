/**
 * client/js/api.js — Calls to the REST API (accounts, users, groups).
 * Owner: Person 3 (client)
 *
 * These are ordinary HTTP requests and are used with BOTH chat protocols.
 * Chat messages themselves go through the selected transport
 * (transport-ws.js = Protocol A, transport-http.js = Protocol B).
 */

export class ApiError extends Error {
  constructor(message, status) {
    super(message);
    this.status = status;
  }
}

async function request(path, { method = 'GET', body, token, timeoutMs = 8000 } = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const headers = {};
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    if (token) headers.Authorization = `Bearer ${token}`;
    const res = await fetch(path, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: controller.signal,
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new ApiError(data.error || `Request failed (${res.status})`, res.status);
    return data;
  } catch (err) {
    if (err instanceof ApiError) throw err;
    throw new ApiError('Cannot reach the server', 0);
  } finally {
    clearTimeout(timer);
  }
}

export const api = {
  register: (username, password) => request('/api/register', { method: 'POST', body: { username, password } }),
  login: (username, password) => request('/api/login', { method: 'POST', body: { username, password } }),
  me: (token) => request('/api/me', { token }),
  users: (token) => request('/api/users', { token }),
  groups: (token) => request('/api/groups', { token }),
  createGroup: (token, name, members) => request('/api/groups', { method: 'POST', token, body: { name, members } }),
};
