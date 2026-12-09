// ─── Show / Hide Alert Helpers ─────────────────────────────────────────────
function showError(msgId, text) {
    const el = document.getElementById(msgId);
    if (!el) return;
    el.textContent = text;
    el.classList.remove('hidden');
}

function hideMessage(msgId) {
    const el = document.getElementById(msgId);
    if (el) el.classList.add('hidden');
}

function showSuccess(msgId, text) {
    const el = document.getElementById(msgId);
    if (!el) return;
    el.textContent = text;
    el.classList.remove('hidden');
}

// ─── UI Helpers ────────────────────────────────────────────────────────────
function togglePasswordVisibility(inputId, iconId) {
    const input = document.getElementById(inputId);
    const icon = document.getElementById(iconId);
    if (!input || !icon) return;
    if (input.type === 'password') {
        input.type = 'text';
        icon.setAttribute('data-lucide', 'eye-off');
    } else {
        input.type = 'password';
        icon.setAttribute('data-lucide', 'eye');
    }
    lucide.createIcons();
}

function setButtonLoading(btnId, isLoading, defaultText = '') {
    const btn = document.getElementById(btnId);
    if (!btn) return;
    if (isLoading) {
        btn.disabled = true;
        btn.classList.add('opacity-75', 'cursor-not-allowed');
        btn.innerHTML = `<i data-lucide="loader-2" class="w-4 h-4 animate-spin inline-block mr-2"></i> Processing...`;
        lucide.createIcons();
    } else {
        btn.disabled = false;
        btn.classList.remove('opacity-75', 'cursor-not-allowed');
        btn.innerHTML = defaultText;
    }
}

// ─── REGISTER ──────────────────────────────────────────────────────────────
async function handleRegister() {
    const email     = document.getElementById('registerEmail').value.trim().toLowerCase();
    const pass      = document.getElementById('registerPassword').value;
    const confirm   = document.getElementById('registerConfirmPassword').value;
    const role      = document.getElementById('registerRole').value;
    const errorEl   = 'registerError';
    const successEl = 'registerSuccess';
    const btnId     = 'registerBtn';

    hideMessage(errorEl);
    hideMessage(successEl);

    const setError = (msg) => {
        setButtonLoading(btnId, false, 'Register');
        return showError(errorEl, msg);
    };

    if (!email || !pass || !confirm || !role) {
        return setError('All fields are required.');
    }
    if (role === 'student') {
        if (!email.endsWith('@adab.umpsa.edu.my')) {
            return setError('Student registration requires an @adab.umpsa.edu.my email address.');
        }
    } else if (role === 'staff') {
        if (!email.endsWith('@umpsa.edu.my') || email.endsWith('@adab.umpsa.edu.my')) {
            return setError('Staff registration requires an @umpsa.edu.my email address.');
        }
    } else {
        return setError('Invalid role selected.');
    }
    if (pass.length < 8) {
        return setError('Password must be at least 8 characters.');
    }
    if (pass !== confirm) {
        return setError('Passwords do not match.');
    }

    const turnstileToken = document.querySelector('[name="cf-turnstile-response"]')?.value;
    if (!turnstileToken) {
        return setError('Please complete the security check.');
    }

    setButtonLoading(btnId, true);

    try {
        const data = await api.post('/api/auth/register', {
            email,
            password: pass,
            role,
            turnstileToken,
        }, { auth: false });

        showSuccess(successEl, data.message || 'Account created! Please check your email to verify your account.');
        setButtonLoading(btnId, false, 'Done');
    } catch (err) {
        if (window.turnstile) window.turnstile.reset();
        setError(err.message || 'Registration failed. Please try again.');
    }
}

// ─── LOGIN ─────────────────────────────────────────────────────────────────
async function handleLogin() {
    const email   = document.getElementById('loginEmail').value.trim().toLowerCase();
    const pass    = document.getElementById('loginPassword').value;
    const role    = document.getElementById('roleSelect').value;
    const errorEl = 'loginError';
    const btnId   = 'loginBtn';

    const isPWA = window.matchMedia('(display-mode: standalone)').matches || window.navigator.standalone === true;
    const rememberMe = document.getElementById('rememberMe')?.checked || false;

    hideMessage(errorEl);

    const setError = (msg) => {
        setButtonLoading(btnId, false, 'Login');
        return showError(errorEl, msg);
    };

    if (!email || !pass || !role) {
        return setError('All fields are required.');
    }

    const turnstileToken = document.querySelector('[name="cf-turnstile-response"]')?.value;
    if (!turnstileToken) {
        return setError('Please complete the security check.');
    }

    setButtonLoading(btnId, true);

    try {
        const data = await api.post('/api/auth/login', {
            email,
            password: pass,
            role,
            turnstileToken,
            rememberMe: rememberMe || isPWA,
        }, { auth: false });

        setAuthSession(data.token, data.account, rememberMe || isPWA);
        setButtonLoading(btnId, false, 'Redirecting...');

        if (data.account.accountType === 'admin') {
            window.location.href = '../AdminDashboard/AdminDashboard.html';
            return;
        }

        const urlParams = new URLSearchParams(window.location.search);
        const redirectFacility = urlParams.get('redirect_facility');
        if (redirectFacility) {
            window.location.href = `../UserDashboard/UserDashboard.html?open_booking=${encodeURIComponent(redirectFacility)}`;
        } else {
            window.location.href = '../UserDashboard/UserDashboard.html';
        }
    } catch (err) {
        if (window.turnstile) window.turnstile.reset();
        setError(err.message || 'Login failed. Please try again.');
    }
}

// ─── FORGOT PASSWORD (send email link) ───────────────────────────────────────
async function handleForgotPassword() {
    const email     = document.getElementById('forgotEmail').value.trim().toLowerCase();
    const errorEl   = 'forgotError';
    const successEl = 'forgotSuccess';
    const btnId     = 'forgotBtn';

    hideMessage(errorEl);
    hideMessage(successEl);

    const setError = (msg) => {
        setButtonLoading(btnId, false, 'Send Reset Link');
        return showError(errorEl, msg);
    };

    if (!email) return setError('Please enter your email address.');

    const turnstileToken = document.querySelector('[name="cf-turnstile-response"]')?.value;
    if (!turnstileToken) {
        return setError('Please complete the security check.');
    }

    setButtonLoading(btnId, true);

    try {
        const data = await api.post('/api/auth/forgot-password', {
            email,
            turnstileToken,
        }, { auth: false });

        if (window.turnstile) window.turnstile.reset();
        setButtonLoading(btnId, false, 'Send Reset Link');
        showSuccess(successEl, data.message || 'If an account exists for that email, a password reset link has been sent.');
    } catch (err) {
        if (window.turnstile) window.turnstile.reset();
        setError(err.message || 'Failed to send reset link. Please try again.');
    }
}

// ─── RESET PASSWORD ────────────────────────────────────────────────────────
async function handleResetPassword() {
    const newPass     = document.getElementById('newPassword').value;
    const confirmPass = document.getElementById('confirmNewPassword').value;
    const errorEl     = 'resetError';
    const successEl   = 'resetSuccess';
    const btnId       = 'resetBtn';

    const urlParams = new URLSearchParams(window.location.search);
    const email = urlParams.get('email');
    const token = urlParams.get('token');
    const type  = urlParams.get('type'); // 'User' or 'Admin'

    hideMessage(errorEl);
    hideMessage(successEl);

    const setError = (msg) => {
        setButtonLoading(btnId, false, 'Reset Password');
        return showError(errorEl, msg);
    };

    if (!email || !token || !type) {
        return setError('Invalid or broken reset link. Please request a new one.');
    }
    if (type !== 'User' && type !== 'Admin') {
        return setError('Invalid account type.');
    }
    if (!newPass || !confirmPass) {
        return setError('All fields are required.');
    }
    if (newPass.length < 8) {
        return setError('Password must be at least 8 characters.');
    }
    if (newPass !== confirmPass) {
        return setError('Passwords do not match.');
    }

    setButtonLoading(btnId, true);

    try {
        await api.post('/api/auth/reset-password', {
            email,
            token,
            type,
            newPassword: newPass,
        }, { auth: false });

        showSuccess(successEl, 'Password reset successfully!');
        setButtonLoading(btnId, false, 'Redirecting...');
        setTimeout(() => { window.location.href = '../LogInPage/LogInPage.html'; }, 2000);
    } catch (err) {
        setError(err.message || 'Failed to reset password. Please try again.');
    }
}

// ─── VERIFY EMAIL ────────────────────────────────────────────────────────
async function handleVerifyEmail() {
    const errorEl   = 'verifyError';
    const successEl = 'verifySuccess';
    const btnId     = 'verifyBtn';

    const urlParams = new URLSearchParams(window.location.search);
    const email = urlParams.get('email');
    const token = urlParams.get('token');

    hideMessage(errorEl);
    hideMessage(successEl);

    const setError = (msg) => {
        setButtonLoading(btnId, false, 'Verify Email');
        return showError(errorEl, msg);
    };

    if (!email || !token) {
        return setError('Invalid or broken verification link. Please request a new one.');
    }

    setButtonLoading(btnId, true);

    try {
        const data = await api.post('/api/auth/verify-email', { email, token }, { auth: false });
        if (data.alreadyVerified) {
            showSuccess(successEl, 'Email already verified! Redirecting to login...');
        } else {
            showSuccess(successEl, 'Email verified successfully! You can now log in.');
        }
        setButtonLoading(btnId, false, 'Redirecting...');
        setTimeout(() => { window.location.href = '../LogInPage/LogInPage.html'; }, 2000);
    } catch (err) {
        setError(err.message || 'Failed to verify email. Please try again.');
    }
}
