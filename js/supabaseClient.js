// Hardened Neon Serverless API Client
// API_BASE_URL is injected at deploy time by GitHub Actions; falls back to live Neon Function for local dev.
const RAW_API_BASE_URL = 'https://br-green-darkness-bi6c5uy4-api.compute.c-5.ap-southeast-1.aws.neon.tech';
const API_BASE_URL = (
    RAW_API_BASE_URL.startsWith('http')
        ? RAW_API_BASE_URL
        : 'https://br-green-darkness-bi6c5uy4-api.compute.c-5.ap-southeast-1.aws.neon.tech'
).replace(/\/+$/, '');

function escapeHtml(str) {
    return String(str ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

function getAuthToken() {
    return sessionStorage.getItem('auth_token') || localStorage.getItem('auth_token') || null;
}

function getStoredSession() {
    const token = getAuthToken();
    const adminId = sessionStorage.getItem('admin_id') || localStorage.getItem('admin_id');
    const userId = sessionStorage.getItem('user_id') || localStorage.getItem('user_id');

    if (token && adminId) {
        return {
            token,
            accountType: 'admin',
            id: adminId,
            email: sessionStorage.getItem('admin_email') || localStorage.getItem('admin_email') || '',
            role: sessionStorage.getItem('admin_role') || localStorage.getItem('admin_role') || 'superadmin',
        };
    }

    if (token && userId) {
        return {
            token,
            accountType: 'user',
            id: userId,
            email: sessionStorage.getItem('user_email') || localStorage.getItem('user_email') || '',
            role: sessionStorage.getItem('user_role') || localStorage.getItem('user_role') || 'student',
        };
    }

    return null;
}

function setAuthSession(token, account, persistent) {
    clearAuthSession();
    const store = persistent ? localStorage : sessionStorage;
    store.setItem('auth_token', token);
    if (account.accountType === 'admin') {
        store.setItem('admin_id', String(account.id));
        store.setItem('admin_email', account.email);
        store.setItem('admin_role', account.role);
    } else {
        store.setItem('user_id', String(account.id));
        store.setItem('user_email', account.email);
        store.setItem('user_role', account.role);
    }
}

function clearAuthSession() {
    ['auth_token', 'user_id', 'user_email', 'user_role', 'admin_id', 'admin_email', 'admin_role'].forEach((k) => {
        localStorage.removeItem(k);
        sessionStorage.removeItem(k);
    });
    sessionStorage.removeItem('guest_mode');
}

const api = {
    async request(method, path, body = undefined, options = {}) {
        const headers = {};
        if (body !== undefined) {
            headers['Content-Type'] = 'application/json';
        }
        const token = getAuthToken();
        if (token && options.auth !== false) {
            headers['Authorization'] = `Bearer ${token}`;
        }

        const res = await fetch(`${API_BASE_URL}${path}`, {
            method,
            headers,
            body: body !== undefined ? JSON.stringify(body) : undefined,
        });

        const payload = await res.json().catch(() => ({}));
        if (!res.ok) {
            if (res.status === 401 && token && options.auth !== false && options.redirectOn401) {
                clearAuthSession();
                window.location.href = '../LogInPage/LogInPage.html';
            }
            const err = new Error(payload.error || `Request failed (${res.status})`);
            err.status = res.status;
            err.payload = payload;
            throw err;
        }
        return payload;
    },

    get(path, options) {
        return this.request('GET', path, undefined, options);
    },

    post(path, body, options) {
        return this.request('POST', path, body, options);
    },

    put(path, body, options) {
        return this.request('PUT', path, body, options);
    },

    del(path, options) {
        return this.request('DELETE', path, undefined, options);
    },

    async uploadImage(bucket, filePath, file) {
        const token = getAuthToken();
        if (!token) throw new Error('Authentication required for uploads.');
        const url = `${API_BASE_URL}/api/storage/upload?bucket=${encodeURIComponent(bucket)}&path=${encodeURIComponent(filePath)}`;
        const res = await fetch(url, {
            method: 'POST',
            headers: {
                'Authorization': `Bearer ${token}`,
                'Content-Type': (file && file.type) || 'application/octet-stream',
            },
            body: file,
        });
        const payload = await res.json().catch(() => ({}));
        if (!res.ok) {
            throw new Error(payload.error || `Upload failed (${res.status})`);
        }
        return payload;
    },
};

window.API_BASE_URL = API_BASE_URL;
window.escapeHtml = escapeHtml;
window.getAuthToken = getAuthToken;
window.getStoredSession = getStoredSession;
window.setAuthSession = setAuthSession;
window.clearAuthSession = clearAuthSession;
window.api = api;
