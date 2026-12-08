import { AwsClient } from 'aws4fetch';
import webpush from 'web-push';

const ALLOWED_BUCKETS = new Set(['facility-images', 'announcement-images', 'reports']);
const ALLOWED_IMAGE_TYPES = new Set(['image/jpeg', 'image/png', 'image/webp', 'image/gif']);
const ALLOWED_IMAGE_EXTS = /\.(jpe?g|png|webp|gif)$/i;
const MAX_UPLOAD_BYTES = 5 * 1024 * 1024; // 5 MB

const ALLOWED_ORIGINS = new Set([
  'https://shrlnrm.github.io',
  'http://localhost:5500',
  'http://127.0.0.1:5500',
  'http://localhost:3000',
  'http://127.0.0.1:3000',
]);

const ALLOWED_LINK_PREFIXES = [
  'https://shrlnrm.github.io/umpsa-pekan-sport-facility-booking-system/',
  'http://localhost:',
  'http://127.0.0.1:',
];

function getCorsHeaders(request) {
  const origin = request.headers.get('origin');
  const allowOrigin = origin && ALLOWED_ORIGINS.has(origin) ? origin : 'https://shrlnrm.github.io';
  return {
    'Access-Control-Allow-Origin': allowOrigin,
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization, x-client-info, apikey',
    Vary: 'Origin',
  };
}

function isOriginAllowed(request) {
  const origin = request.headers.get('origin');
  // Allow non-browser / same-origin requests without Origin header; block untrusted browser origins
  if (!origin) return true;
  return ALLOWED_ORIGINS.has(origin);
}

function jsonResponse(request, body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...getCorsHeaders(request), 'Content-Type': 'application/json' },
  });
}

function escapeHtml(str) {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function isValidEmail(email) {
  return typeof email === 'string' && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) && email.length <= 254;
}

function isAllowedAppLink(link) {
  if (typeof link !== 'string' || link.length > 1000) return false;
  return ALLOWED_LINK_PREFIXES.some((prefix) => link.startsWith(prefix));
}

async function getNeonAnonToken(neonDataApiUrl) {
  const authUrl = (
    process.env.NEON_AUTH_URL ||
    neonDataApiUrl.replace('.apirest.', '.neonauth.').replace(/\/rest\/v1\/?$/, '/auth')
  ).replace(/\/+$/, '');

  const res = await fetch(`${authUrl}/token/anonymous`);
  if (!res.ok) throw new Error(`Failed to obtain Neon auth token (${res.status})`);
  const data = await res.json();
  return data.token;
}

async function handleAiAssistant(request) {
  try {
    const { systemPrompt, userMessage } = await request.json();
    const safeUserMsg = String(userMessage || '').slice(0, 2000);
    const safeSystemPrompt = String(systemPrompt || '').slice(0, 8000);

    if (!safeUserMsg.trim()) {
      return jsonResponse(request, { success: false, error: 'Message is required.' }, 400);
    }

    // Option 1: Google Gemini API (Free tier — gemini-2.5-flash)
    if (process.env.GEMINI_API_KEY) {
      const geminiUrl = `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent?key=${encodeURIComponent(process.env.GEMINI_API_KEY)}`;
      const response = await fetch(geminiUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          systemInstruction: { parts: [{ text: safeSystemPrompt }] },
          contents: [{ role: 'user', parts: [{ text: safeUserMsg }] }],
          generationConfig: { maxOutputTokens: 600 },
        }),
      });

      const data = await response.json();
      if (!response.ok) {
        throw new Error(data.error?.message || 'Gemini API Error');
      }

      const reply = data.candidates?.[0]?.content?.parts?.[0]?.text || 'No response generated.';
      return jsonResponse(request, { success: true, reply }, 200);
    }

    // Option 2: Groq API (Free tier — openai/gpt-oss-120b with qwen/qwen3.8-27b fallback)
    if (process.env.GROQ_API_KEY) {
      const models = ['openai/gpt-oss-120b', 'qwen/qwen3.8-27b'];
      let lastError = 'Groq API Error';

      for (const model of models) {
        const response = await fetch('https://api.groq.com/openai/v1/chat/completions', {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${process.env.GROQ_API_KEY}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            model,
            max_tokens: 600,
            messages: [
              { role: 'system', content: safeSystemPrompt },
              { role: 'user', content: safeUserMsg },
            ],
          }),
        });

        const data = await response.json();
        if (response.ok && data.choices?.[0]?.message?.content) {
          return jsonResponse(request, { success: true, reply: data.choices[0].message.content }, 200);
        }
        lastError = data.error?.message || lastError;
      }

      throw new Error(lastError);
    }

    throw new Error('Missing GEMINI_API_KEY or GROQ_API_KEY in Neon Function environment variables.');
  } catch (error) {
    console.error('ai-assistant error:', error);
    return jsonResponse(request, { success: false, error: 'AI assistant request failed.' }, 400);
  }
}

async function handleVerifyTurnstile(request) {
  try {
    const { token } = await request.json();
    if (!token || typeof token !== 'string') {
      return jsonResponse(request, { error: 'Token missing' }, 400);
    }

    const secretKey = process.env.TURNSTILE_SECRET_KEY;
    if (!secretKey) {
      console.error('Missing TURNSTILE_SECRET_KEY in environment');
      return jsonResponse(request, { error: 'Server configuration error' }, 500);
    }

    const formData = new URLSearchParams();
    formData.append('secret', secretKey);
    formData.append('response', token);

    const clientIp = request.headers.get('x-forwarded-for');
    if (clientIp) {
      formData.append('remoteip', clientIp.split(',')[0].trim());
    }

    const verificationResponse = await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify', {
      method: 'POST',
      body: formData,
    });

    const verificationData = await verificationResponse.json();
    if (verificationData.success) {
      return jsonResponse(request, { success: true }, 200);
    }

    console.error('Turnstile verification failed:', verificationData);
    return jsonResponse(request, { success: false, errors: verificationData['error-codes'] }, 400);
  } catch (error) {
    console.error('Error verifying token:', error);
    return jsonResponse(request, { error: 'Internal Server Error' }, 500);
  }
}

async function sendBrevoEmail(request, { toEmail, subject, htmlContent }) {
  const brevoKey = process.env.BREVO_API_KEY;
  if (!brevoKey) {
    return jsonResponse(request, { success: false, error: 'Email service not configured' }, 200);
  }

  const res = await fetch('https://api.brevo.com/v3/smtp/email', {
    method: 'POST',
    headers: {
      Accept: 'application/json',
      'Content-Type': 'application/json',
      'api-key': brevoKey,
    },
    body: JSON.stringify({
      sender: { name: 'UMPSA Sports', email: 'umpsasportsbooking@gmail.com' },
      to: [{ email: toEmail }],
      subject,
      htmlContent,
    }),
  });

  const data = await res.json();
  if (!res.ok) {
    return jsonResponse(request, { success: false, error: 'Brevo API Error', details: data }, 200);
  }
  return jsonResponse(request, { success: true, message: 'Email sent successfully', data }, 200);
}

async function handleSendVerificationEmail(request) {
  try {
    const { email, verifyLink } = await request.json();
    if (!isValidEmail(email) || !isAllowedAppLink(verifyLink)) {
      return jsonResponse(request, { success: false, error: 'Invalid email or verification link' }, 400);
    }

    const safeLink = escapeHtml(verifyLink);
    return await sendBrevoEmail(request, {
      toEmail: email,
      subject: 'Verify Your Email - UMPSA Sports Booking',
      htmlContent: `
        <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto; padding: 20px;">
          <h2 style="color: #009ca6;">Email Verification</h2>
          <p>Hello,</p>
          <p>Thank you for registering for the UMPSA Sport Facility Booking System.</p>
          <p>Please click the button below to verify your email address and activate your account.</p>
          <a href="${safeLink}" style="display: inline-block; background-color: #009ca6; color: white; padding: 12px 24px; text-decoration: none; border-radius: 4px; font-weight: bold; margin: 20px 0;">Verify My Email</a>
          <p>If you didn't register for this account, you can safely ignore this email.</p>
          <hr style="border: none; border-top: 1px solid #eaeaea; margin-top: 30px;">
          <p style="font-size: 12px; color: #666;">UMPSA Pekan</p>
        </div>
      `,
    });
  } catch (error) {
    return jsonResponse(request, { success: false, error: 'Failed to send verification email' }, 200);
  }
}

async function handleSendResetEmail(request) {
  try {
    const { email, resetLink } = await request.json();
    if (!isValidEmail(email) || !isAllowedAppLink(resetLink)) {
      return jsonResponse(request, { success: false, error: 'Invalid email or reset link' }, 400);
    }

    const safeLink = escapeHtml(resetLink);
    return await sendBrevoEmail(request, {
      toEmail: email,
      subject: 'Reset Your Password - UMPSA Sports Booking',
      htmlContent: `
        <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto; padding: 20px;">
          <h2 style="color: #009ca6;">Password Reset Request</h2>
          <p>Hello,</p>
          <p>You recently requested to reset your password for your UMPSA Sport Facility Booking System account.</p>
          <p>Click the button below to set a new password. This link is valid for 15 minutes.</p>
          <a href="${safeLink}" style="display: inline-block; background-color: #009ca6; color: white; padding: 12px 24px; text-decoration: none; border-radius: 4px; font-weight: bold; margin: 20px 0;">Reset My Password</a>
          <p>If you didn't request this, you can safely ignore this email.</p>
          <hr style="border: none; border-top: 1px solid #eaeaea; margin-top: 30px;">
          <p style="font-size: 12px; color: #666;">UMPSA Pekan</p>
        </div>
      `,
    });
  } catch (error) {
    return jsonResponse(request, { success: false, error: 'Failed to send reset email' }, 200);
  }
}

async function handleSendPushNotification(request) {
  try {
    const neonUrl = (process.env.NEON_DATA_API_URL || '').replace(/\/+$/, '');
    if (!neonUrl) throw new Error('Missing NEON_DATA_API_URL environment variable.');

    const vapidPublicKey = process.env.VAPID_PUBLIC_KEY;
    const vapidPrivateKey = process.env.VAPID_PRIVATE_KEY;
    if (!vapidPublicKey || !vapidPrivateKey) {
      throw new Error('Missing VAPID_PUBLIC_KEY or VAPID_PRIVATE_KEY environment variables.');
    }

    webpush.setVapidDetails(
      'mailto:umpsasportsbooking@gmail.com',
      vapidPublicKey,
      vapidPrivateKey
    );

    const { target, target_user_id, target_admin_id, payload } = await request.json();

    let filter = '';
    if (target === 'user') {
      if (!target_user_id) throw new Error("target_user_id is required for target 'user'");
      filter = `&user_id=eq.${encodeURIComponent(target_user_id)}`;
    } else if (target === 'all_users') {
      filter = '&user_id=not.is.null';
    } else if (target === 'all_admins') {
      filter = '&admin_id=not.is.null';
    } else if (target === 'admin') {
      if (!target_admin_id) throw new Error("target_admin_id is required for target 'admin'");
      filter = `&admin_id=eq.${encodeURIComponent(target_admin_id)}`;
    } else {
      throw new Error('Invalid target specified.');
    }

    const token = await getNeonAnonToken(neonUrl);
    const authHeaders = {
      Accept: 'application/json',
      Authorization: `Bearer ${token}`,
    };

    const subRes = await fetch(`${neonUrl}/PushSubscriptions?select=*${filter}`, {
      headers: authHeaders,
    });
    if (!subRes.ok) {
      throw new Error(`Failed to fetch subscriptions: ${await subRes.text()}`);
    }

    const subscriptions = await subRes.json();
    if (!subscriptions || subscriptions.length === 0) {
      return jsonResponse(request, { success: true, message: 'No subscriptions found' }, 200);
    }

    await Promise.all(
      subscriptions.map((sub) =>
        webpush.sendNotification(sub.subscription, JSON.stringify(payload)).catch(async (err) => {
          console.error('Error sending push to', sub.id, err);
          if (err.statusCode === 410 || err.statusCode === 404) {
            await fetch(`${neonUrl}/PushSubscriptions?id=eq.${encodeURIComponent(sub.id)}`, {
              method: 'DELETE',
              headers: authHeaders,
            }).catch(() => {});
          }
        })
      )
    );

    return jsonResponse(request, { success: true, sentCount: subscriptions.length }, 200);
  } catch (error) {
    console.error('send-push-notification error:', error);
    return jsonResponse(request, { error: 'Failed to send push notification' }, 400);
  }
}

async function handleStorageUpload(request, url) {
  try {
    const bucket = (url.searchParams.get('bucket') || '').trim();
    const filePath = (url.searchParams.get('path') || '').replace(/^\/+/, '').trim();

    if (!ALLOWED_BUCKETS.has(bucket)) {
      return jsonResponse(request, { error: 'Invalid storage bucket' }, 400);
    }
    if (!filePath || filePath.includes('..') || filePath.length > 255 || !ALLOWED_IMAGE_EXTS.test(filePath)) {
      return jsonResponse(request, { error: 'Invalid image file path (only jpg, png, webp, gif allowed)' }, 400);
    }

    const rawContentType = (request.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
    if (!ALLOWED_IMAGE_TYPES.has(rawContentType)) {
      return jsonResponse(request, { error: 'Invalid content type (only JPEG, PNG, WebP, GIF images allowed)' }, 400);
    }

    const s3Endpoint = (process.env.AWS_ENDPOINT_URL_S3 || '').replace(/\/+$/, '');
    const accessKeyId = process.env.AWS_ACCESS_KEY_ID;
    const secretAccessKey = process.env.AWS_SECRET_ACCESS_KEY;
    const region = process.env.AWS_REGION || 'ap-southeast-1';

    if (!s3Endpoint || !accessKeyId || !secretAccessKey) {
      return jsonResponse(request, { error: 'Missing Neon Object Storage credentials' }, 500);
    }

    const bodyBytes = await request.arrayBuffer();
    if (!bodyBytes || bodyBytes.byteLength === 0) {
      return jsonResponse(request, { error: 'Empty file upload' }, 400);
    }
    if (bodyBytes.byteLength > MAX_UPLOAD_BYTES) {
      return jsonResponse(request, { error: 'File exceeds 5 MB size limit' }, 413);
    }

    const aws = new AwsClient({ accessKeyId, secretAccessKey, region, service: 's3' });
    const objectUrl = `${s3Endpoint}/${bucket}/${filePath.split('/').map(encodeURIComponent).join('/')}`;

    const putRes = await aws.fetch(objectUrl, {
      method: 'PUT',
      headers: { 'Content-Type': rawContentType },
      body: bodyBytes,
    });

    if (!putRes.ok) {
      const errText = await putRes.text();
      console.error('Neon S3 PUT failed:', putRes.status, errText);
      return jsonResponse(request, { error: 'Storage upload failed' }, 500);
    }

    return jsonResponse(request, {
      path: `${bucket}/${filePath}`,
      publicUrl: objectUrl,
    }, 200);
  } catch (error) {
    console.error('Storage upload error:', error);
    return jsonResponse(request, { error: 'Upload failed' }, 500);
  }
}

export default {
  async fetch(request) {
    if (request.method === 'OPTIONS') {
      return new Response('ok', { status: 200, headers: getCorsHeaders(request) });
    }

    if (!isOriginAllowed(request)) {
      return jsonResponse(request, { error: 'Origin not allowed' }, 403);
    }

    const url = new URL(request.url);
    const pathname = url.pathname.replace(/\/+$/, '') || '/';

    if (request.method === 'GET' && pathname === '/') {
      return jsonResponse(request, { status: 'ok', service: 'umpsa-sports-neon-api' }, 200);
    }

    if (request.method !== 'POST') {
      return jsonResponse(request, { error: 'Method not allowed' }, 405);
    }

    switch (pathname) {
      case '/api/functions/ai-assistant':
        return handleAiAssistant(request);
      case '/api/functions/verify-turnstile':
        return handleVerifyTurnstile(request);
      case '/api/functions/send-verification-email':
        return handleSendVerificationEmail(request);
      case '/api/functions/send-reset-email':
        return handleSendResetEmail(request);
      case '/api/functions/send-push-notification':
        return handleSendPushNotification(request);
      case '/api/storage/upload':
        return handleStorageUpload(request, url);
      default:
        return jsonResponse(request, { error: 'Not found' }, 404);
    }
  },
};
