(() => {
  'use strict';
  const encoder = new TextEncoder();
  const bytes = value => Uint8Array.from(atob(value), ch => ch.charCodeAt(0));

  function linkKey() {
    const value = new URLSearchParams(location.hash.slice(1)).get('k') || '';
    return /^[A-Za-z0-9_-]{43}$/.test(value) ? value : '';
  }

  async function open(envelope) {
    const secret = linkKey();
    if (!secret) throw new Error('access-link');
    const material = await crypto.subtle.importKey('raw', encoder.encode(secret), 'PBKDF2', false, ['deriveKey']);
    const params = {name: 'PBKDF2', salt: bytes(envelope.salt), iterations: 600000, hash: 'SHA-256'};
    const key = await crypto.subtle.deriveKey(params, material, {name: 'AES-GCM', length: 256}, false, ['decrypt']);
    let cleartext;
    try {
      cleartext = await crypto.subtle.decrypt({name: 'AES-GCM', iv: bytes(envelope.iv),
        additionalData: encoder.encode(envelope.format)}, key, bytes(envelope.ciphertext));
    } catch {
      throw new Error('access-link');
    }
    return JSON.parse(new TextDecoder().decode(cleartext));
  }

  window.MonitorAccess = {open, linkKey};
})();
