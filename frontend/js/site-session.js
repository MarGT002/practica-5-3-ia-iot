import { CONFIG } from './config.js';

/**
 * Sesión compartida del sitio propio (https://appt1.deguel.site).
 * Cuando esta página se sirve desde el MISMO origen que la API (/cv/, /sensores/), el inicio de sesión es el de
 * CONTROL: se usa su token (localStorage 'excavadora.sesion'), su unidad activa y sus roles. Sin sesión, se manda a
 * la página de inicio de sesión de CONTROL y, al entrar, se regresa aquí. Desde otro origen (GitHub Pages) la página
 * conserva su propio formulario de inicio de sesión.
 */
export const SHARED_KEY = 'excavadora.sesion';
export const UNIT_KEY = 'excavadora.unidad';
export const LOGIN_PATH = '/control/';

export const integrated = (() => {
  try { return new URL(CONFIG.API_BASE_URL).origin === location.origin; } catch { return false; }
})();

export function sharedToken() {
  try { return JSON.parse(localStorage.getItem(SHARED_KEY) || 'null')?.token ?? null; } catch { return null; }
}

export function clearShared() {
  try { localStorage.removeItem(SHARED_KEY); localStorage.removeItem(UNIT_KEY); } catch { /* sin almacenamiento */ }
}

/** Página de inicio de sesión de CONTROL; al iniciar sesión regresa a esta página. */
export function goLogin() {
  location.replace(`${LOGIN_PATH}?volver=${encodeURIComponent(location.pathname)}#inicio`);
}

export function preferredUnit() {
  try { return Number(localStorage.getItem(UNIT_KEY)) || null; } catch { return null; }
}

export function savePreferredUnit(id) {
  try { localStorage.setItem(UNIT_KEY, String(id)); } catch { /* sin almacenamiento */ }
}

/** Misma regla que CONTROL: la unidad elegida antes; si no, la primera activa no vendida. */
export function pickUnit(list) {
  const pref = preferredUnit();
  return list.find((u) => u.id === pref) ?? list.find((u) => u.estado !== 'VENDIDO' && u.activo) ?? list[0] ?? null;
}

/** Se cerró la sesión en otra pestaña (CONTROL u otra práctica). */
export function onSharedLogout(fn) {
  window.addEventListener('storage', (e) => { if (e.key === SHARED_KEY && !e.newValue) fn(); });
}
