/*
 * Passkey buttons for Tunnus pages (docs/passkeys-plan.md). Plain browser script: the native
 * WebAuthn and Signal functions only, no client library. Served at <issuer>/passkeys.js when
 * PASSKEYS_ENABLED=true. Options and answers are converted by hand, so browsers without
 * parseRequestOptionsFromJSON or toJSON work too.
 */
(function () {
  'use strict';

  /** @param {string} s base64url text @returns {ArrayBuffer} */
  function fromB64u(s) {
    var rem = s.length % 4;
    var b64 = (s + (rem ? '===='.slice(rem) : '')).replace(/-/g, '+').replace(/_/g, '/');
    var bin = atob(b64);
    var out = new Uint8Array(bin.length);
    for (var i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out.buffer;
  }

  /** @param {ArrayBuffer} buf @returns {string} base64url text without padding */
  function toB64u(buf) {
    var bytes = new Uint8Array(buf);
    var bin = '';
    for (var i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
    return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  }

  /** @param {any} list @returns {any[] | undefined} */
  function decodeIds(list) {
    if (!list) return undefined;
    return list.map(function (/** @type {any} */ c) {
      return Object.assign({}, c, { id: fromB64u(c.id) });
    });
  }

  /** @param {any} opts server options for navigator.credentials.create @returns {any} */
  function decodeCreate(opts) {
    var o = Object.assign({}, opts);
    o.challenge = fromB64u(opts.challenge);
    o.user = Object.assign({}, opts.user, { id: fromB64u(opts.user.id) });
    o.excludeCredentials = decodeIds(opts.excludeCredentials) || [];
    return o;
  }

  /** @param {any} opts server options for navigator.credentials.get @returns {any} */
  function decodeGet(opts) {
    var o = Object.assign({}, opts);
    o.challenge = fromB64u(opts.challenge);
    if (opts.allowCredentials) o.allowCredentials = decodeIds(opts.allowCredentials);
    return o;
  }

  /** @param {any} cred a PublicKeyCredential @returns {any} the answer as the server reads it */
  function encodeAnswer(cred) {
    var r = cred.response;
    /** @type {any} */
    var response = { clientDataJSON: toB64u(r.clientDataJSON) };
    if (r.attestationObject) {
      response.attestationObject = toB64u(r.attestationObject);
      if (typeof r.getTransports === 'function') response.transports = r.getTransports();
    } else {
      response.authenticatorData = toB64u(r.authenticatorData);
      response.signature = toB64u(r.signature);
      response.userHandle = r.userHandle ? toB64u(r.userHandle) : null;
    }
    var ext =
      typeof cred.getClientExtensionResults === 'function' ? cred.getClientExtensionResults() : {};
    return {
      id: cred.id,
      rawId: toB64u(cred.rawId),
      type: cred.type,
      clientExtensionResults: ext,
      authenticatorAttachment: cred.authenticatorAttachment || undefined,
      response: response,
    };
  }

  /** @param {HTMLFormElement} form @param {string} name @param {string} value */
  function addField(form, name, value) {
    var input = document.createElement('input');
    input.type = 'hidden';
    input.name = name;
    input.value = value;
    form.appendChild(input);
  }

  /** @param {HTMLElement} root the [data-passkey] element @param {string} response */
  function submit(root, response) {
    var form = document.createElement('form');
    form.method = 'post';
    form.action = root.getAttribute('data-action') || '';
    form.hidden = true;
    addField(form, 'response', response);
    var csrf = root.getAttribute('data-csrf');
    if (csrf) addField(form, 'csrf', csrf);
    var nameInput = root.querySelector('input[name=name]');
    if (nameInput) addField(form, 'name', /** @type {HTMLInputElement} */ (nameInput).value);
    document.body.appendChild(form);
    form.submit();
  }

  /** @param {HTMLElement} root @param {HTMLButtonElement} button */
  function run(root, button) {
    var kind = root.getAttribute('data-passkey');
    var alertEl = root.querySelector('[role=alert]');
    /** @param {string | null} text the message to show, or null for none */
    var fail = function (text) {
      button.disabled = false;
      if (alertEl) alertEl.textContent = text || '';
    };
    button.disabled = true;
    if (alertEl) alertEl.textContent = '';

    /** @type {Record<string, string>} */
    var headers = { Accept: 'application/json' };
    var csrf = root.getAttribute('data-csrf');
    if (csrf) headers['X-CSRF-Token'] = csrf;

    fetch(root.getAttribute('data-options-url') || '', {
      method: 'POST',
      credentials: 'same-origin',
      headers: headers,
    })
      .then(function (res) {
        if (res.status === 429) return fail(root.getAttribute('data-msg-busy'));
        if (!res.ok) return fail(root.getAttribute('data-msg-failed'));
        return res.json().then(function (opts) {
          var pending =
            kind === 'create'
              ? navigator.credentials.create({ publicKey: decodeCreate(opts) })
              : navigator.credentials.get({ publicKey: decodeGet(opts) });
          return pending.then(
            function (cred) {
              if (!cred) return fail(root.getAttribute('data-msg-failed'));
              submit(root, JSON.stringify(encodeAnswer(cred)));
            },
            function (err) {
              var name = err && err.name;
              if (name === 'NotAllowedError' || name === 'AbortError') {
                return fail(root.getAttribute('data-msg-cancelled'));
              }
              if (kind === 'create' && name === 'InvalidStateError') {
                return fail(root.getAttribute('data-msg-exists'));
              }
              return fail(root.getAttribute('data-msg-failed'));
            },
          );
        });
      })
      .catch(function () {
        fail(root.getAttribute('data-msg-failed'));
      });
  }

  /** @param {HTMLElement} el the [data-passkey-signal] element holding the JSON */
  function signal(el) {
    var pk = /** @type {any} */ (window.PublicKeyCredential);
    if (!pk || typeof pk.signalAllAcceptedCredentials !== 'function') return;
    var data;
    try {
      data = JSON.parse(el.textContent || '');
    } catch {
      console.warn('passkey signal data is not valid JSON');
      return;
    }
    try {
      Promise.resolve(
        pk.signalAllAcceptedCredentials({
          rpId: data.rpId,
          userId: data.userId,
          allAcceptedCredentialIds: data.allAcceptedCredentialIds,
        }),
      ).catch(function (err) {
        console.warn('passkey signal failed', err);
      });
    } catch (err) {
      console.warn('passkey signal failed', err);
    }
  }

  function init() {
    var supported = Boolean(window.PublicKeyCredential && navigator.credentials);
    var elements = document.querySelectorAll('[data-passkey]');
    for (var i = 0; i < elements.length; i++) {
      var el = /** @type {HTMLElement} */ (elements[i]);
      if (!supported) {
        document.querySelectorAll('[data-passkey-unsupported]').forEach(function (u) {
          /** @type {HTMLElement} */ (u).hidden = false;
        });
        continue;
      }
      el.hidden = false;
      var button = el.querySelector('button[data-passkey-start]');
      if (button) {
        button.addEventListener('click', function (ev) {
          ev.preventDefault();
          var target = /** @type {HTMLButtonElement} */ (ev.currentTarget);
          run(/** @type {HTMLElement} */ (target.closest('[data-passkey]')), target);
        });
      }
    }
    document.querySelectorAll('[data-passkey-signal]').forEach(function (s) {
      signal(/** @type {HTMLElement} */ (s));
    });
  }

  // A page restored from the back-forward cache may still show a disabled button.
  window.addEventListener('pageshow', function (ev) {
    if (!ev.persisted) return;
    document.querySelectorAll('[data-passkey] button[data-passkey-start]').forEach(function (b) {
      /** @type {HTMLButtonElement} */ (b).disabled = false;
    });
  });

  init();
})();
