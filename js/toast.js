// ── TOASTS ──
let holder = null;

// The live region must exist BEFORE text lands in it to be announced, so it
// is created at load, not with the first toast.
function ensureHolder() {
  if (holder || typeof document === 'undefined' || !document.body) return;
  holder = document.createElement('div');
  holder.className = 'toast-holder';
  holder.setAttribute('role', 'status');
  holder.setAttribute('aria-live', 'polite');
  document.body.appendChild(holder);
}
ensureHolder();

// 1.20.0 shared Mangonese timing: 3 s, 6 s for a warning or an error; tap to dismiss
// { action: { label, fn } } adds one button; tapping it runs fn and dismisses the toast
export function toast(message, kind = 'info', ms = (kind === 'warn' || kind === 'error') ? 6000 : 3000, { action = null } = {}) {
  ensureHolder();
  if (!holder) return;
  // single-toast policy: a new toast replaces whatever is showing
  for (const old of [...holder.children]) old.remove();
  const el = document.createElement('div');
  el.className = `toast toast-${kind}`;
  if (kind === 'warn' || kind === 'error') el.setAttribute('role', 'alert');
  if (action && typeof action.fn === 'function') {
    el.classList.add('has-action');
    const txt = document.createElement('span'); txt.textContent = message;
    const b = document.createElement('button'); b.type = 'button'; b.className = 'toast-action'; b.textContent = action.label;
    b.addEventListener('click', (e) => { e.stopPropagation(); el.remove(); action.fn(); });
    el.append(txt, b);
  } else el.textContent = message;
  el.addEventListener('click', () => { el.classList.remove('show'); setTimeout(() => el.remove(), 250); });
  holder.appendChild(el);
  requestAnimationFrame(() => el.classList.add('show'));
  setTimeout(() => {
    el.classList.remove('show');
    setTimeout(() => el.remove(), 300);
  }, ms);
}
