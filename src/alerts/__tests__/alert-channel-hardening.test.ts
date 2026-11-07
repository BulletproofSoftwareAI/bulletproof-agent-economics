// =============================================================================
// Alert channel hardening (library exports; the API service sends no alerts).
//   - the webhook channel refuses to send when its HMAC secret is empty: an
//     empty-key HMAC is a signature anyone can reproduce;
//   - the email channel HTML-escapes every alert field it interpolates.
// =============================================================================

import { describe, it, expect, vi, afterEach } from 'vitest';
import type { Alert } from '../../types.js';

const sendMail = vi.fn(async (_opts: { html: string }) => ({}));
vi.mock('nodemailer', () => ({
  default: { createTransport: () => ({ sendMail }) },
}));

const alert: Alert = {
  alert_id: 'alert-<1>',
  severity: 'warning',
  title: '<script>alert(1)</script>',
  message: "spend \"high\" & <b>rising</b> it's",
  source: 'budget<img src=x onerror=alert(1)>',
  channels: ['email'],
  created_at: '2026-11-04T00:00:00Z',
} as unknown as Alert;

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  sendMail.mockClear();
});

describe('sendWebhookAlert', () => {
  it('refuses to send with an empty secret', async () => {
    const fetchMock = vi.fn().mockResolvedValue({ ok: true });
    vi.stubGlobal('fetch', fetchMock);
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { sendWebhookAlert } = await import('../channels/webhook-channel.js');
    await expect(sendWebhookAlert('http://127.0.0.1:9/hook', '', alert)).resolves.toBe(false);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('signs with a configured secret', async () => {
    const fetchMock = vi.fn().mockResolvedValue({ ok: true });
    vi.stubGlobal('fetch', fetchMock);
    const { sendWebhookAlert } = await import('../channels/webhook-channel.js');
    await expect(sendWebhookAlert('http://127.0.0.1:9/hook', 'k'.repeat(32), alert)).resolves.toBe(true);
    const init = fetchMock.mock.calls[0][1] as RequestInit;
    expect((init.headers as Record<string, string>)['X-Economics-Signature']).toMatch(/^sha256=[0-9a-f]{64}$/);
  });
});

describe('sendEmailAlert', () => {
  it('HTML-escapes title, message, source and id', async () => {
    vi.resetModules();
    vi.stubEnv('ALERT_EMAIL_SMTP_HOST', 'smtp.invalid');
    const { sendEmailAlert } = await import('../channels/email-channel.js');
    await expect(sendEmailAlert(['ops@example.com'], alert)).resolves.toBe(true);
    const html = sendMail.mock.calls[0][0].html;
    expect(html).not.toContain('<script>');
    expect(html).not.toContain('<b>');
    expect(html).not.toContain('<img');
    expect(html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
    expect(html).toContain('spend &quot;high&quot; &amp; &lt;b&gt;rising&lt;/b&gt; it&#39;s');
    expect(html).toContain('alert-&lt;1&gt;');
  });
});
