// Base64 to Uint8Array helper for VAPID key
function urlBase64ToUint8Array(base64String) {
  const padding = '='.repeat((4 - base64String.length % 4) % 4);
  const base64 = (base64String + padding).replace(/\-/g, '+').replace(/_/g, '/');
  const rawData = window.atob(base64);
  const outputArray = new Uint8Array(rawData.length);
  for (let i = 0; i < rawData.length; ++i) {
    outputArray[i] = rawData.charCodeAt(i);
  }
  return outputArray;
}

const VAPID_PUBLIC_KEY = 'BEEA2jeLRxTeqYKm8n4Jms7mBKIXM7swa4AVhf4gkvDveELjZERevipvBZ02MSj_fontafFL-Zhl2m7mZu--Dw4';

function notifyPushMessage(msg, type = 'info') {
  if (typeof showToast === 'function') {
    showToast(msg, type);
  } else {
    alert(msg);
  }
}

async function togglePushNotifications() {
  if (!getAuthToken() || sessionStorage.getItem('guest_mode') === '1') {
    notifyPushMessage('Please log in to enable notifications.', 'warning');
    return;
  }

  if (!('serviceWorker' in navigator) || !('PushManager' in window)) {
    notifyPushMessage('Push notifications are not supported by this browser.', 'warning');
    return;
  }

  try {
    const registration = await navigator.serviceWorker.ready;
    const subscription = await registration.pushManager.getSubscription();

    if (subscription) {
      const endpoint = subscription.endpoint;
      await subscription.unsubscribe();
      await api.post('/api/push/unsubscribe', { endpoint });

      notifyPushMessage('Notifications disabled successfully.', 'info');
      updatePushButtonUI(false);
    } else {
      const publicVapidKey = urlBase64ToUint8Array(VAPID_PUBLIC_KEY);
      const newSubscription = await registration.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: publicVapidKey,
      });

      await api.post('/api/push/subscribe', {
        subscription: newSubscription.toJSON(),
      });

      notifyPushMessage('Notifications enabled successfully!', 'success');
      updatePushButtonUI(true);
    }
  } catch (error) {
    console.error('Error toggling push:', error);
    notifyPushMessage('Failed to update notifications. Please ensure you clicked Allow when prompted by your browser.', 'error');
  }
}

function updatePushButtonUI(isSubscribed) {
  const btn = document.getElementById('enablePushBtn');
  if (!btn) return;

  if (isSubscribed) {
    btn.innerHTML = '<i data-lucide="bell-off" class="w-3.5 h-3.5"></i> <span class="hidden sm:inline">Disable Notifications</span>';
    btn.className = 'text-[11px] sm:text-xs bg-red-500 text-white px-3 py-1.5 rounded-full hover:bg-red-600 transition-colors font-medium shadow-sm flex items-center gap-1.5';
  } else {
    btn.innerHTML = '<i data-lucide="bell" class="w-3.5 h-3.5"></i> <span class="hidden sm:inline">Enable Notifications</span>';
    btn.className = 'text-[11px] sm:text-xs bg-primary-teal text-white px-3 py-1.5 rounded-full hover:bg-primary-teal-hover transition-colors font-medium shadow-sm flex items-center gap-1.5';
  }

  if (window.lucide) {
    window.lucide.createIcons({ root: btn });
  }
}

async function checkPushSubscription() {
  if (!getAuthToken() || sessionStorage.getItem('guest_mode') === '1') {
    const btn = document.getElementById('enablePushBtn');
    if (btn) btn.style.display = 'none';
    return;
  }

  if (!('serviceWorker' in navigator) || !('PushManager' in window)) {
    const btn = document.getElementById('enablePushBtn');
    if (btn) btn.style.display = 'none';
    return;
  }

  try {
    const registration = await navigator.serviceWorker.ready;
    const subscription = await registration.pushManager.getSubscription();
    updatePushButtonUI(!!subscription);
  } catch (e) {}
}

document.addEventListener('DOMContentLoaded', checkPushSubscription);
