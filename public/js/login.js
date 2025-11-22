// Frontend logic for the login page.  This script implements sending
// an SMS verification code and completing the login flow.  It
// gracefully handles local mode (no login protection) by redirecting
// to the notes page immediately when login is not required.

window.addEventListener('DOMContentLoaded', () => {
  const phoneInput = document.getElementById('phone-input');
  const codeInput = document.getElementById('code-input');
  const btnSendCode = document.getElementById('btn-send-code');
  const btnLogin = document.getElementById('btn-login');
  const loginMessage = document.getElementById('login-message');

  // Check login protection status.  If not enabled, redirect
  // immediately to the notes page (logged in as local user).
  fetch('/api/config/login-protected')
    .then((res) => res.json())
    .then(({ enabled }) => {
      if (!enabled) {
        // No login required; go directly to notes
        location.href = 'notes.html';
      }
    })
    .catch(() => {
      // If the check fails, allow the user to proceed manually
    });

  // Helper to show a temporary message
  function showMessage(msg, isError) {
    if (loginMessage) {
      loginMessage.textContent = msg;
      loginMessage.style.color = isError ? '#dc2626' : '#38a169';
    }
  }

  // Send verification code
  if (btnSendCode) {
    btnSendCode.addEventListener('click', () => {
      const phone = phoneInput.value.trim();
      if (!phone) {
        showMessage('请输入手机号', true);
        return;
      }
      fetch('/api/auth/send-code', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ phone }),
      })
        .then((res) => {
          if (!res.ok) throw new Error('发送失败');
          return res.json();
        })
        .then(() => {
          showMessage('验证码已发送，请查收');
        })
        .catch((err) => {
          console.error(err);
          showMessage('验证码发送失败', true);
        });
    });
  }

  // Complete login
  if (btnLogin) {
    btnLogin.addEventListener('click', () => {
      const phone = phoneInput.value.trim();
      const code = codeInput.value.trim();
      if (!phone || !code) {
        showMessage('请输入手机号和验证码', true);
        return;
      }
      fetch('/api/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ phone, code }),
      })
        .then((res) => {
          if (!res.ok) throw new Error('登录失败');
          return res.json();
        })
        .then(() => {
          showMessage('登录成功，即将跳转');
          // Redirect to notes page after a short delay
          setTimeout(() => {
            location.href = 'notes.html';
          }, 500);
        })
        .catch((err) => {
          console.error(err);
          showMessage('登录失败，请检查验证码', true);
        });
    });
  }
});