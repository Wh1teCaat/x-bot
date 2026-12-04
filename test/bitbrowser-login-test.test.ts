import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { test } from 'node:test';
import { chromium } from 'playwright';
import { generateLoginCode, parseLoginTestInput, verifyXLogin } from '../scripts/browser/bitbrowser-login-test.ts';

const seed = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ';

test('preserves password delimiters, normalizes the username, and generates a standard TOTP', () => {
  const credentials = parseLoginTestInput(` @Alice ---- pass----word ---- ${seed.toLowerCase()} `);
  assert.equal(credentials.username, 'Alice');
  assert.equal(credentials.password, ' pass----word ');
  assert.equal(generateLoginCode(credentials.secret, 59_000), '287082');
  for (const input of ['Alice----password----123456', `Alice--------${seed}`, `Alice----password----${seed}\nBob`, `alice@example.org----password----${seed}`]) {
    assert.throws(() => parseLoginTestInput(input));
  }
});

test('submits a TOTP only at the expected step and independently verifies the account', { skip: process.env.XBOT_BROWSER_TEST !== '1' }, async () => {
  const executablePath = existsSync(chromium.executablePath()) ? chromium.executablePath() : '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
  const browser = await chromium.launch({ headless: true, executablePath });
  try {
    for (const [scenario, expected] of [['success', 'logged_in_with_totp'], ['wrong_account', 'wrong_account'], ['email', 'extra_verification']]) {
      const context = await browser.newContext();
      try {
        const page = await context.newPage();
        await page.route('https://x.com/**', route => route.fulfill({ contentType: 'text/html', body: `
          <main><input autocomplete="username"><button>Next</button></main>
          <script>
            const main = document.querySelector('main');
            const scenario = ${JSON.stringify(scenario)};
            main.onclick = event => {
              if (event.target.tagName !== 'BUTTON') return;
              const input = main.querySelector('input');
              if (input.autocomplete === 'username' && input.value === 'Alice') {
                main.innerHTML = '<input type="password"><button>Log in</button>';
              } else if (input.type === 'password' && input.value === 'fixture-password') {
                main.innerHTML = scenario === 'email'
                  ? '<h1>Enter your verification code</h1><p>Check your email for a code</p><input name="text"><button>Next</button>'
                  : '<h1>Enter your verification code</h1><input autocomplete="one-time-code"><button>Next</button>';
              } else if (input.autocomplete === 'one-time-code' && /^[0-9]{6}$/.test(input.value)) {
                document.cookie = 'auth_token=fixture; Secure; Path=/';
                history.replaceState(null, '', '/home');
                main.innerHTML = '<a data-testid="AppTabBar_Profile_Link" href="/' + (scenario === 'wrong_account' ? 'Bob' : 'Alice') + '">Profile</a>';
              }
            };
          </script>` }));
        assert.equal(await verifyXLogin(page, parseLoginTestInput(`Alice----fixture-password----${seed}`), new AbortController().signal), expected);
        if (scenario === 'email') assert.equal(await page.locator('input').inputValue(), '');
      } finally { await context.close(); }
    }
  } finally { await browser.close(); }
});
