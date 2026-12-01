(() => {
  'use strict';
  const encoder = new TextEncoder();
  const bytes = value => Uint8Array.from(atob(value), ch => ch.charCodeAt(0));
  let credential;
  let lastEnvelope;
  let lastData;

  async function decrypt(envelope, material) {
    const params = {name:'PBKDF2', salt:bytes(envelope.salt), iterations:600000, hash:'SHA-256'};
    const key = await crypto.subtle.deriveKey(params, material, {name:'AES-GCM',length:256}, false, ['decrypt']);
    const data = await crypto.subtle.decrypt({name:'AES-GCM', iv:bytes(envelope.iv), additionalData:encoder.encode(envelope.format)},
      key, bytes(envelope.ciphertext));
    return JSON.parse(new TextDecoder().decode(data));
  }

  function prompt(envelope) {
    return new Promise((resolve,reject) => {
      const dialog = document.createElement('dialog');
      dialog.className = 'access-dialog';
      dialog.setAttribute('aria-labelledby','access-title');
      dialog.innerHTML = '<form><h2 id="access-title">Доступ к сводке</h2><p>Введите пароль, который вам передал коллега.</p>'
        + '<label>Пароль<input type="password" autocomplete="current-password" required></label>'
        + '<p role="alert"></p><button type="submit">Открыть сводку</button><button type="button">Закрыть</button></form>';
      document.body.append(dialog);
      const touchInput = matchMedia('(pointer: coarse)').matches;
      const initialFocus = touchInput
        ? dialog.querySelector('h2') : dialog.querySelector('input');
      if (touchInput) initialFocus.tabIndex = -1;
      initialFocus.autofocus = true;
      let closed = false;
      function close() {
        closed = true;
        dialog.close();
        dialog.remove();
      }
      function cancel() {
        close();
        reject(new DOMException('Просмотр закрыт','AbortError'));
      }
      dialog.addEventListener('cancel', event => {event.preventDefault(); cancel()});
      dialog.querySelector('[type=button]').onclick = cancel;
      dialog.querySelector('form').onsubmit = async event => {
        event.preventDefault();
        const button = dialog.querySelector('[type=submit]');
        const input = dialog.querySelector('input');
        if (button.disabled) return;
        button.disabled = true;
        dialog.querySelector('[role=alert]').textContent = 'Проверяем пароль…';
        try {
          const material = await crypto.subtle.importKey('raw',encoder.encode(input.value),'PBKDF2',false,['deriveKey']);
          const data = await decrypt(envelope,material);
          if (closed) return;
          credential = material;
          close();
          resolve(data);
        } catch {
          if (closed) return;
          dialog.querySelector('[role=alert]').textContent = 'Не удалось открыть сводку. Проверьте пароль.';
          button.disabled = false;
          input.select();
          input.focus({preventScroll: true});
        }
      };
      dialog.showModal();
    });
  }

  window.MonitorAccess = {async open(envelope) {
    if (!window.crypto?.subtle) throw new Error('Для защищённой сводки требуется HTTPS.');
    if (envelope.format !== 'hc-monitor-encrypted-v1' || bytes(envelope.salt).length !== 16 || bytes(envelope.iv).length !== 12)
      throw new Error('Повреждён формат сводки.');
    if (lastEnvelope === envelope.ciphertext) return lastData;
    if (credential) {
      try {
        lastData = await decrypt(envelope,credential);
        lastEnvelope = envelope.ciphertext;
        return lastData;
      } catch { credential = null; }
    }
    lastData = await prompt(envelope);
    lastEnvelope = envelope.ciphertext;
    return lastData;
  }};
})();
