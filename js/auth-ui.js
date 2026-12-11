/**
 * KEYFLOW — Shared Navigation, Theme & Auth Header UI
 * Runs cleanly on all pages (index.html, signup.html, login.html, history.html, leaderboard.html).
 * On index.html, theme toggle is handled by app.js; on standalone pages, handled here.
 */

(function () {
  'use strict';

  let toastTimer = null;

  function showToast(message) {
    const toast = document.getElementById('toast');
    const toastText = document.getElementById('toastText');
    if (!toast || !toastText) return;

    toastText.textContent = message;
    toast.classList.add('show');
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      toast.classList.remove('show');
    }, 2600);
  }

  function escapeHtml(str) {
    return String(str)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  // Apply persisted light/dark theme immediately on standalone pages
  function initStandaloneTheme() {
    const isTypingPage = Boolean(document.getElementById('typingStage'));
    const savedTheme =
      (window.KeyflowStorage && window.KeyflowStorage.getTheme()) ||
      localStorage.getItem('keyflow_theme') ||
      'light';

    document.documentElement.setAttribute('data-theme', savedTheme);

    if (isTypingPage) {
      // app.js manages #themeToggleBtn on index.html
      return;
    }

    const themeBtn = document.getElementById('themeToggleBtn');
    if (!themeBtn) return;

    function syncThemeBtn(theme) {
      const isDark = theme === 'dark';
      themeBtn.setAttribute('aria-pressed', String(isDark));
      themeBtn.setAttribute(
        'aria-label',
        isDark ? 'Theme: Dark. Switch to light theme' : 'Theme: Light. Switch to dark theme'
      );
      themeBtn.title = isDark ? 'Theme: Dark (switch to light)' : 'Theme: Light (switch to dark)';
    }

    syncThemeBtn(savedTheme);

    themeBtn.addEventListener('click', () => {
      const current = document.documentElement.getAttribute('data-theme') || 'light';
      const next = current === 'light' ? 'dark' : 'light';
      document.documentElement.setAttribute('data-theme', next);
      if (window.KeyflowStorage) {
        window.KeyflowStorage.setTheme(next);
      } else {
        localStorage.setItem('keyflow_theme', next);
      }
      syncThemeBtn(next);
      showToast(`Switched to ${next} theme`);
    });
  }

  function renderAuthHeader(profileState) {
    const authSlot = document.getElementById('authHeaderSlot');
    if (!authSlot) return;

    const currentPath = (window.location.pathname.split('/').pop() || 'index.html').toLowerCase();

    if (profileState && profileState.user) {
      const username = profileState.username || 'Typist';
      authSlot.innerHTML = `
        <a href="history.html" class="user-chip" title="Signed in as @${escapeHtml(username)} — View My History">
          <span class="user-chip-avatar" aria-hidden="true">${escapeHtml(username.charAt(0).toUpperCase())}</span>
          <span class="user-chip-name">@${escapeHtml(username)}</span>
        </a>
        <button type="button" class="auth-btn-ghost" id="headerLogoutBtn">Log Out</button>
      `;

      const logoutBtn = document.getElementById('headerLogoutBtn');
      if (logoutBtn) {
        logoutBtn.addEventListener('click', async () => {
          logoutBtn.disabled = true;
          logoutBtn.textContent = 'Signing out...';
          const res = await window.KeyflowSupabase.signOut();
          if (res.ok) {
            showToast('Logged out successfully');
            renderAuthHeader({ user: null });
            window.dispatchEvent(new CustomEvent('keyflow:auth-changed', { detail: { user: null, username: null } }));
          } else {
            logoutBtn.disabled = false;
            logoutBtn.textContent = 'Log Out';
            showToast(res.error || 'Could not log out');
          }
        });
      }
    } else {
      const loginActive = currentPath === 'login.html' ? ' active' : '';
      const signupActive = currentPath === 'signup.html' ? ' active' : '';
      authSlot.innerHTML = `
        <a href="login.html" class="auth-btn-ghost${loginActive}">Log In</a>
        <a href="signup.html" class="auth-btn-primary${signupActive}">Sign Up</a>
      `;
    }
  }

  async function refreshAuthHeader() {
    if (!window.KeyflowSupabase) {
      renderAuthHeader({ user: null });
      return;
    }

    const state = await window.KeyflowSupabase.getCurrentProfile();
    renderAuthHeader(state);
    window.dispatchEvent(new CustomEvent('keyflow:auth-changed', { detail: state }));
  }

  function initAuthHeader() {
    initStandaloneTheme();

    // Check for flash toast passed via sessionStorage after login/signup redirect
    try {
      const flash = sessionStorage.getItem('keyflow_flash_toast');
      if (flash) {
        sessionStorage.removeItem('keyflow_flash_toast');
        setTimeout(() => showToast(flash), 200);
      }
    } catch (_e) {}

    if (!window.KeyflowSupabase) {
      renderAuthHeader({ user: null });
      return;
    }

    refreshAuthHeader();

    window.KeyflowSupabase.onAuthStateChange((_event, session) => {
      if (session && session.user) {
        refreshAuthHeader();
      } else {
        renderAuthHeader({ user: null });
        window.dispatchEvent(new CustomEvent('keyflow:auth-changed', { detail: { user: null, username: null } }));
      }
    });
  }

  window.KeyflowAuthUI = {
    showToast,
    escapeHtml,
    refreshAuthHeader
  };

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', initAuthHeader);
  } else {
    initAuthHeader();
  }
})();
